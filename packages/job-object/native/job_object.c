// A Windows Job Object that ends with the app: the agent CLIs (claude, codex) are put in one right
// after they start, so every process they launch from then on (hook scripts, tool commands, a
// detached server) is in the job too, and ending the job ends all of them. The job is created
// with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and its handle is not inheritable: if the app dies, the
// system closes the handle and ends the processes. No breakaway is allowed (ADR 0022).
//
// The surface is deliberately small: create, assign by PID, count, terminate, close. Nothing here
// takes a path, a command line or a string from the caller.
#include <node_api.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef _WIN32
#include <windows.h>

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

/** assign(job, pid): the caller guarantees the process is its own live child (no PID reuse). */
static napi_value assign(napi_env env, napi_callback_info info) {
  napi_value args[2];
  Job *job = job_arg(env, info, 2, args);
  if (job == NULL) return NULL;
  uint32_t pid = 0;
  if (napi_get_value_uint32(env, args[1], &pid) != napi_ok || pid == 0) {
    return throw_usage(env, "pid must be a positive integer");
  }
  HANDLE process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, FALSE, (DWORD)pid);
  if (process == NULL) return throw_win32(env, "OpenProcess", GetLastError());
  BOOL assigned = AssignProcessToJobObject(job->handle, process);
  DWORD error = assigned ? ERROR_SUCCESS : GetLastError();
  CloseHandle(process);
  if (!assigned) return throw_win32(env, "AssignProcessToJobObject", error);
  return NULL;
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
  if (napi_get_value_uint32(env, args[1], &exit_code) != napi_ok) {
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
