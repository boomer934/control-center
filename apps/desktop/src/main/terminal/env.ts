/**
 * Variables that belong to the app or its runtime, not to the user's shell. The terminal is the
 * user's own shell, so their variables stay (PATH, proxies, tokens they exported themselves); what
 * goes are the switches that would change how child programs behave or reveal the app's internals:
 * Electron and Chromium switches (`ELECTRON_RUN_AS_NODE` turns any Electron app into Node), the
 * package-manager lifecycle variables of `pnpm dev`, and the app's own test and recording switches.
 */
const APP_VARIABLES = [
  /^ELECTRON_/i,
  /^CHROME_CRASHPAD_PIPE_NAME$/i,
  /^npm_/i,
  /^CC_(E2E|REAL)_/i,
  /^VERNIER_/i,
];

/** The environment for a new pty: the user's variables, without the app's (see SICUREZZA.md). */
export function terminalEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || APP_VARIABLES.some((pattern) => pattern.test(key))) continue;
    out[key] = value;
  }
  return out;
}
