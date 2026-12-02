import { useEffect, useState } from 'react';
import type { DockerContainersResult, DockerStats } from '@control-center/ipc-contract';

const REFRESH_MS = 5_000;
const STATS_CONCURRENCY = 4;

export function useDockerContainers() {
  const [list, setList] = useState<Exclude<DockerContainersResult, { status: 'busy' }> | null>(
    null,
  );
  const [stats, setStats] = useState<Record<string, DockerStats | null>>({});

  useEffect(() => {
    const api = window.api.infra;
    let active = true;
    let busy = false;
    let queued = false;
    let revision = 0;
    let generation = 0;

    async function refresh() {
      if (!active || document.hidden) return;
      if (busy) {
        queued = true;
        return;
      }
      busy = true;
      const current = generation;
      const canPublish = () => active && !document.hidden && generation === current;
      try {
        const result = await api
          .dockerContainers()
          .catch(() => ({ status: 'unavailable' as const }));
        if (!canPublish() || result.status === 'busy') return;
        if (result.status === 'unavailable') {
          setList(result);
          setStats({});
          return;
        }
        if (result.revision < revision) return;
        revision = result.revision;
        const running = result.containers.filter(({ state }) => state === 'running');
        setList(result);
        setStats((previous) =>
          Object.fromEntries(running.map(({ id }) => [id, previous[id] ?? null])),
        );
        // All running rows get a sample. Small workloads finish in one batch and large ones
        // drain without overlapping polls or opening an unbounded number of sockets.
        for (let index = 0; index < running.length && canPublish(); index += STATS_CONCURRENCY) {
          const batch = await Promise.all(
            running
              .slice(index, index + STATS_CONCURRENCY)
              .map(
                async ({ id }) => [id, await api.dockerStats({ id }).catch(() => null)] as const,
              ),
          );
          if (canPublish()) setStats((previous) => ({ ...previous, ...Object.fromEntries(batch) }));
        }
      } finally {
        busy = false;
        if (queued) {
          queued = false;
          void refresh();
        }
      }
    }

    const stop = api.onChanged(({ revision: next }) => {
      if (next <= revision) return;
      revision = next;
      generation += 1;
      void refresh();
    });
    const visibilityChanged = () => {
      generation += 1;
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    void refresh();
    return () => {
      active = false;
      stop();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, []);

  return { list, stats };
}
