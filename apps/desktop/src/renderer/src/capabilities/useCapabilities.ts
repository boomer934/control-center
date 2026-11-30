import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentInventory,
  CapabilityList,
  CapabilityMarkSeenResult,
} from '@control-center/ipc-contract';

interface InventoryState {
  list: CapabilityList | null;
  failed: boolean;
  versionChanges: AgentInventory[];
}

export function useCapabilities() {
  const [inventory, setInventory] = useState<InventoryState>({
    list: null,
    failed: false,
    versionChanges: [],
  });
  const read = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++read.current;
    try {
      const list = await window.api.capabilities.list();
      if (request !== read.current) return;
      setInventory((previous) => {
        const before = previous.list;
        if (before && list.revision < before.revision) return previous;
        const updates = list.agents.filter((agent) => {
          const version = before?.agents.find((item) => item.agent === agent.agent)?.version;
          return agent.state === 'ready' && version && agent.version && version !== agent.version;
        });
        return {
          list,
          failed: false,
          versionChanges: [
            ...previous.versionChanges.filter(
              (item) => !updates.some((a) => a.agent === item.agent),
            ),
            ...updates,
          ],
        };
      });
    } catch {
      if (request === read.current) setInventory((previous) => ({ ...previous, failed: true }));
    }
  }, []);

  useEffect(() => {
    const unsubscribe = window.api.capabilities.onChanged(() => void refresh());
    void refresh();
    return () => {
      unsubscribe();
      read.current += 1;
    };
  }, [refresh]);

  const markSeen = async (revision: number): Promise<CapabilityMarkSeenResult> => {
    const result = await window.api.capabilities.markSeen({ revision });
    await refresh();
    return result;
  };

  const clearVersionChanges = useCallback(() => {
    setInventory((previous) => {
      if (previous.versionChanges.length === 0) return previous;
      return { ...previous, versionChanges: [] };
    });
  }, []);

  return {
    ...inventory,
    refresh,
    markSeen,
    clearVersionChanges,
  };
}
