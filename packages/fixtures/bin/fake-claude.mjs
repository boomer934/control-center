#!/usr/bin/env node
// A stand-in for the `claude` CLI, for tests only: the CI never calls the real service.
//
// It accepts the flags the app passes (`-p --input-format stream-json --output-format stream-json
// --verbose [--settings <file-or-json>] [--resume <id>] [--model <id>] [--effort <level>]`),
// reads one user message from stdin, then
// replays a sanitized recording: stream-json lines on stdout and, at their recorded moments, the
// hook commands of `--settings` with the recorded payloads on stdin, through a shell, one at a
// time, as Claude Code does. The recorded workspace path becomes the current folder.
//
// Environment:
//   FAKE_CLAUDE_FIXTURE   name of a recording in ../sanitized (required)
//   FAKE_CLAUDE_MODE      normal (default) | hang (stops after the first tool call and waits)
//                         | crash (exits 3 halfway) | permissions (bidirectional chat fixture)
//                         | configuration (model aliases and cache usage)
//   FAKE_CLAUDE_VERSION   version reported in the init line (default: the recorded one)
//   FAKE_CLAUDE_ARGV_LOG  file to which the received arguments are appended, one JSON per run
//   FAKE_CLAUDE_INIT      answer to an `initialize` control request: a recording in ../sanitized
//                         (default `claude-initialize.control`) or `silent` (no answer)
//   FAKE_CLAUDE_NO_BYPASS  1: like a Claude whose settings forbid bypassPermissions, the run falls
//                         back to `default` and says so in its init line
//   FAKE_CLAUDE_REPORTED_MODE  the permission mode `initialize` and the init line report, whatever
//                         was asked; `none` leaves it out of the `initialize` answer
// `--resume <id> --resume-session-at <uuid> --fork-session` (a branch, phase 5i.3) answers under a
// new session id, as Claude Code does.
//   FAKE_CLAUDE_ORPHAN_PIPE  file: the run first starts a detached process that inherits stdout
//                         and stderr and outlives it (the run's pipes stay open), and writes its PID
//
// An `initialize` control request is answered with the recording and the run's permission mode
// (`current_permission_mode`). The catalog probe then ends its input: no fixture, no turn. A run
// of the app sends its user message after the answer.
// In permissions mode, [worktree-write] requests a real write to the test file src/index.ts.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const RECORDED_CWD = 'C:\\fixtures\\workspace';
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const argv = process.argv.slice(2);

if (argv.includes('--version')) {
  process.stdout.write(`${process.env.FAKE_CLAUDE_VERSION ?? '2.1.322'} (Claude Code)\n`);
  process.exit(0);
}

const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

function readJsonl(file) {
  const url = new URL(`../sanitized/${file}`, import.meta.url);
  let text;
  try {
    text = readFileSync(url, 'utf8');
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

/** Replaces the recorded workspace path in every string, and the session id when resuming. */
function relocate(value, cwd, sessionId) {
  // Stack traces print the path with forward slashes too (file:///C:/fixtures/workspace/…).
  if (typeof value === 'string')
    return value
      .split(RECORDED_CWD)
      .join(cwd)
      .split(RECORDED_CWD.replaceAll('\\', '/'))
      .join(cwd.replaceAll('\\', '/'));
  if (Array.isArray(value)) return value.map((v) => relocate(v, cwd, sessionId));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value))
      out[k] = k === 'session_id' && sessionId ? sessionId : relocate(v, cwd, sessionId);
    return out;
  }
  return value;
}

function hookCommands(settingsArg, event) {
  if (!settingsArg) return [];
  // like Claude Code: `--settings` is a file or a JSON string
  const settings = JSON.parse(
    settingsArg.trimStart().startsWith('{') ? settingsArg : readFileSync(settingsArg, 'utf8'),
  );
  return (settings.hooks?.[event] ?? []).flatMap((m) => m.hooks ?? []).map((h) => h.command);
}

function runHook(command, payload) {
  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    child.stderr.resume();
    child.on('error', () => resolve());
    child.on('close', () => resolve());
    child.stdin.end(JSON.stringify(payload));
  });
}

/**
 * The permission mode of this run, as Claude Code applies it (phase 5j.1): `--permission-mode`,
 * except `bypassPermissions` when FAKE_CLAUDE_NO_BYPASS is set (Claude falls back to `default`).
 */
