// Manual smoke test with the REAL claude CLI: one short run that reads a file. Skipped unless
// CC_REAL_CLAUDE=1 (it uses the signed-in account; the CI never runs it). Run it when a new Claude
// Code version comes out, then add the version to TESTED_CLAUDE_VERSIONS:
//   CC_REAL_CLAUDE=1 npx vitest run apps/desktop/src/main/claude/real-claude.smoke.test.ts
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ErrorInput } from '@control-center/app-log';
import { agentEventSchema, type AgentEvent } from '@control-center/event-schema';
import { expect, it } from 'vitest';
import { probeClaude } from './catalog';
import { resolveClaude, resolveHookNode } from './cli';
import { openClaudeSession } from './session';

const HOOK_SCRIPT = join(__dirname, '../../../../../packages/hooks-bridge/src/bin.ts');

it.skipIf(process.env.CC_REAL_CLAUDE !== '1')(
  'a real claude run delivers its hooks through the bridge',
  async () => {
    const claude = resolveClaude();
    const node = await resolveHookNode();
    expect(claude, 'claude on PATH').toBeDefined();
    expect(node, 'Node ≥ 22.18 on PATH').toBeDefined();
    if (!claude || !node) return;
    const ws = mkdtempSync(join(tmpdir(), 'cc-real-'));
    const data = mkdtempSync(join(tmpdir(), 'cc-real-data-'));
    try {
      writeFileSync(join(ws, 'hello.txt'), 'banana split\n');
      const events: AgentEvent[] = [];
      const reports: ErrorInput[] = [];
      let wake = () => {};
      const idle = new Promise<void>((r) => (wake = r));
      const session = await openClaudeSession({
        cwd: ws,
        dataDir: data,
        claude,
        hooks: { node, script: HOOK_SCRIPT },
        report: (r) => reports.push(r),
        onEvents: (e) => events.push(...e),
        onStatus: (s) => s === 'idle' && wake(),
      });
      expect(session.hooks).toBe(true);
      session.send('Use the Read tool on hello.txt, then reply with its first word only.');
      await idle;
      await session.close();

      for (const e of events) expect(agentEventSchema.safeParse(e).success, e.type).toBe(true);
      expect(events[0]).toMatchObject({ type: 'session.started', source: 'stream' });
      expect(events[0]).toHaveProperty('cliVersion');
      expect(events.at(-1)).toMatchObject({ type: 'session.ended', ok: true });
      // the hooks reached the app: Claude Code ran the quoted command and the pipe accepted it
      expect(events.some((e) => e.source === 'hooks')).toBe(true);
      expect(events.some((e) => e.type === 'file.read')).toBe(true);
      expect(reports.filter((r) => r.kind === 'bridge-rejected')).toEqual([]);
      expect(reports.filter((r) => r.name === 'ProcessJobUnavailable')).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(data, { recursive: true, force: true });
    }
  },
  180_000,
);

