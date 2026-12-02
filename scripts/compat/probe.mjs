// Usage: node scripts/compat/probe.mjs --claude 2.1.326 --codex 0.171.0-alpha.13.2
/* eslint-disable security/detect-non-literal-fs-filename, security/detect-object-injection -- Fixed package names, probe-owned paths and parsed inventories. */
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import {
  agentCompat,
  codexProtocolSnapshotSchema,
  exactCliVersionSchema,
} from '@control-center/agent-compat';
import { collectProtocol, compareProtocol, schemaFiles } from './protocol.mjs';

const snapshotUrl = new URL('../../packages/agent-compat/codex-protocol.json', import.meta.url);
const packageNames = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' };
const requiredClaudeFlags = [
  '-p',
  '--input-format',
  '--output-format',
  '--resume',
  // a branch of a saved session (phase 5i.3): a new session id for the resumed conversation
  '--fork-session',
  '--model',
  '--effort',
  '--permission-prompt-tool',
  '--settings',
  '--verbose',
  '--include-partial-messages',
  '--permission-mode',
];
/**
 * Options `--help` does not list: each is recognized when, given without its value, Claude Code
 * stops on the missing argument (before any session starts). `--resume-session-at` cuts a resumed
 * conversation after a message: a branch from a turn (phase 5i.3, ADR 0027).
 */
export const hiddenClaudeFlags = ['--permission-prompt-tool', '--resume-session-at'];
/** The permission modes of the access levels (phase 5j.1, ADR 0023): all must stay choices. */
const requiredPermissionModes = ['manual', 'acceptEdits', 'bypassPermissions'];
const unstyle = stripVTControlCharacters;

export function parseVersions(args) {
  const { values, tokens } = parseArgs({
    args,
    options: { claude: { type: 'string' }, codex: { type: 'string' } },
    tokens: true,
  });
  if (
    tokens.length !== Object.keys(values).length ||
    tokens.length === 0 ||
    Object.values(values).some((version) => !exactCliVersionSchema.safeParse(version).success)
  ) {
    throw new Error('Pass one exact version per CLI.');
  }
  return values;
}

/** `hidden`: the hidden options found (`true`: all of them). */
export function checkClaudeHelp(help, hidden = false) {
  const flags = new Set(hidden === true ? hiddenClaudeFlags : hidden || []);
  let effortHelp = '';
  let inEffort = false;
  let modeHelp = '';
  let inMode = false;
  for (const line of unstyle(help).split(/\r?\n/)) {
    if (line.trim() === '' || !/^\s/.test(line)) inEffort = inMode = false;
    if (line.length > 512) continue;
    // eslint-disable-next-line security/detect-unsafe-regex
    const match = /^ {2}(-[a-zA-Z]|--[a-z][\w-]*)(?:, (--[a-z][\w-]*))?(?=[ \t]|$)/.exec(line);
    if (match) {
      flags.add(match[1]);
      if (match[2]) flags.add(match[2]);
      inEffort = match[1] === '--effort';
      inMode = match[1] === '--permission-mode';
    }
    if (inEffort && effortHelp.length < 512) effortHelp += ` ${line.trim()}`;
    if (inMode && modeHelp.length < 512) modeHelp += ` ${line.trim()}`;
  }
  const modes = [...modeHelp.matchAll(/"([A-Za-z]{1,32})"/g)].map((m) => m[1]);
  const missingModes = flags.has('--permission-mode')
    ? requiredPermissionModes.filter((mode) => !modes.includes(mode))
    : [];
  const list = /\(([^()]+)\)/
    .exec(effortHelp)?.[1]
    ?.split(',')
    .map((level) => level.trim());
  const efforts = [
    ...new Set(list?.every((level) => /^[a-z][a-z\d-]{0,23}$/.test(level)) ? list : []),
  ];
  const missingFlags = [...new Set([...requiredClaudeFlags, ...hiddenClaudeFlags])].filter(
    (flag) => !flags.has(flag),
  );
  const removedEfforts = agentCompat.claude.fallbackEfforts.filter(
    (effort) => !efforts.includes(effort),
  );
  return {
    status:
      missingFlags.length > 0 || missingModes.length > 0
        ? 'broken'
        : removedEfforts.length > 0 || efforts.length > 8
          ? 'changed'
          : 'compatible',
    missingFlags,
    missingModes,
    efforts,
    removedEfforts,
  };
}