function permissionMode() {
  if (process.env.FAKE_CLAUDE_REPORTED_MODE) return process.env.FAKE_CLAUDE_REPORTED_MODE;
  const asked = flag('--permission-mode') ?? 'default';
  // like Claude Code 2.1.326: `manual` (the name --help lists) is reported as `default`
  if (asked === 'manual') return 'default';
  return asked === 'bypassPermissions' && process.env.FAKE_CLAUDE_NO_BYPASS === '1'
    ? 'default'
    : asked;
}

const iso = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : undefined);

const emit = (message) => process.stdout.write(JSON.stringify(message) + '\n');

function configurationTurn(resume) {
  const session_id = resume ?? 'fake-config-session';
  const requested = flag('--model') ?? 'sonnet';
  const aliases = new Map([
    ['sonnet', 'claude-sonnet-5-5'],
    ['opus', 'claude-opus-5-5'],
  ]);
  const model = aliases.get(requested) ?? requested;
  emit({
    type: 'system',
    subtype: 'init',
    session_id,
    model,
    permissionMode: permissionMode(),
    claude_code_version: '2.1.326',
  });
  emit({
    type: 'assistant',
    session_id,
    uuid: randomUUID(),
    message: {
      id: 'config-message',
      model,
      content: [{ type: 'text', text: 'Configuration test turn completed.' }],
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 200,
      },
    },
  });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id,
    usage: { input_tokens: 9000, output_tokens: 50 },
  });
}

