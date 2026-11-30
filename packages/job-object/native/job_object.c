// A Windows Job Object that ends with the app: the agent CLIs (claude, codex) are put in one right
// after they start, so every process they launch from then on (hook scripts, tool commands, a
// detached server) is in the job too, and ending the job ends all of them. The job is created
// with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and its handle is not inheritable: if the app dies, the
// system closes the handle and ends the processes. No breakaway is allowed (ADR 0022).
//
// A child can start processes in the moment between its spawn and its assignment (the npm wrapper
// of codex starts codex.exe at once): assign() also puts in the job the descendants the child has
// already started. A descendant is recognised by its parent PID *and* by being created after its
// parent: Windows never clears a recorded parent PID, so a process whose parent died long ago may
// carry a PID that now names the child, and it must not be taken (taskkill /T makes that mistake).
//
// The surface is deliberately small: create, assign by PID, count, terminate, close. Nothing here
// takes a path, a command line or a string from the caller.
#include <node_api.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef _WIN32
#include <windows.h>
// after windows.h
#include <tlhelp32.h>

/** How deep and how many descendants assign() adopts: the window it covers is a few milliseconds. */
#define ADOPT_MAX_DEPTH 8
#define ADOPT_MAX_PROCESSES 256
/**
 * A descendant adopted by assign() was created between the child's spawn and its assignment, a
 * few milliseconds: one created more than this after the child (100 ns units, 10 s) is not taken.
 * It bounds the harm of a stale parent PID when the clock was set back (see adopt_descendants).
 */
#define ADOPT_WINDOW (10ULL * 10000000ULL)

// Tags the externals this module hands out, so a foreign external is never read as a job.
static const napi_type_tag JOB_TAG = {0x6a6f622d6f626a65ULL, 0x63742d636f6e7472ULL};

typedef struct {
  HANDLE handle; // NULL once closed
} Job;

static void close_job(Job *job) {
  if (job->handle != NULL) {
    CloseHandle(job->handle);
    job->handle = NULL;
  }
}

static void finalize_job(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  Job *job = (Job *)data;
  close_job(job);
  free(job);
}

static napi_value throw_win32(napi_env env, const char *operation, DWORD error) {
  char code[32];
  char message[128];
  snprintf(code, sizeof code, "WIN32_%lu", (unsigned long)error);
  snprintf(message, sizeof message, "%s failed (Win32 error %lu)", operation, (unsigned long)error);
  napi_throw_error(env, code, message);
  return NULL;
}

static napi_value throw_usage(napi_env env, const char *message) {
  napi_throw_type_error(env, "JOB_USAGE", message);
  return NULL;
}

/**
 * Reads a whole number in [min, UINT32_MAX]. napi_get_value_uint32 would accept 1.5, -1 or 2^32
 * and convert them to another value (another process's PID): those are refused instead.
 */
static bool read_uint32(napi_env env, napi_value value, uint32_t min, uint32_t *out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) return false;
  double number = 0;
  if (napi_get_value_double(env, value, &number) != napi_ok) return false;
  // NaN fails both comparisons
  if (!(number >= (double)min && number <= 4294967295.0)) return false;
  uint32_t whole = (uint32_t)number;
  if ((double)whole != number) return false;
  *out = whole;
  return true;
}

/** Reads argument `index` as a job created by this module and still open. */
static Job *job_arg(napi_env env, napi_callback_info info, size_t count, napi_value *args) {
  size_t argc = count;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < count) {
    throw_usage(env, "missing argument");
    return NULL;
  }
  bool tagged = false;
  if (napi_check_object_type_tag(env, args[0], &JOB_TAG, &tagged) != napi_ok || !tagged) {
    throw_usage(env, "not a job");
    return NULL;
  }
  void *data = NULL;
  if (napi_get_value_external(env, args[0], &data) != napi_ok || data == NULL) {
    throw_usage(env, "not a job");
    return NULL;
  }
  Job *job = (Job *)data;
  if (job->handle == NULL) {
    throw_usage(env, "job closed");
    return NULL;
  }
  return job;
}

