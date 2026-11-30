import { Glyph, Icon } from '../ui/icons';
import { hrefOf } from './route';
import type { Density, ThemePref } from '../theme/theme';
import type { WorkspaceDto } from '@control-center/ipc-contract/workspace';
import type { AppUpdateStatus } from '@control-center/ipc-contract';

interface StatusBarProps {
  errorCount: number;
  cliUpdates: { name: string; version: string | null }[];
  onOpenCapabilities(): void;
  problemsOpen: boolean;
  onToggleProblems(): void;
  theme: ThemePref;
  density: Density;
  onCycleTheme(): void;
  workspace: WorkspaceDto | null;
  sessionOpen: boolean;
  waiting: boolean;
  onShowSession(): void;
  update: AppUpdateStatus | null;
  openUpdateSettings(): void;
  restartToUpdate(): void;
}

/**
 * Status bar of the design system. Segments by priority, from the left: wait, problems, session…
 */
export function StatusBar({
  errorCount,
  cliUpdates,
  onOpenCapabilities,
  problemsOpen,
  onToggleProblems,
  theme,
  density,
  onCycleTheme,
  workspace,
  sessionOpen,
  waiting,
  onShowSession,
  update,
  openUpdateSettings,
  restartToUpdate,
}: StatusBarProps) {
  return (
    <footer className="status" data-testid="status-bar">
      {waiting && (
        <span className="s-waiting">
          <button type="button" className="status-btn" onClick={onShowSession}>
            <Glyph name="s-waiting" /> Permission needed
          </button>
        </span>
      )}
      {workspace && (
        <span className="status-workspace" title={workspace.root}>
          {workspace.name}
        </span>
      )}
      <span>{sessionOpen ? 'Claude session' : 'No session'}</span>
      <span className={errorCount > 0 ? 'err' : undefined}>
        <button
          type="button"
          className="status-btn"
          aria-expanded={problemsOpen}
          onClick={onToggleProblems}
          data-testid="status-errors"
        >
          <Glyph name="s-error" />
          <b data-testid="status-error-count">{errorCount}</b>
          <span>{errorCount === 1 ? 'problem' : 'problems'}</span>
        </button>
      </span>
      {update?.phase === 'ready' && (
        <span className="status-update">
          <button
            type="button"
            className="status-btn"
            onClick={restartToUpdate}
            title={`Install version ${update.version} and reopen Control Center`}
          >
            Restart to update
          </button>
        </span>
      )}
      {(update?.phase === 'downloading' || update?.phase === 'installing') && (
        <span className="status-update" role="status">
          {update.phase === 'downloading' ? 'Downloading update…' : 'Installing update…'}
        </span>
      )}
      {update?.phase === 'error' && (
        <span className="status-update">
          <button type="button" className="status-btn" onClick={openUpdateSettings}>
            Update failed
          </button>
        </span>
      )}
      {cliUpdates.length > 0 && (
        <span>
          <a
            className="status-btn"
            href={hrefOf('capabilities')}
            title={cliUpdates.map(({ name, version }) => `${name} ${version}`).join(', ')}
            onClick={onOpenCapabilities}
          >
            <Icon name="sparkle" className="g" />
            {cliUpdates.length === 1 ? `${cliUpdates[0]?.name} CLI updated` : 'Agent CLIs updated'}
          </a>
        </span>
      )}
      <span className="r">
        <button
          type="button"
          className="status-btn"
          onClick={onCycleTheme}
          data-testid="status-theme"
          title="Change theme (system, dark, light)"
        >
          <Icon name="sparkle" className="g" />
          theme <b data-testid="status-theme-value">{theme}</b>
        </button>
      </span>
      <span>
        density <b>{density}</b>
      </span>
    </footer>
  );
}
