/* eslint-disable security/detect-non-literal-fs-filename -- All writes are inside the probe's temporary directory. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkClaudeHelp,
  checkCodex,
  inspect,
  parseFeatures,
  parseVersions,
  run,
} from './probe.mjs';
import { collectProtocol } from './protocol.mjs';

const claudeHelp = `
Usage: claude [options] [prompt]
  -p, --print                          Print response and exit
  --input-format <format>              Input format
  --output-format <format>             Output format
  -r, --resume [id]                    Resume a conversation
  --fork-session                       When resuming, create a new session ID
  --model <model>                      Model
  --effort <level>                     Effort level
                                       (low, medium, high, xhigh, max)
  --permission-prompts <target>        Delegate to --permission-prompt-tool
  --settings <path-or-json>            Settings
  --verbose                            Enable verbose output
  --include-partial-messages           Include streaming chunks
  --permission-mode <mode>             Permission mode to use for the session
                                       (choices: "acceptEdits", "auto",
                                       "bypassPermissions", "manual",
                                       "dontAsk", "plan")
`;

const object = (properties = {}, required) => ({ type: 'object', properties, required });
const array = (items) => ({ type: 'array', items });
const string = { type: 'string' };
const ref = (name) => ({ $ref: `#/definitions/${name}` });
const literal = (value) => ({ type: 'string', enum: [value] });
const message = (name, params) => object({ method: literal(name), ...(params ? { params } : {}) });

function fakeSchemas() {
  return {
    ClientRequest: {
      oneOf: [message('legacy'), message('turn/start', ref('TurnStartParams'))],
      definitions: {
        TurnStartParams: object(
          {
            threadId: string,
            input: array({
              oneOf: [
                object({ type: literal('text'), text: string, text_elements: array(object()) }),
              ],
            }),
          },
          ['threadId', 'input'],
        ),
      },
    },
    ClientNotification: { oneOf: [message('initialized')] },
    ServerRequest: {
      oneOf: [message('item/fileChange/requestApproval', object({ itemId: string }))],
    },
    ServerNotification: {
      oneOf: [message('turn/completed', object({ turn: object({ id: string }) }))],
    },
    'codex_app_server_protocol.schemas': { definitions: {} },
    'codex_app_server_protocol.v2.schemas': {
      definitions: {
        ModelListResponse: object({
          data: array({ allOf: [ref('Model')] }),
          nextCursor: { type: ['string', 'null'] },
        }),
        Model: object({ id: string }),
      },
    },
  };
}

const listedFeatures = parseFeatures(
  'guardianv2.thread_context   under development   false\r\napps   stable   true',
);
const baseline = { ...collectProtocol(fakeSchemas()), features: listedFeatures };

describe('CLI compatibility probe', () => {
  it('requires an exact version for each selected provider', () => {
    expect(parseVersions(['--codex', '0.171.0-alpha.13.2'])).toEqual({
      codex: '0.171.0-alpha.13.2',
    });
    expect(() => parseVersions([])).toThrow();
    expect(() => parseVersions(['--codex', 'latest'])).toThrow();
    expect(() => parseVersions(['--codex', '0.171.0', '--codex', '0.171.1'])).toThrow();
    expect(() => parseVersions(['--claude', '2.1.326 --flag'])).toThrow();
  });

  it('recognizes wrapped effort levels and a separately confirmed hidden option', () => {
    expect(checkClaudeHelp(claudeHelp, true)).toEqual({
      status: 'compatible',
      missingFlags: [],
      missingModes: [],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      removedEfforts: [],
    });
    expect(checkClaudeHelp(claudeHelp).missingFlags).toEqual([
      '--permission-prompt-tool',
      '--resume-session-at',
    ]);
    expect(checkClaudeHelp(claudeHelp, ['--permission-prompt-tool']).missingFlags).toEqual([
      '--resume-session-at',
    ]);
    expect(
      checkClaudeHelp(claudeHelp.replace('  --fork-session', '  --other-session'), true),
    ).toMatchObject({ status: 'broken', missingFlags: ['--fork-session'] });
    expect(checkClaudeHelp(claudeHelp.replace('  --effort', '  --other'), true)).toMatchObject({
      status: 'broken',
      missingFlags: ['--effort'],
    });
    // the access levels need their three permission modes (phase 5j.1)
    expect(
      checkClaudeHelp(claudeHelp.replace('  --permission-mode', '  --other-mode'), true),
    ).toMatchObject({ status: 'broken', missingFlags: ['--permission-mode'] });
    expect(checkClaudeHelp(claudeHelp.replace('"bypassPermissions", ', ''), true)).toMatchObject({
      status: 'broken',
      missingModes: ['bypassPermissions'],
    });
    expect(checkClaudeHelp(claudeHelp.replace(', xhigh', ''), true)).toMatchObject({
      status: 'changed',
      removedEfforts: ['xhigh'],
    });
  });

  it.each(['', '   ', 'Examples:'])('ends the effort block at %j', (line) => {
    const help = claudeHelp.replace(
      '                                       (low',
      `${line}\n                                       (low`,
    );
    expect(checkClaudeHelp(help, true)).toMatchObject({ status: 'changed', efforts: [] });
  });

  it('rejects duplicate and malformed feature rows', () => {
    expect(listedFeatures['guardianv2.thread_context']).toEqual({
      stage: 'under development',
      enabled: false,
    });
    expect(() => parseFeatures('apps   stable   true\napps   stable   false')).toThrow();
    expect(() => parseFeatures('not a feature list')).toThrow();
  });

  it('reports additive methods and features without breaking compatibility', () => {
    const schemas = fakeSchemas();
    schemas.ClientRequest.oneOf.push(message('new/method'));
    schemas['codex_app_server_protocol.v2.schemas'].definitions.Model.properties.extra = string;
    const newFeatures = { ...listedFeatures, sample: { stage: 'experimental', enabled: false } };

    expect(checkCodex(baseline, schemas, newFeatures)).toMatchObject({
      status: 'compatible',
      protocol: { addedMethods: ['ClientRequest:new/method'], changedFields: [] },
      features: { added: ['sample'] },
    });
  });

  it('reports removal of a method outside the app and changes to existing feature flags', () => {
    const schemas = fakeSchemas();
    schemas.ClientRequest.oneOf.shift();
    expect(
      checkCodex(baseline, schemas, { apps: { stage: 'stable', enabled: false } }),
    ).toMatchObject({
      status: 'changed',
      protocol: { removedMethods: ['ClientRequest:legacy'] },
      features: { removed: ['guardianv2.thread_context'], changed: [{ name: 'apps' }] },
    });
  });

  it('breaks when a used request disappears or its input acquires a required parameter', () => {
    const schemas = fakeSchemas();
    schemas.ClientRequest.oneOf.pop();
    expect(checkCodex(baseline, schemas, listedFeatures)).toMatchObject({
      status: 'broken',
      protocol: { removedMethods: ['ClientRequest:turn/start'] },
    });
    const changedInput = fakeSchemas();
    changedInput.ClientRequest.definitions.TurnStartParams.required.push('newParameter');
    expect(checkCodex(baseline, changedInput, listedFeatures)).toMatchObject({
      status: 'broken',
      protocol: { changedFields: [{ field: 'ClientRequest:turn/start.params' }] },
    });
  });

  it('breaks when a nested response field or tracked notification changes type', () => {
    const schemas = fakeSchemas();
    schemas['codex_app_server_protocol.v2.schemas'].definitions.Model.properties.id = {
      type: 'integer',
    };
    schemas.ServerNotification.oneOf[0].properties.params.properties.turn.properties.id = {
      type: 'integer',
    };
    expect(checkCodex(baseline, schemas, listedFeatures)).toMatchObject({
      status: 'broken',
      protocol: {
        changedFields: [
          {
            field: 'ServerNotification:turn/completed.params.turn.id',
            before: 'string',
            after: 'integer',
          },
          { field: 'Response:ModelListResponse.data.*.id', before: 'string', after: 'integer' },
        ],
      },
    });
  });

  it('has a committed baseline for all projected fields', () => {
    const path = new URL('../../packages/agent-compat/codex-protocol.json', import.meta.url);
    const snapshot = JSON.parse(readFileSync(path, 'utf8'));
    expect(snapshot.fields).toMatchObject({
      'ClientRequest:turn/start.params.input.*.@text.text': 'string',
      'ServerNotification:turn/completed.params.turn.id': 'string',
      'Response:ModelListResponse.data.*.id': 'string',
    });
    expect(Object.values(snapshot.fields)).not.toContain(null);
  });
});

const claudeVersion = '2.1.326';
const codexVersion = '0.171.0-alpha.13.2';
const platform = `${process.platform}-${process.arch}`;
const suffix = process.platform === 'win32' ? '.exe' : '';

function fakeLauncher(cwd, provider, native = false) {
  const modules = join(cwd, 'node_modules');
  const script =
    provider === 'codex'
      ? join(modules, '@openai/codex/bin/codex.js')
      : join(modules, '@anthropic-ai/claude-code/cli.js');
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, '');
  if (!native) return { command: process.execPath, args: [script] };

  const executable = join(modules, `@anthropic-ai/claude-code-${platform}`, `claude${suffix}`);
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, '');
  return { command: executable, args: [] };
}

const reply = (code = 0, stdout = '', stderr = '') => ({ code, stdout, stderr });

describe('inspect', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('runs the Claude steps in order, prefers the native CLI and isolates credentials', async () => {
    for (const name of [
      'ANTHROPIC_API_KEY',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'OPENAI_API_KEY',
      'CODEX_API_KEY',
      'NODE_AUTH_TOKEN',
      'NPM_TOKEN',
      'NODE_OPTIONS',
      'CODEX_HOME',
      'CLAUDE_CONFIG_DIR',
    ]) {
      vi.stubEnv(name, 'host-only-value');
    }
    let directory;
    let launcher;
    const run = vi.fn((_program, args, cwd) => {
      switch (args[0]) {
        case 'install':
          directory = cwd;
          launcher = fakeLauncher(cwd, 'claude', true);
          return reply();
        case '--version':
          return reply(0, `${claudeVersion} (Claude Code)`);
        case '--help':
          return reply(0, claudeHelp);
        case '--permission-prompt-tool':
          return reply(1, '', "error: option '--permission-prompt-tool <tool>' argument missing");
        case '--resume-session-at':
          return reply(1, '', "error: option '--resume-session-at <message id>' argument missing");
      }
    });

    expect(await inspect('claude', claudeVersion, { run })).toMatchObject({ status: 'compatible' });
    expect(run.mock.calls.map(([, args]) => args[0])).toEqual([
      'install',
      '--version',
      '--help',
      '--permission-prompt-tool',
      '--resume-session-at',
    ]);
    expect(run.mock.calls[0][1]).toContain(`@anthropic-ai/claude-code@${claudeVersion}`);
    for (const [program, , cwd, env] of run.mock.calls.slice(1)) {
      expect(program).toEqual(launcher);
      expect(cwd).toBe(directory);
      expect(env).toMatchObject({
        HOME: cwd,
        USERPROFILE: cwd,
        CODEX_HOME: cwd,
        CLAUDE_CONFIG_DIR: cwd,
      });
      expect(Object.values(env)).not.toContain('host-only-value');
    }
    expect(Object.values(run.mock.calls[0][3])).not.toContain('host-only-value');
    expect(existsSync(directory)).toBe(false);
  });

  it.each(['install', 'version', 'features', 'protocol'])(
    'stops Codex at the failed %s step',
    async (step) => {
      let launcher;
      const steps = ['install', 'version', 'features', 'protocol'];
      const commands = ['install', '--version', 'features', 'app-server'];
      const failAt = steps.indexOf(step);
      const run = vi.fn((_program, args, cwd) => {
        if (args[0] === commands.at(failAt)) return reply(1);
        if (args[0] === 'install') {
          launcher = fakeLauncher(cwd, 'codex');
          return reply();
        }
        if (args[0] === '--version') return reply(0, `codex-cli ${codexVersion}`);
        return reply(0, 'apps  stable  true');
      });

      expect(await inspect('codex', codexVersion, { run })).toEqual({
        version: codexVersion,
        status: 'broken',
        step,
      });
      expect(run.mock.calls.map(([, args]) => args[0])).toEqual(commands.slice(0, failAt + 1));
      for (const [program] of run.mock.calls.slice(1)) expect(program).toEqual(launcher);
    },
  );

  it('preserves either a compatibility result or its failed step when cleanup fails', async () => {
    const remove = vi.fn((cwd, options) => {
      rmSync(cwd, options);
      throw new Error('cleanup failed');
    });
    const run = vi.fn((_program, args, cwd) => {
      if (args[0] === 'install') {
        fakeLauncher(cwd, 'claude');
        return reply();
      }
      if (args[0] === '--version') return reply(0, `${claudeVersion} (Claude Code)`);
      if (args[0] === '--help') return reply(0, claudeHelp);
      return reply(1, '', `error: option '${args[0]} <value>' argument missing`);
    });

    expect(await inspect('claude', claudeVersion, { run, remove })).toMatchObject({
      version: claudeVersion,
      status: 'compatible',
      cleanup: 'failed',
    });
    run.mockImplementationOnce(() => reply(1));
    expect(await inspect('claude', claudeVersion, { run, remove })).toEqual({
      version: claudeVersion,
      status: 'broken',
      step: 'install',
      cleanup: 'failed',
    });
  });
});

it.skipIf(process.platform !== 'win32')(
  'terminates a running child of a JavaScript launcher on Windows',
  async () => {
    const launcher = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    child.on('spawn', () => console.log(child.pid));
    child.on('exit', () => process.exit(0));
  `;
    const command = { command: process.execPath, args: ['-e', launcher] };
    const result = await run(command, [], tmpdir(), { SystemRoot: process.env.SystemRoot }, 1500);
    const pid = Number(result.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    let processError;
    try {
      process.kill(pid, 0);
    } catch (error) {
      processError = error;
    }
    if (!processError) process.kill(pid);
    expect(result.code).toBe('timeout');
    expect(processError).toMatchObject({ code: 'ESRCH' });
  },
);