export function parseFeatures(output) {
  const features = new Map();
  for (const raw of unstyle(output).trim().split(/\r?\n/)) {
    if (raw.length > 240 || features.size >= 4096) throw new Error('feature list exceeds limit');
    const match = /^([a-z][a-z0-9_.-]{0,127})\s+([a-z][a-z -]{0,39}?)\s+(true|false)$/.exec(
      raw.trim(),
    );
    if (!match || features.has(match[1])) throw new Error('unexpected feature list');
    features.set(match[1], { stage: match[2], enabled: match[3] === 'true' });
  }
  return Object.fromEntries([...features].sort(([a], [b]) => a.localeCompare(b, 'en')));
}

function compareFeatures(baseline, current) {
  const added = Object.keys(current).filter((name) => !Object.hasOwn(baseline, name));
  const removed = Object.keys(baseline).filter((name) => !Object.hasOwn(current, name));
  const changed = Object.entries(baseline).flatMap(([name, before]) => {
    if (!Object.hasOwn(current, name)) return [];
    const after = current[name];
    return before.enabled === after.enabled && before.stage === after.stage
      ? []
      : [{ name, before, after }];
  });
  return { added, removed, changed };
}

export function checkCodex(baseline, schemas, listedFeatures) {
  const protocol = compareProtocol(baseline, collectProtocol(schemas));
  const features = compareFeatures(baseline.features, listedFeatures);
  const status =
    protocol.changedFields.length > 0
      ? 'broken'
      : protocol.removedMethods.length || features.removed.length || features.changed.length
        ? 'changed'
        : 'compatible';
  return { status, protocol, features };
}

