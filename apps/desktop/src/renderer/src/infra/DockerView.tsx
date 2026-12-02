import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  DockerAction,
  DockerActionResult,
  DockerContainer,
} from '@control-center/ipc-contract';
import { Button } from '../ui/primitives';
import { DockerLogs } from './DockerLogs';
import { useDockerContainers } from './useDockerContainers';
import './docker.css';

const actionLabels: Record<DockerAction, string> = {
  start: 'Start',
  stop: 'Stop',
  restart: 'Restart',
};
const actionNotices: Record<DockerActionResult, string> = {
  done: 'Action completed.',
  cancelled: 'Action cancelled.',
  disabled: 'Container actions are off in Settings.',
  busy: 'Another Docker action is still in progress.',
  pending: 'Docker is still processing the action.',
  'not-found': 'The container is no longer available.',
  unavailable: 'Docker is unavailable.',
  failed: 'Docker could not complete the action.',
};

function actionsFor(state: DockerContainer['state']): DockerAction[] {
  if (state === 'running') return ['stop', 'restart'];
  if (state === 'created' || state === 'exited') return ['start'];
  return [];
}

function memoryLabel(bytes: number | null | undefined): string {
  if (bytes == null) return '—';
  const mib = bytes / 1024 ** 2;
  return mib >= 1024 ? `${(mib / 1024).toFixed(2)} GiB` : `${mib.toFixed(1)} MiB`;
}

export function DockerView() {
  const { list, stats } = useDockerContainers();
  const [allowed, setAllowed] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [logId, setLogId] = useState<string>();
  const logTrigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let active = true;
    void window.api.infra
      .getSettings()
      .then(({ allowContainerActions }) => {
        if (active) setAllowed(allowContainerActions);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  async function act(id: string, action: DockerAction) {
    setPending(true);
    setNotice(actionLabels[action] + ' requested…');
    const result = await window.api.infra
      .dockerAction({ id, action })
      .catch(() => 'failed' as const);
    if (result === 'disabled') setAllowed(false);
    setNotice(actionNotices[result]);
    setPending(false);
  }

  const containers = list?.status === 'ok' ? list.containers : [];
  const logContainer = containers.find(({ id }) => id === logId);
  useLayoutEffect(() => {
    if (!logId || logContainer) return;
    if (document.activeElement === document.body) heading.current?.focus();
    setLogId(undefined);
  }, [logContainer, logId]);
  return (
    <section className="docker-view" aria-labelledby="docker-title">
      <header className="docker-title">
        <h1 ref={heading} className="shell-title" id="docker-title" tabIndex={-1}>
          Docker
        </h1>
        <a href="#/settings">Container action settings</a>
      </header>
      <p className={notice ? 'shell-muted' : 'sr-only'} role="status">
        {notice}
      </p>
      {!list && (
        <p className="shell-muted" role="status">
          Loading containers…
        </p>
      )}
      {list?.status === 'unavailable' && (
        <p className="shell-muted" role="status">
          Docker is unavailable. Start Docker Desktop to see containers.
        </p>
      )}
      {list?.status === 'ok' && containers.length === 0 && (
        <p className="shell-muted" role="status">
          There are no containers.
        </p>
      )}
      {containers.length > 0 && (
        <div className="docker-table-scroll">
          <table className="docker-table" aria-label="Docker containers">
            <thead>
              <tr>
                <th scope="col">Container</th>
                <th scope="col">Status</th>
                <th scope="col">CPU</th>
                <th scope="col">RAM</th>
                <th scope="col">
                  <span className="sr-only">Controls</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {containers.map((item) => {
                const cpu = item.state === 'running' ? stats[item.id]?.cpuPercent : null;
                const memory = item.state === 'running' ? stats[item.id]?.memoryBytes : null;
                return (
                  <Fragment key={item.id}>
                    <tr>
                      <th scope="row">
                        {item.name}
                        <span className="docker-image">{item.image}</span>
                      </th>
                      <td>
                        <span className="docker-state" data-state={item.state}>
                          {item.state}
                        </span>
                        {item.status && item.status.toLowerCase() !== item.state && (
                          <span className="docker-detail">{item.status}</span>
                        )}
                      </td>
                      <td className="docker-metric">{cpu == null ? '—' : `${cpu.toFixed(2)}%`}</td>
                      <td className="docker-metric">{memoryLabel(memory)}</td>
                      <td>
                        <div className="docker-controls">
                          <Button
                            aria-label={`Logs for ${item.name}`}
                            aria-expanded={logContainer?.id === item.id}
                            onClick={(event) => {
                              logTrigger.current = event.currentTarget;
                              setLogId(logContainer?.id === item.id ? undefined : item.id);
                            }}
                          >
                            Logs
                          </Button>
                          {allowed &&
                            actionsFor(item.state).map((action) => (
                              <Button
                                key={action}
                                disabled={pending}
                                aria-label={`${actionLabels[action]} ${item.name}`}
                                onClick={() => void act(item.id, action)}
                              >
                                {actionLabels[action]}
                              </Button>
                            ))}
                        </div>
                      </td>
                    </tr>
                    {logContainer?.id === item.id && (
                      <tr className="docker-log-row">
                        <td colSpan={5}>
                          <DockerLogs
                            container={logContainer}
                            close={() => {
                              setLogId(undefined);
                              logTrigger.current?.focus();
                            }}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