static napi_value create(napi_env env, napi_callback_info info) {
  (void)info;
  // NULL attributes: the handle is not inheritable, so no child keeps the job alive
  HANDLE handle = CreateJobObjectW(NULL, NULL);
  if (handle == NULL) return throw_win32(env, "CreateJobObject", GetLastError());

  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  ZeroMemory(&limits, sizeof limits);
  // no JOB_OBJECT_LIMIT_BREAKAWAY_OK / SILENT_BREAKAWAY_OK: nothing leaves the job
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(handle, JobObjectExtendedLimitInformation, &limits, sizeof limits)) {
    DWORD error = GetLastError();
    CloseHandle(handle);
    return throw_win32(env, "SetInformationJobObject", error);
  }

  Job *job = (Job *)malloc(sizeof(Job));
  if (job == NULL) {
    CloseHandle(handle);
    napi_throw_error(env, "JOB_MEMORY", "out of memory");
    return NULL;
  }
  job->handle = handle;
  napi_value result;
  if (napi_create_external(env, job, finalize_job, NULL, &result) != napi_ok) {
    close_job(job);
    free(job);
    napi_throw_error(env, "JOB_NAPI", "could not create the job value");
    return NULL;
  }
  if (napi_type_tag_object(env, result, &JOB_TAG) != napi_ok) {
    napi_throw_error(env, "JOB_NAPI", "could not tag the job value");
    return NULL;
  }
  return result;
}

static ULONGLONG creation_time(HANDLE process) {
  FILETIME created, exited, kernel, user;
  if (!GetProcessTimes(process, &created, &exited, &kernel, &user)) return 0;
  return ((ULONGLONG)created.dwHighDateTime << 32) | created.dwLowDateTime;
}

/** A process listed as a child of the parent being adopted from. */
typedef struct {
  DWORD pid;
  HANDLE handle;   // NULL if it could not be opened
  BOOL confirmed;  // listed again, with the same parent, while the handle was held
} Candidate;

/**
 * Puts in the job the live processes started by `parent` (created at `parent_created`) and,
 * recursively, by them. Returns how many it put in the job.
 *
 * A listed PID may be reused by another process before it is opened. So the children are listed,
 * opened, and listed again while their handles are held (a held handle keeps its PID from naming
 * any other process): only a process the second listing still gives `parent` as its parent is
 * taken. It must also be created no earlier than `parent`, against a stale parent PID, and no
 * later than `latest` (the child's creation plus ADOPT_WINDOW). Creation times are wall-clock: if
 * the clock was set back before the child started, an old process whose parent died and left the
 * child's PID free could still pass, but only if its time also falls in that short window. Only
 * creating the child inside the job would remove this, see below.
 *
 * Best effort: a process that cannot be opened, timed or assigned is skipped with its branch, as
 * is a grandchild whose own parent already exited (nothing links it to the child any more): those
 * are not in the job, as before this function. Only creating the child inside the job would cover
 * them, and child_process cannot pass PROC_THREAD_ATTRIBUTE_JOB_LIST.
 */
static uint32_t adopt_descendants(HANDLE job, DWORD parent, ULONGLONG parent_created,
                                  ULONGLONG latest, int depth, uint32_t *budget) {
  if (depth >= ADOPT_MAX_DEPTH || *budget == 0 || parent_created == 0) return 0;
  size_t max = *budget;
  Candidate *children = (Candidate *)calloc(max, sizeof(Candidate));
  if (children == NULL) return 0;

  // 1. the processes that name `parent` as their parent now
  size_t count = 0;
  PROCESSENTRY32W entry;
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot != INVALID_HANDLE_VALUE) {
    entry.dwSize = sizeof entry;
    for (BOOL more = Process32FirstW(snapshot, &entry); more && count < max;
         more = Process32NextW(snapshot, &entry)) {
      if (entry.th32ParentProcessID == parent && entry.th32ProcessID != parent) {
        children[count++].pid = entry.th32ProcessID;
      }
    }
    CloseHandle(snapshot);
  }

  // 2. open them
  for (size_t i = 0; i < count; i++) {
    children[i].handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE |
                                         PROCESS_QUERY_LIMITED_INFORMATION,
                                     FALSE, children[i].pid);
  }

  // 3. list again while the handles are held: these entries are the processes held
  if (count > 0) {
    snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot != INVALID_HANDLE_VALUE) {
      entry.dwSize = sizeof entry;
      for (BOOL more = Process32FirstW(snapshot, &entry); more;
           more = Process32NextW(snapshot, &entry)) {
        for (size_t i = 0; i < count; i++) {
          if (children[i].handle != NULL && children[i].pid == entry.th32ProcessID) {
            children[i].confirmed = entry.th32ParentProcessID == parent;
          }
        }
      }
      CloseHandle(snapshot);
    }
  }

  // 4. assign, then their own children
  uint32_t adopted = 0;
  for (size_t i = 0; i < count; i++) {
    HANDLE process = children[i].handle;
    if (process == NULL) continue;
    if (children[i].confirmed && *budget > 0) {
      ULONGLONG created = creation_time(process);
      // older than its recorded parent: a stale parent PID, not a child of this one. Equal times
      // are kept: the clock may give a child the same time as its parent, and a stale PID would
      // need its old owner to exit and the PID to be reused within that same instant.
      if (created != 0 && created >= parent_created && created <= latest) {
        (*budget)--;
        BOOL in_job = FALSE;
        if (IsProcessInJob(process, job, &in_job) && !in_job &&
            AssignProcessToJobObject(job, process)) {
          adopted++;
        }
        adopted += adopt_descendants(job, children[i].pid, created, latest, depth + 1, budget);
      }
    }
    CloseHandle(process);
  }
  free(children);
  return adopted;
}

