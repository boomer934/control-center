import { describe, expect, it } from 'vitest';
import { terminalEnv } from './env';

describe('terminalEnv', () => {
  it('keeps the user’s variables and drops the app’s and the runtime’s', () => {
    const env = terminalEnv({
      Path: 'C:\\Windows\\System32',
      USERPROFILE: 'C:\\Users\\someone',
      GH_TOKEN: 'user-exported',
      HTTPS_PROXY: 'http://proxy:8080',
      NODE_OPTIONS: '--max-old-space-size=4096',
      CC: 'gcc',
      ELECTRON_RUN_AS_NODE: '1',
      electron_renderer_url: 'http://localhost:5173',
      CHROME_CRASHPAD_PIPE_NAME: '\\\\.\\pipe\\crashpad',
      npm_lifecycle_event: 'dev',
      npm_config_user_agent: 'pnpm/10',
      CC_E2E_MACHINE_SNAPSHOT: '1',
      CC_REAL_CLAUDE: '1',
      VERNIER_HOOKS_SESSION: 'sessione-07',
      EMPTY: undefined,
    });
    expect(env).toEqual({
      Path: 'C:\\Windows\\System32',
      USERPROFILE: 'C:\\Users\\someone',
      GH_TOKEN: 'user-exported',
      HTTPS_PROXY: 'http://proxy:8080',
      NODE_OPTIONS: '--max-old-space-size=4096',
      CC: 'gcc',
    });
  });

  it('does not change the environment it reads', () => {
    const source = { Path: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' };
    terminalEnv(source);
    expect(source).toEqual({ Path: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' });
  });
});