function isolatedEnvironment(cwd) {
  // Pass only system values needed by Node and the OS. CLI credentials, npm configuration,
  // shell startup options and the user's configuration directories stay outside the probe.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|programfiles(?:\(x86\))?|programdata)$/i.test(key),
    ),
  );
  return {
    ...env,
    HOME: cwd,
    USERPROFILE: cwd,
    APPDATA: cwd,
    LOCALAPPDATA: cwd,
    XDG_CONFIG_HOME: cwd,
    XDG_DATA_HOME: cwd,
    XDG_CACHE_HOME: cwd,
    CODEX_HOME: cwd,
    CLAUDE_CONFIG_DIR: cwd,
    TMPDIR: cwd,
    TEMP: cwd,
    TMP: cwd,
    NO_COLOR: '1',
    CI: '1',
    npm_config_userconfig: join(cwd, 'empty-user.npmrc'),
    npm_config_globalconfig: join(cwd, 'empty-global.npmrc'),
    npm_config_cache: join(cwd, 'npm-cache'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

export function run(program, args, cwd, env, timeout = 30_000) {
  return new Promise((done) => {
    // Keep the launcher alive until taskkill can find its descendants.
    const child = spawn(program.command, [...program.args, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let failure;
    let termination;

    function stop(reason) {
      if (failure) return;
      failure = reason;
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) {
        child.stdout.destroy();
        child.stderr.destroy();
        return;
      }
      const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR ?? env.windir;
      if (process.platform === 'win32' && systemRoot && isAbsolute(systemRoot)) {
        termination = new Promise((resolveKill) => {
          execFile(
            join(systemRoot, 'System32', 'taskkill.exe'),
            ['/PID', String(child.pid), '/T', '/F'],
            { windowsHide: true, timeout: 5_000, env },
            () => {
              if (child.exitCode === null && child.signalCode === null) child.kill();
              child.stdout.destroy();
              child.stderr.destroy();
              resolveKill();
            },
          );
        });
      } else {
        child.kill();
        child.stdout.destroy();
        child.stderr.destroy();
      }
    }

    function capture(stream) {
      const chunks = [];
      let bytes = 0;
      stream.on('data', (chunk) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) stop('output-limit');
        else chunks.push(chunk);
      });
      return chunks;
    }

    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    const timer = setTimeout(() => stop('timeout'), timeout);
    child.on('error', (error) => {
      failure ??= error.code ?? 'error';
    });
    child.on('close', async (code) => {
      clearTimeout(timer);
      await termination;
      done({
        code: failure ?? code ?? 'error',
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

function npmProgram() {
  if (process.platform !== 'win32') return { command: 'npm', args: [] };
  const paths = [
    dirname(process.execPath),
    ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute),
  ];
  const script = paths
    .map((path) => join(path, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
    .find(existsSync);
  if (!script) throw new Error('npm launcher unavailable');
  return { command: process.execPath, args: [script] };
}

function cliProgram(provider, cwd) {
  const modules = join(cwd, 'node_modules');
  const platform = `${process.platform}-${process.arch}`;
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const bin = provider + suffix;
  if (provider === 'claude') {
    const native = join(modules, `@anthropic-ai/claude-code-${platform}`, bin);
    if (existsSync(native)) return { command: native, args: [] };
    // Older npm releases shipped a JavaScript launcher.
    const oldScript = join(modules, packageNames.claude, 'cli.js');
    if (existsSync(oldScript)) return { command: process.execPath, args: [oldScript] };
  } else {
    const cpu = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
    const os = { win32: 'pc-windows-msvc', linux: 'unknown-linux-musl', darwin: 'apple-darwin' }[
      process.platform
    ];
    const vendor = join(modules, `@openai/codex-${platform}`, 'vendor', `${cpu}-${os}`);
    for (const directory of ['bin', 'codex']) {
      const native = join(vendor, directory, bin);
      if (existsSync(native)) return { command: native, args: [] };
    }
    // Handles older bundled layouts through the publisher's platform resolver.
    const script = join(modules, packageNames.codex, 'bin', 'codex.js');
    if (existsSync(script)) return { command: process.execPath, args: [script] };
  }
  throw new Error('CLI launcher unavailable');
}

function readSchemas(out) {
  return Object.fromEntries(
    schemaFiles.map((name) => {
      const file = join(out, `${name}.json`);
      if (statSync(file).size > 8 * 1024 * 1024) throw new Error('protocol schema exceeds limit');
      return [name, JSON.parse(readFileSync(file, 'utf8'))];
    }),
  );
}

async function inspectInDirectory(provider, version, cwd, run) {
  let step = 'install';
  const failure = () => ({ version, status: 'broken', step });
  try {
    const env = isolatedEnvironment(cwd);
    const execute = (program, args, timeout) => run(program, args, cwd, env, timeout);
    const installed = await execute(
      npmProgram(),
      [
        'install',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--no-save',
        '--package-lock=false',
        '--registry=https://registry.npmjs.org',
        `${packageNames[provider]}@${version}`,
      ],
      180_000,
    );
    if (installed.code !== 0) return failure();

    step = 'version';
    const cli = cliProgram(provider, cwd);
    const reported = await execute(cli, ['--version']);
    const banner = unstyle(reported.stdout).trim();
    const expected = provider === 'claude' ? `${version} (Claude Code)` : `codex-cli ${version}`;
    if (reported.code !== 0 || banner !== expected) return failure();

    if (provider === 'claude') {
      step = 'help';
      const help = await execute(cli, ['--help']);
      if (help.code !== 0) return failure();
      // A recognized option without its argument exits before Claude can start a session.
      const recognized = [];
      for (const flag of hiddenClaudeFlags) {
        const hidden = await execute(cli, [flag]);
        const missing = /option ['"](--[a-z-]+)\s+<[^>]+>['"] argument missing/.exec(
          unstyle(hidden.stderr),
        );
        if (hidden.code === 1 && missing?.[1] === flag) recognized.push(flag);
      }
      return { version, ...checkClaudeHelp(help.stdout, recognized) };
    }

    step = 'features';
    const features = await execute(cli, ['features', 'list']);
    if (features.code !== 0) return failure();
    const listedFeatures = parseFeatures(features.stdout);

    step = 'protocol';
    const out = join(cwd, 'schema');
    mkdirSync(out);
    const generated = await execute(cli, [
      'app-server',
      'generate-json-schema',
      '--out',
      out,
      '--experimental',
    ]);
    if (generated.code !== 0) return failure();
    const baseline = codexProtocolSnapshotSchema.parse(
      JSON.parse(readFileSync(snapshotUrl, 'utf8')),
    );
    return { version, ...checkCodex(baseline, readSchemas(out), listedFeatures) };
  } catch {
    // Child output can include arbitrary paths and text. The report names only the failed step.
    return failure();
  }
}

export async function inspect(provider, version, { run: execute = run, remove = rmSync } = {}) {
  let cwd;
  try {
    cwd = mkdtempSync(join(tmpdir(), 'vernier-compat-'));
  } catch {
    return { version, status: 'broken', step: 'prepare' };
  }
  const result = await inspectInDirectory(provider, version, cwd, execute);
  try {
    remove(cwd, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    return { ...result, cleanup: 'failed' };
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let versions;
  try {
    versions = parseVersions(process.argv.slice(2));
  } catch {
    process.stderr.write(
      'Usage: node scripts/compat/probe.mjs [--claude EXACT_VERSION] [--codex EXACT_VERSION]\n',
    );
    process.exit(64);
  }
  const providers = Object.fromEntries(
    await Promise.all(
      Object.entries(versions).map(async ([provider, version]) => [
        provider,
        await inspect(provider, version),
      ]),
    ),
  );
  const statuses = Object.values(providers).map(({ status }) => status);
  const status = ['broken', 'changed', 'compatible'].find((candidate) =>
    statuses.includes(candidate),
  );
  process.stdout.write(`${JSON.stringify({ status, providers }, null, 2)}\n`);
  process.exitCode = { compatible: 0, changed: 1, broken: 2 }[status];
}