async function permissionTurn(lines, message, resume) {
  if (flag('--permission-prompt-tool') !== 'stdio' || !argv.includes('--include-partial-messages'))
    throw new Error('Expected stdio permissions and partial messages');
  const prompt = message.message.content[0]?.text;
  const session_id = resume ?? 'fake-chat-session';
  const assistant = (content) =>
    emit({ type: 'assistant', uuid: randomUUID(), message: { content }, session_id });
  const mode = permissionMode();
  emit({
    type: 'system',
    subtype: 'init',
    session_id,
    permissionMode: mode,
    claude_code_version: '2.1.322',
  });
  emit({
    type: 'stream_event',
    parent_tool_use_id: null,
    event: {
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: 'Waiting for approval. ' },
    },
  });

  // phase 5i.2: the call runs with the arguments the app sent back (`updatedInput`), as Claude
  // Code does, so a test can see that an edit made in the app is what ran.
  if (prompt?.includes('[edit-write]') || prompt?.includes('[edit-bash]')) {
    const write = prompt.includes('[edit-write]');
    const input = write
      ? {
          file_path: join(process.cwd(), 'src', 'index.ts'),
          content: 'export const writer = "Claude";\n',
        }
      : { command: 'echo original', description: 'Print a word' };
    const id = write ? 'edit-write' : 'edit-bash';
    const request_id = 'request-0';
    assistant([{ type: 'tool_use', name: write ? 'Write' : 'Bash', id, input }]);
    emit({
      type: 'control_request',
      request_id,
      request: {
        subtype: 'can_use_tool',
        tool_name: write ? 'Write' : 'Bash',
        input,
        tool_use_id: id,
      },
    });
    const line = await lines.next();
    const received = line.done ? null : JSON.parse(line.value);
    const decision = received?.response?.response;
    if (
      received?.type !== 'control_response' ||
      received.response?.request_id !== request_id ||
      !['allow', 'deny'].includes(decision?.behavior)
    )
      throw new Error('Unexpected edited decision');
    const used = decision.updatedInput ?? {};
    let result = decision.behavior;
    if (decision.behavior === 'allow' && write) {
      if (typeof used.file_path !== 'string' || !used.file_path.startsWith(process.cwd()))
        throw new Error('Edited path outside the folder');
      writeFileSync(used.file_path, used.content);
      result = `wrote ${used.file_path.slice(process.cwd().length + 1).replaceAll('\\', '/')}`;
    } else if (decision.behavior === 'allow') {
      if (used.description !== input.description) throw new Error('Lost an argument');
      result = `ran: ${used.command}`;
    }
    emit({
      type: 'user',
      session_id,
      message: {
        content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: false }],
      },
    });
    assistant([{ type: 'text', text: `Result: ${result}.` }]);
    emit({ type: 'result', subtype: 'success', is_error: false, session_id });
    return;
  }

  if (prompt?.includes('[worktree-write]')) {
    const input = {
      file_path: join(process.cwd(), 'src', 'index.ts'),
      content: 'export const writer = "Claude";\n',
    };
    const id = 'worktree-write';
    const request_id = 'request-0';
    assistant([{ type: 'tool_use', name: 'Write', id, input }]);
    // like Claude Code: acceptEdits applies an edit inside the folder, bypassPermissions anything
    if (mode === 'acceptEdits' || mode === 'bypassPermissions') {
      writeFileSync(input.file_path, input.content);
      emit({
        type: 'user',
        session_id,
        message: {
          content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: false }],
        },
      });
      assistant([{ type: 'text', text: 'Claude wrote src/index.ts.' }]);
      emit({ type: 'result', subtype: 'success', is_error: false, session_id });
      return;
    }
    emit({
      type: 'control_request',
      request_id,
      request: { subtype: 'can_use_tool', tool_name: 'Write', input, tool_use_id: id },
    });
    const line = await lines.next();
    const received = line.done ? null : JSON.parse(line.value);
    const decision = received?.response?.response;
    if (
      received?.type !== 'control_response' ||
      received.response?.subtype !== 'success' ||
      received.response?.request_id !== request_id ||
      !['allow', 'deny'].includes(decision?.behavior) ||
      (decision.behavior === 'allow' &&
        (decision.updatedInput?.file_path !== input.file_path ||
          decision.updatedInput?.content !== input.content))
    ) {
      throw new Error('Unexpected worktree write decision');
    }
    const approved = decision.behavior === 'allow';
    if (approved) writeFileSync(input.file_path, input.content);
    emit({
      type: 'user',
      session_id,
      message: {
        content: [
          { type: 'tool_result', tool_use_id: id, content: decision.behavior, is_error: !approved },
        ],
      },
    });
    assistant([{ type: 'text', text: approved ? 'Claude wrote src/index.ts.' : 'Write denied.' }]);
    emit({ type: 'result', subtype: 'success', is_error: false, session_id });
    return;
  }

  const requests =
    prompt === 'Continue the saved chat'
      ? [['echo repeat', 'allow']]
      : prompt === 'Stop this turn'
        ? [['echo waiting', 'deny']]
        : [
            [`echo once ${'x'.repeat(17 * 1024)}`, 'allow'],
            ['echo refused', 'deny'],
            ['echo repeat', 'allow'],
            ['echo repeat', 'allow'],
            ['echo changed', 'allow'],
          ];
  for (const [i, [command, behavior]] of requests.entries()) {
    const id = `tool-chat-${i}`;
    const request_id = `request-${i}`;
    const input = { file_path: `${process.cwd()}\\example.txt`, command };
    assistant([{ type: 'tool_use', name: 'Bash', id, input }]);
    // bypassPermissions runs commands without asking; acceptEdits still asks for them
    if (mode === 'bypassPermissions') {
      emit({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: id, content: 'ran', is_error: false }],
        },
      });
      continue;
    }
    emit({
      type: 'control_request',
      request_id,
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input, tool_use_id: id },
    });
    const line = await lines.next();
    const received = line.done ? null : JSON.parse(line.value);
    if (
      received?.type !== 'control_response' ||
      received.response?.subtype !== 'success' ||
      received.response?.request_id !== request_id ||
      received.response?.response?.behavior !== behavior ||
      (behavior === 'allow' &&
        JSON.stringify(received.response.response.updatedInput) !== JSON.stringify(input))
    )
      throw new Error(`Unexpected decision on request ${i}`);
    emit({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            content: behavior,
            is_error: behavior === 'deny',
          },
        ],
      },
    });
  }

  assistant([
    {
      type: 'text',
      text: resume
        ? 'Resumed **saved session**.'
        : 'Finished **the turn**.\n\n```js\nconst result = true;\n```\n\n<img src="https://example.invalid/pixel">\n\n[link](https://example.invalid/)\n\napi_key=synthetic-secret-password',
    },
  ]);
  emit({ type: 'result', subtype: 'success', is_error: false, session_id });
}

/** Answers `initialize` with the run's permission mode, as Claude Code 2.1.326 does. */
function initialize(request) {
  const init = process.env.FAKE_CLAUDE_INIT ?? 'claude-initialize.control';
  if (init === 'silent') return;
  if (!/^[a-z0-9][a-z0-9.-]{0,63}$/i.test(init)) throw new Error('FAKE_CLAUDE_INIT is invalid');
  const [answer] = readJsonl(`${init}.jsonl`);
  if (!answer) throw new Error(`no recording ${init}`);
  answer.response.request_id = request.request_id;
  if (process.env.FAKE_CLAUDE_VERSION)
    answer.response.response.claude_code_version = process.env.FAKE_CLAUDE_VERSION;
  const mode = permissionMode();
  if (mode === 'none') delete answer.response.response.current_permission_mode;
  else answer.response.response.current_permission_mode = mode;
  emit(answer);
}

