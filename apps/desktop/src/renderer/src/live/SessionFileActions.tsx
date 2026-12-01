// What the inspector offers for a file node of an open agent session (phase 5i.1): the diff of
// that session's change, from the baseline of its turn that wrote the file, and the test suites of
// the session's worktree. The result of a run shows on the session's lane in the timeline.
import { useEffect, useRef, useState } from 'react';
import type {
  SessionDiff,
  SessionDiffError,
  TestsConfirmResult,
  TestsList,
  TestsRunResult,
  TestSuite,
} from '@control-center/ipc-contract';
import { gitMessage, Patch } from '../git/GitView';
import { Glyph } from '../ui/icons';
import { Button } from '../ui/primitives';
import '../git/git.css';
import './error-actions.css';

const MIXED = 'Changed by more than one session in this turn.';

const diffMessage = (error: SessionDiffError) =>
  error === 'no-diff'
    ? 'No diff of this file belongs to this session: it did not write it, or its turn had no Git baseline.'
    : error === 'closed'
      ? 'The session is closed.'
      : gitMessage(error);

const RUNNER_MISSING =
  'The runner of this suite (the system cmd.exe, or Python on PATH) was not found.';

const confirmMessage: Record<Exclude<TestsConfirmResult, 'confirmed'>, string> = {
  cancelled: 'The suite was not allowed.',
  'not-found': 'The suite is no longer in this folder.',
  closed: 'The session is closed.',
  'workspace-unavailable': 'The session folder is no longer available.',
  'runner-unavailable': RUNNER_MISSING,
};

const startMessage: Record<Extract<TestsRunResult, { ok: false }>['error'], string> = {
  closed: 'The session is closed.',
  'workspace-unavailable': 'The session folder is no longer available.',
  'not-found': 'The suite is no longer in this folder.',
  unconfirmed: 'The suite changed since you allowed it. Allow it again.',
  busy: 'Tests are already running in this worktree.',
  'invalid-file': 'This file cannot be passed to the suite.',
  'runner-unavailable': RUNNER_MISSING,
};

/** Names a runner can take as a single test file. */
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py|_test\.py)$/;

export function SessionFileActions({
  sessionId,
  path,
  attributable,
  runsFinished,
}: {
  sessionId: string;
  path: string;
  /** The attribution the session last announced for the file, if it announced one. */
  attributable?: boolean | undefined;
  /** How many test runs of the session have ended: the list is read again when one ends. */
  runsFinished: number;
}) {
  const [diff, setDiff] = useState<SessionDiff | 'loading'>();
  const [suites, setSuites] = useState<TestsList | 'loading'>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const oneFile = TEST_FILE.test(path) ? path : undefined;
  const ended = useRef(runsFinished);

  function showDiff() {
    setDiff('loading');
    void window.api.git
      .sessionDiff({ id: sessionId, path })
      .then(setDiff, () => setDiff({ ok: false, error: 'failed' }));
  }

  function listSuites(clear = true) {
    setSuites('loading');
    if (clear) setStatus('');
    void window.api.tests
      .list({ id: sessionId })
      .then(setSuites, () => setSuites({ ok: false, error: 'closed' }));
  }

  // a run ended: the suites are free again
  useEffect(() => {
    if (ended.current === runsFinished) return;
    ended.current = runsFinished;
    if (suites && suites !== 'loading' && suites.ok && suites.running) listSuites(false);
  });

  async function run(suite: TestSuite, file?: string) {
    setBusy(true);
    setStatus('');
    try {
      if (!suite.confirmed) {
        const confirmed = await window.api.tests.confirm({ id: sessionId, suite: suite.id });
        if (confirmed !== 'confirmed') return setStatus(confirmMessage[confirmed]);
      }
      const started = await window.api.tests.start({
        id: sessionId,
        suite: suite.id,
        ...(file ? { file } : {}),
      });
      setStatus(
        started.ok
          ? `${suite.label} started. The result appears on the session's lane.`
          : startMessage[started.error],
      );
      if (started.ok) listSuites(false);
    } catch {
      setStatus('The suite could not start.');
    } finally {
      setBusy(false);
    }
  }

  const mixed =
    diff && diff !== 'loading' && diff.ok ? !diff.value.attributable : attributable === false;
  return (
    <div className="project-error-actions session-file-actions">
      <div role="group" aria-label="Session file actions">
        <Button onClick={showDiff} disabled={diff === 'loading'}>
          Show diff
        </Button>
        <Button onClick={() => listSuites()} disabled={suites === 'loading'}>
          Run tests
        </Button>
      </div>
      {mixed && (
        <p className="session-file-mixed" data-testid="diff-mixed">
          <Glyph name="s-waiting" />
          {MIXED}
        </p>
      )}
      {diff === 'loading' && <p className="shell-muted">Loading the diff…</p>}
      {diff && diff !== 'loading' && (
        <div className="session-file-diff" data-testid="session-diff">
          {diff.ok ? (
            <Patch value={diff.value.patch} label={`Session diff of ${path}`} />
          ) : (
            <p className="shell-muted">{diffMessage(diff.error)}</p>
          )}
        </div>
      )}
      {suites === 'loading' && <p className="shell-muted">Looking for test suites…</p>}
      {suites && suites !== 'loading' && !suites.ok && (
        <p className="shell-muted">
          {suites.error === 'closed'
            ? 'The session is closed.'
            : 'The session folder is no longer available.'}
        </p>
      )}
      {suites && suites !== 'loading' && suites.ok && (
        <ul className="session-file-suites" aria-label="Test suites">
          {suites.suites.length === 0 && (
            <li className="shell-muted">
              No test suite found: add a <code>test</code> script to package.json or configure
              pytest in pyproject.toml.
            </li>
          )}
          {suites.suites.map((suite) => (
            <li key={suite.id}>
              <code title={suite.command || undefined}>{suite.label}</code>
              <div role="group" aria-label={suite.label}>
                <Button disabled={busy || suites.running !== null} onClick={() => void run(suite)}>
                  {suite.confirmed ? 'Run' : 'Allow and run'}
                </Button>
                {oneFile && (
                  <Button
                    disabled={busy || suites.running !== null}
                    onClick={() => void run(suite, oneFile)}
                  >
                    Run this file
                  </Button>
                )}
              </div>
            </li>
          ))}
          {suites.running && <li className="shell-muted">Tests are running in this worktree.</li>}
        </ul>
      )}
      <p role="status">{status}</p>
    </div>
  );
}