/**
 * assign(job, pid): puts the process and the descendants it already started in the job; returns
 * how many descendants it added. The caller guarantees the process is its own live child (no PID
 * reuse).
 */
static napi_value assign(napi_env env, napi_callback_info info) {
  napi_value args[2];
  Job *job = job_arg(env, info, 2, args);
  if (job == NULL) return NULL;
  uint32_t pid = 0;
  if (!read_uint32(env, args[1], 1, &pid)) {
    return throw_usage(env, "pid must be a positive integer");
  }
  HANDLE process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE |
                                   PROCESS_QUERY_LIMITED_INFORMATION,
                               FALSE, (DWORD)pid);
  if (process == NULL) return throw_win32(env, "OpenProcess", GetLastError());
  BOOL assigned = AssignProcessToJobObject(job->handle, process);
  DWORD error = assigned ? ERROR_SUCCESS : GetLastError();
  ULONGLONG created = assigned ? creation_time(process) : 0;
  CloseHandle(process);
  if (!assigned) return throw_win32(env, "AssignProcessToJobObject", error);
  // from now on the process's new children are in the job by inheritance; these are the earlier ones
  uint32_t budget = ADOPT_MAX_PROCESSES;
  uint32_t adopted =
      adopt_descendants(job->handle, (DWORD)pid, created, created + ADOPT_WINDOW, 0, &budget);
  napi_value result;
  napi_create_uint32(env, adopted, &result);
  return result;
}

/** activeProcesses(job): how many processes are in the job now. */
static napi_value active_processes(napi_env env, napi_callback_info info) {
  napi_value args[1];
  Job *job = job_arg(env, info, 1, args);
  if (job == NULL) return NULL;
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
  ZeroMemory(&accounting, sizeof accounting);
  if (!QueryInformationJobObject(job->handle, JobObjectBasicAccountingInformation, &accounting,
                                 sizeof accounting, NULL)) {
    return throw_win32(env, "QueryInformationJobObject", GetLastError());
  }
  napi_value result;
  napi_create_uint32(env, (uint32_t)accounting.ActiveProcesses, &result);
  return result;
}

/** terminate(job, exitCode): ends every process in the job; the job stays open. */
static napi_value terminate(napi_env env, napi_callback_info info) {
  napi_value args[2];
  Job *job = job_arg(env, info, 2, args);
  if (job == NULL) return NULL;
  uint32_t exit_code = 1;
  if (!read_uint32(env, args[1], 0, &exit_code)) {
    return throw_usage(env, "exitCode must be an unsigned integer");
  }
  if (!TerminateJobObject(job->handle, (UINT)exit_code)) {
    return throw_win32(env, "TerminateJobObject", GetLastError());
  }
  return NULL;
}

/** close(job): closes the handle; KILL_ON_JOB_CLOSE ends what is still in the job. Idempotent. */
static napi_value close_fn(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
    return throw_usage(env, "missing argument");
  }
  bool tagged = false;
  if (napi_check_object_type_tag(env, args[0], &JOB_TAG, &tagged) != napi_ok || !tagged) {
    return throw_usage(env, "not a job");
  }
  void *data = NULL;
  if (napi_get_value_external(env, args[0], &data) != napi_ok || data == NULL) {
    return throw_usage(env, "not a job");
  }
  close_job((Job *)data);
  return NULL;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
      {"create", NULL, create, NULL, NULL, NULL, napi_enumerable, NULL},
      {"assign", NULL, assign, NULL, NULL, NULL, napi_enumerable, NULL},
      {"activeProcesses", NULL, active_processes, NULL, NULL, NULL, napi_enumerable, NULL},
      {"terminate", NULL, terminate, NULL, NULL, NULL, napi_enumerable, NULL},
      {"close", NULL, close_fn, NULL, NULL, NULL, napi_enumerable, NULL},
  };
  napi_define_properties(env, exports, sizeof properties / sizeof properties[0], properties);
  return exports;
}

#else

// Other platforms: nothing to export, the JavaScript side reports the module as unsupported.
static napi_value init(napi_env env, napi_value exports) {
  (void)env;
  return exports;
}

#endif

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
