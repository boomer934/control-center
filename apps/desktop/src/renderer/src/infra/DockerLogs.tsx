import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  DockerContainer,
  DockerLogLine,
  DockerLogsUpdate,
} from '@control-center/ipc-contract';
import { Button } from '../ui/primitives';

const LOG_LIMIT = 500;
const endMessages = {
  stopped: 'Log stream ended.',
  unavailable: 'Docker is unavailable.',
  failed: 'The log stream could not be read.',
  'not-found': 'The container is no longer available.',
  limit: 'Too many log streams are open.',
};

export function DockerLogs({ container, close }: { container: DockerContainer; close(): void }) {
  const [lines, setLines] = useState<DockerLogLine[]>([]);
  const [notice, setNotice] = useState('Connecting…');
  const [discarded, setDiscarded] = useState(0);
  const output = useRef<HTMLPreElement>(null);
  const follow = useRef(true);

  useLayoutEffect(() => {
    if (follow.current && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [lines]);

  useEffect(() => {
    const api = window.api.infra;
    let active = true;
    let subscription: string | undefined;
    const earlyUpdates: DockerLogsUpdate[] = [];
    const apply = (update: DockerLogsUpdate) => {
      if (update.subscription !== subscription) return;
      setLines((previous) => [...previous, ...update.lines].slice(-LOG_LIMIT));
      setDiscarded((previous) => previous + update.dropped);
      if (update.ended) {
        subscription = undefined;
        setNotice(endMessages[update.ended]);
      }
    };
    const stop = api.onDockerLogs((update) => {
      if (subscription) apply(update);
      else if (earlyUpdates.length < 4) earlyUpdates.push(update);
    });
    const unsubscribe = (id: string) =>
      void api.dockerLogsUnsubscribe({ subscription: id }).catch(() => {});
    void api
      .dockerLogsSubscribe({ id: container.id })
      .catch(() => 'unavailable' as const)
      .then((result) => {
        if (typeof result === 'string') {
          if (active) setNotice(endMessages[result]);
          return;
        }
        if (!active) {
          unsubscribe(result.subscription);
          return;
        }
        subscription = result.subscription;
        setNotice('');
        earlyUpdates.forEach(apply);
        earlyUpdates.length = 0;
      });
    return () => {
      active = false;
      stop();
      if (subscription) unsubscribe(subscription);
    };
  }, [container.id]);

  return (
    <section className="docker-logs" aria-labelledby="docker-logs-title">
      <div className="docker-logs-head">
        <h2 id="docker-logs-title">
          Logs <span>{container.name}</span>
        </h2>
        <Button onClick={close}>Close logs</Button>
      </div>
      {notice && (
        <p className="shell-muted" role="status">
          {notice}
        </p>
      )}
      {discarded > 0 && <p className="shell-muted">{discarded} lines skipped during bursts.</p>}
      {lines.length > 0 ? (
        <pre
          ref={output}
          aria-label={`Log output for ${container.name}`}
          tabIndex={0}
          onScroll={({ currentTarget: pane }) => {
            follow.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
          }}
        >
          {lines.map(({ text }) => text).join('\n')}
        </pre>
      ) : (
        !notice && <p className="shell-muted">Waiting for output…</p>
      )}
    </section>
  );
}