async function main() {
  if (process.env.FAKE_CLAUDE_ARGV_LOG)
    appendFileSync(process.env.FAKE_CLAUDE_ARGV_LOG, `${JSON.stringify(argv)}\n`);
  const mode = process.env.FAKE_CLAUDE_MODE ?? 'normal';
  const settingsArg = flag('--settings');
  const resumed = flag('--resume');
  if (argv.includes('--fork-session') && (!resumed || !flag('--resume-session-at'))) {
    process.stderr.write('fake-claude: --fork-session needs --resume and --resume-session-at\n');
    process.exit(2);
  }
  // a fork answers under its own session id; the other runs keep the resumed one
  const resume = argv.includes('--fork-session') ? `fake-fork-${randomUUID()}` : resumed;
  const cwd = process.cwd();

  // one user message, as the app sends it, or the catalog probe's `initialize`
  const input = createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  let stdinClosed = false;
  const closed = new Promise((resolve) => {
    input.on('close', () => {
      stdinClosed = true;
      resolve();
    });
  });
  const first = await lines.next();
  let message = first.done ? undefined : JSON.parse(first.value);
  if (message?.type === 'control_request' && message.request?.subtype === 'initialize') {
    initialize(message);
    // the catalog probe ends its input here; a run sends its user message once the mode is known
    const next = await lines.next();
    if (next.done) return;
    message = JSON.parse(next.value);
  }
  const name = process.env.FAKE_CLAUDE_FIXTURE ?? '';
  if (!NAME.test(name)) {
    process.stderr.write('fake-claude: FAKE_CLAUDE_FIXTURE is missing or invalid\n');
    process.exit(2);
  }
  if (message?.type !== 'user') {
    process.stderr.write('fake-claude: expected a stream-json user message on stdin\n');
    process.exit(2);
  }
  if (process.env.FAKE_CLAUDE_ORPHAN_PIPE) {
    const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    });
    orphan.unref();
    writeFileSync(process.env.FAKE_CLAUDE_ORPHAN_PIPE, String(orphan.pid));
  }
  if (mode === 'permissions') {
    await permissionTurn(lines, message, resume);
    await closed;
    return;
  }
  if (mode === 'configuration') {
    configurationTurn(resume);
    return;
  }

  // the recording as one timeline, by the clocks of its two sources
  const stream = readJsonl(`${name}.jsonl`).map((l) => relocate(l, cwd, resume));
  const hooks = readJsonl(`${name}.hooks.jsonl`).map((h) => relocate(h, cwd, resume));
  let at = hooks.map((h) => iso(h.capturedAt)).find(Boolean) ?? '';
  const timeline = [];
  for (const line of stream) {
    at = iso(line.timestamp) ?? at;
    if (line.type === 'system' && line.subtype === 'init') {
      if (process.env.FAKE_CLAUDE_VERSION)
        line.claude_code_version = process.env.FAKE_CLAUDE_VERSION;
      // the recording ran at `default`: the replay reports the mode this run was given
      if (argv.includes('--permission-mode')) line.permissionMode = permissionMode();
    }
    timeline.push({ kind: 'stream', at, value: line });
  }
  for (const h of hooks) timeline.push({ kind: 'hook', at: iso(h.capturedAt) ?? at, value: h });
  const ordered = timeline
    .map((t, i) => ({ t, i }))
    .sort((a, b) => (a.t.at < b.t.at ? -1 : a.t.at > b.t.at ? 1 : a.i - b.i))
    .map(({ t }) => t);

  for (const [i, item] of ordered.entries()) {
    if (mode === 'crash' && i >= ordered.length / 2) process.exit(3);
    if (item.kind === 'stream') {
      process.stdout.write(`${JSON.stringify(item.value)}\n`);
      const toolUse =
        item.value.type === 'assistant' &&
        item.value.message?.content?.some?.((c) => c.type === 'tool_use');
      if (mode === 'hang' && toolUse) await new Promise(() => {});
    } else {
      const payload = item.value.payload;
      for (const command of hookCommands(settingsArg, payload.hook_event_name))
        await runHook(command, payload);
    }
  }

  // like `claude -p`: wait for the end of the input, or give up shortly after a run without one
  if (!stdinClosed) await Promise.race([closed, new Promise((r) => setTimeout(r, 1000))]);
  process.exit(0);
}

main().catch((error) => {
  process.stderr.write(`fake-claude: ${error?.message ?? error}\n`);
  process.exit(1);
});