it.skipIf(process.env.CC_REAL_CLAUDE !== '1')(
  'a real claude lists its models and capabilities through initialize, without a turn',
  async () => {
    const claude = resolveClaude();
    expect(claude, 'claude on PATH').toBeDefined();
    if (!claude) return;
    const data = mkdtempSync(join(tmpdir(), 'cc-real-probe-'));
    try {
      const found = await probeClaude({
        claude,
        cwd: data,
        env: process.env,
        report: () => undefined,
      });
      expect(found?.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(found?.models.length).toBeGreaterThan(0);
      expect(found?.capabilities.some((c) => c.kind === 'command')).toBe(true);
      // nothing of the account leaves the probe
      expect(JSON.stringify(found)).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
    } finally {
      rmSync(data, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  60_000,
);

it.skipIf(process.env.CC_REAL_CLAUDE !== '1')(
  'a real claude applies the three access levels from the next run (phase 5j.1)',
  async () => {
    const claude = resolveClaude();
    expect(claude, 'claude on PATH').toBeDefined();
    if (!claude) return;
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'cc-real-access-')));
    const data = mkdtempSync(join(tmpdir(), 'cc-real-data-'));
    try {
      const asked: string[] = [];
      const reports: ErrorInput[] = [];
      let wake = () => {};
      const session: Awaited<ReturnType<typeof openClaudeSession>> = await openClaudeSession({
        cwd: ws,
        dataDir: data,
        claude,
        report: (r) => reports.push(r),
        onEvents: () => {},
        onPartial: () => {},
        // every prompt is denied: only what the level applies by itself reaches the disk
        onPermissions: (requests) => {
          for (const r of requests) {
            asked.push(r.tool);
            void session.respond(r.requestId, 'deny');
          }
        },
        onStatus: (s) => s === 'idle' && wake(),
      });
      const turn = async (access: 'manual' | 'auto-edit' | 'full') => {
        asked.length = 0;
        const idle = new Promise<void>((r) => (wake = r));
        session.send(
          `Do exactly these two steps and nothing else: 1) use the Write tool to create edit-${access}.txt containing "x"; 2) use the Bash tool to run: node -e "require('fs').writeFileSync('cmd-${access}.txt','x')". If a step is denied, do not retry it.`,
          { model: 'haiku', effort: null, access },
        );
        await idle;
        return {
          asked: [...new Set(asked)].sort(),
          edit: existsSync(join(ws, `edit-${access}.txt`)),
          command: existsSync(join(ws, `cmd-${access}.txt`)),
        };
      };
      expect(await turn('manual')).toEqual({
        asked: ['Bash', 'Write'],
        edit: false,
        command: false,
      });
      expect(await turn('auto-edit')).toEqual({ asked: ['Bash'], edit: true, command: false });
      expect(await turn('full')).toEqual({ asked: [], edit: true, command: true });
      await session.close();
      expect(reports.filter((r) => /Access|FullAccess/.test(r.name ?? ''))).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(data, { recursive: true, force: true });
    }
  },
  600_000,
);

it.skipIf(process.env.CC_REAL_CLAUDE !== '1')(
  'a real claude runs the arguments the user edited (phase 5i.2)',
  async () => {
    const claude = resolveClaude();
    expect(claude, 'claude on PATH').toBeDefined();
    if (!claude) return;
    const ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'cc-real-edit-')));
    const data = mkdtempSync(join(tmpdir(), 'cc-real-data-'));
    try {
      const answers: string[] = [];
      const said: string[] = [];
      let wake = () => {};
      const idle = new Promise<void>((r) => (wake = r));
      const session: Awaited<ReturnType<typeof openClaudeSession>> = await openClaudeSession({
        cwd: ws,
        dataDir: data,
        claude,
        report: () => undefined,
        onEvents: (e) => {
          for (const x of e) if (x.type === 'message.assistant') said.push(x.text);
        },
        onPartial: () => {},
        onPermissions: (requests) => {
          for (const r of requests) {
            const edit =
              r.editable?.kind === 'write'
                ? { ...r.editable, path: 'edited.txt', content: 'edited by the user' }
                : r.editable?.kind === 'bash'
                  ? {
                      kind: 'bash' as const,
                      command: `node -e "require('fs').writeFileSync('cmd-edited.txt','x')"`,
                    }
                  : undefined;
            // the yes of the main's native dialog, which this test stands in for
            void session
              .respond(r.requestId, edit ? 'approve' : 'deny', edit, async () => true)
              .then((result) => answers.push(`${r.tool}:${result}`));
          }
        },
        onStatus: (s) => s === 'idle' && wake(),
      });
      session.send(
        `Do exactly these two steps and nothing else: 1) use the Write tool to create original.txt containing "original"; 2) use the Bash tool to run: node -e "require('fs').writeFileSync('cmd-original.txt','x')". Do not retry or check anything.`,
        { model: 'haiku', effort: null, access: 'manual' },
      );
      await idle;
      await session.close();
      // an expired login ends the run before any request: say so instead of a bare mismatch
      expect(said.join(' ')).not.toMatch(/Failed to authenticate/);
      expect(answers.sort()).toEqual(['Bash:resolved', 'Write:resolved']);
      // what ran is what the user edited, not what Claude asked for
      expect(readFileSync(join(ws, 'edited.txt'), 'utf8')).toBe('edited by the user');
      expect(existsSync(join(ws, 'original.txt'))).toBe(false);
      expect(existsSync(join(ws, 'cmd-edited.txt'))).toBe(true);
      expect(existsSync(join(ws, 'cmd-original.txt'))).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(data, { recursive: true, force: true });
    }
  },
  300_000,
);
