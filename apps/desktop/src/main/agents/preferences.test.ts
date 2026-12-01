import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_PREFERENCES_FILE, createAgentPreferences } from './preferences';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function dataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cc-prefs-'));
  dirs.push(dir);
  return dir;
}

describe('agent preferences (phase 5j.1)', () => {
  it('starts at manual and keeps what is saved', async () => {
    const dir = dataDir();
    expect(await createAgentPreferences(dir).get()).toEqual({ defaultAccess: 'manual' });
    expect(await createAgentPreferences(dir).set({ defaultAccess: 'auto-edit' })).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, AGENT_PREFERENCES_FILE), 'utf8'))).toEqual({
      v: 1,
      defaultAccess: 'auto-edit',
    });
    expect(await createAgentPreferences(dir).get()).toEqual({ defaultAccess: 'auto-edit' });
  });

  it.each([
    ['full as the default', '{"v":1,"defaultAccess":"full"}'],
    ['an unknown version', '{"v":2,"defaultAccess":"auto-edit"}'],
    ['an extra field', '{"v":1,"defaultAccess":"auto-edit","x":1}'],
    ['broken JSON', '{"v":1,'],
    ['a file too large', `{"v":1,"defaultAccess":"auto-edit","pad":"${'x'.repeat(8192)}"}`],
  ])('reads %s as manual', async (_name, text) => {
    const dir = dataDir();
    writeFileSync(join(dir, AGENT_PREFERENCES_FILE), text);
    expect(await createAgentPreferences(dir).get()).toEqual({ defaultAccess: 'manual' });
  });

  it('saves again once a folder it could not make is back', async () => {
    const blocked = join(dataDir(), 'data');
    writeFileSync(blocked, 'a file where the folder should be');
    const prefs = createAgentPreferences(blocked);
    expect(await prefs.set({ defaultAccess: 'auto-edit' })).toBe(false);
    rmSync(blocked);
    expect(await prefs.get()).toEqual({ defaultAccess: 'manual' });
    expect(await prefs.set({ defaultAccess: 'auto-edit' })).toBe(true);
    expect(await prefs.get()).toEqual({ defaultAccess: 'auto-edit' });
  });

  it('never saves full as the default', async () => {
    const prefs = createAgentPreferences(dataDir());
    expect(await prefs.set({ defaultAccess: 'full' } as never)).toBe(false);
    expect(await prefs.get()).toEqual({ defaultAccess: 'manual' });
  });
});
