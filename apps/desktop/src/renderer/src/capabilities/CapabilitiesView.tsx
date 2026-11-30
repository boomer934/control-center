import { useMemo, useRef, useState } from 'react';
import {
  CapabilityAgentSchema,
  CapabilityKindSchema,
  type AgentInventory,
  type CapabilityAgent,
  type CapabilityEntry,
  type CapabilityKind,
  type CapabilityList,
  type CapabilityMarkSeenResult,
} from '@control-center/ipc-contract';
import { Icon } from '../ui/icons';
import { Button, TextInput } from '../ui/primitives';
import './capabilities.css';

export const CAPABILITY_AGENTS: Record<CapabilityAgent, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

const KINDS: Record<CapabilityKind, string> = {
  model: 'Models',
  command: 'Commands',
  agent: 'Agents',
  'output-style': 'Output styles',
  tool: 'Tools',
  skill: 'Skills',
  plugin: 'Plugins',
  mcp: 'MCP servers',
  hook: 'Hooks',
  app: 'Apps',
  profile: 'Profiles',
  feature: 'Features',
  flag: 'Flags',
  method: 'Protocol methods',
  capability: 'Protocol capabilities',
};

const STATUS = { new: 'New', changed: 'Changed', removed: 'Removed' };

function AgentState({ inventory }: { inventory?: AgentInventory }) {
  if (!inventory || inventory.state === 'not-read') return <span>Catalog not read yet</span>;
  if (inventory.state === 'unavailable') {
    return <span>{inventory.readAt ? 'CLI unavailable · cached catalog' : 'CLI unavailable'}</span>;
  }
  return <span>{inventory.version ?? 'Version unavailable'}</span>;
}

function Entries({ entries, news = false }: { entries: CapabilityEntry[]; news?: boolean }) {
  return (
    <ul className="cap-entries">
      {entries.map((entry) => (
        <li key={entry.kind + '/' + entry.id}>
          <div className="cap-entry-line">
            <strong>{entry.label}</strong>
            {news && entry.status !== 'seen' && (
              <span className="cap-change" data-change={entry.status}>
                {STATUS[entry.status]}
              </span>
            )}
            <span className="cap-entry-version">
              {entry.firstSeen.version
                ? 'Since ' + entry.firstSeen.version
                : 'First version unknown'}
            </span>
          </div>
          {entry.description && <p>{entry.description}</p>}
          {entry.tags.length > 0 && (
            <ul className="cap-tags" aria-label="Details">
              {entry.tags.map((tag) => (
                <li key={tag}>{tag}</li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

function InventoryGroup({
  kind,
  entries,
  expand,
}: {
  kind: CapabilityKind;
  entries: CapabilityEntry[];
  expand: boolean;
}) {
  const [open, setOpen] = useState(expand);
  return (
    <details
      className="cap-kind"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {KINDS[kind]} <span>{entries.length}</span>
      </summary>
      {open && <Entries entries={entries} />}
    </details>
  );
}

interface CapabilitiesViewProps {
  list: CapabilityList | null;
  failed: boolean;
  onRetry(): void;
  onMarkSeen(revision: number): Promise<CapabilityMarkSeenResult>;
}

export function CapabilitiesView({ list, failed, onRetry, onMarkSeen }: CapabilitiesViewProps) {
  const [query, setQuery] = useState('');
  const [agentFilter, setAgentFilter] = useState('');
  const [kindFilter, setKindFilter] = useState('');
  const [marking, setMarking] = useState(false);
  const [message, setMessage] = useState('');
  const newsHeading = useRef<HTMLHeadingElement>(null);
  const needle = query.trim().toLowerCase();

  const { news, groups } = useMemo(() => {
    const news = new Map<CapabilityAgent, CapabilityEntry[]>();
    const groups = new Map<CapabilityAgent, Map<CapabilityKind, CapabilityEntry[]>>();
    for (const entry of list?.entries ?? []) {
      if (entry.status !== 'seen') {
        if (!news.has(entry.agent)) news.set(entry.agent, []);
        news.get(entry.agent)?.push(entry);
      }
      if (
        entry.status === 'removed' ||
        (agentFilter && entry.agent !== agentFilter) ||
        (kindFilter && entry.kind !== kindFilter) ||
        (needle &&
          ![entry.label, entry.id, entry.description ?? '', ...entry.tags].some((text) =>
            text.toLowerCase().includes(needle),
          ))
      )
        continue;
      if (!groups.has(entry.agent)) groups.set(entry.agent, new Map());
      const kinds = groups.get(entry.agent);
      if (!kinds?.has(entry.kind)) kinds?.set(entry.kind, []);
      kinds?.get(entry.kind)?.push(entry);
    }
    return { news, groups };
  }, [list, agentFilter, kindFilter, needle]);

  async function markSeen(button: HTMLButtonElement) {
    if (!list || marking) return;
    const restoreFocus = document.activeElement === button;
    setMarking(true);
    setMessage('');
    try {
      const result = await onMarkSeen(list.revision);
      if (
        result !== 'stale' &&
        restoreFocus &&
        (document.activeElement === button || document.activeElement === document.body)
      ) {
        newsHeading.current?.focus();
      }
      setMessage(
        result === 'stale'
          ? 'The catalog changed. Review the latest news and try again.'
          : 'News marked as seen.',
      );
    } catch {
      setMessage('Could not mark news as seen. Try again.');
    } finally {
      setMarking(false);
    }
  }

  const filtersActive = Boolean(needle || agentFilter || kindFilter);
  const hasActiveEntries = list?.entries.some((entry) => entry.status !== 'removed');
  const agentInventory = (agent: CapabilityAgent) =>
    list?.agents.find((item) => item.agent === agent);
  return (
    <div className="view-body cap-body" data-testid="view-capabilities">
      <header className="cap-title">
        <h1>News &amp; capabilities</h1>
        <p>Browse the capabilities reported by your installed agent CLIs.</p>
      </header>

      {failed && (
        <div className="cap-empty cap-section-heading">
          <p role="alert">Could not load the latest capabilities.</p>
          <Button onClick={onRetry}>Retry</Button>
        </div>
      )}
      {!list && !failed && (
        <p className="cap-empty" role="status">
          Loading capabilities…
        </p>
      )}
      {list && (
        <>
          <section className="cap-section" aria-labelledby="cap-news">
            <header className="cap-section-heading">
              <h2 id="cap-news" ref={newsHeading} tabIndex={-1}>
                What's new
              </h2>
              {news.size > 0 && (
                <Button
                  variant="primary"
                  disabled={marking}
                  onClick={(event) => void markSeen(event.currentTarget)}
                >
                  <Icon name="check" /> Mark as seen
                </Button>
              )}
            </header>
            <p className="cap-feedback" role="status">
              {message}
            </p>
            {news.size === 0 ? (
              <p className="cap-empty">
                You're up to date. New, changed and removed capabilities will appear here.
              </p>
            ) : (
              <div className="cap-groups">
                {CapabilityAgentSchema.options.map((agent) => {
                  const entries = news.get(agent);
                  if (!entries) return null;
                  const version = agentInventory(agent)?.version;
                  return (
                    <section key={agent} className="cap-agent">
                      <h3>
                        {CAPABILITY_AGENTS[agent]} <span>{version ?? 'Version unavailable'}</span>
                      </h3>
                      <Entries entries={entries} news />
                    </section>
                  );
                })}
              </div>
            )}
            <p className="cap-source">Release notes from the web are unavailable in this view.</p>
          </section>

          <section className="cap-section" aria-labelledby="cap-inventory">
            <h2 id="cap-inventory">Capability inventory</h2>
            {hasActiveEntries && (
              <div className="cap-filters">
                <TextInput
                  type="search"
                  icon="search"
                  aria-label="Search capabilities"
                  placeholder="Search capabilities…"
                  value={query}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                />
                <select
                  aria-label="Agent"
                  value={agentFilter}
                  onChange={(event) => setAgentFilter(event.currentTarget.value)}
                >
                  <option value="">All agents</option>
                  {CapabilityAgentSchema.options.map((agent) => (
                    <option key={agent} value={agent}>
                      {CAPABILITY_AGENTS[agent]}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Capability type"
                  value={kindFilter}
                  onChange={(event) => setKindFilter(event.currentTarget.value)}
                >
                  <option value="">All types</option>
                  {CapabilityKindSchema.options.map((kind) => (
                    <option key={kind} value={kind}>
                      {KINDS[kind]}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {filtersActive && groups.size === 0 && (
              <p className="cap-empty" role="status">
                No capabilities match these filters.
              </p>
            )}
            <div className="cap-groups">
              {CapabilityAgentSchema.options
                .filter((agent) => !agentFilter || agentFilter === agent)
                .map((agent) => {
                  const inventory = agentInventory(agent);
                  const kinds = groups.get(agent);
                  return (
                    <section key={agent} className="cap-agent">
                      <h3>
                        {CAPABILITY_AGENTS[agent]} <AgentState inventory={inventory} />
                      </h3>
                      {kinds
                        ? CapabilityKindSchema.options.map((kind) => {
                            const entries = kinds.get(kind);
                            return (
                              entries && (
                                <InventoryGroup
                                  key={kind + String(filtersActive)}
                                  kind={kind}
                                  entries={entries}
                                  expand={filtersActive}
                                />
                              )
                            );
                          })
                        : inventory?.state === 'ready' &&
                          !filtersActive && (
                            <p className="cap-empty">The CLI reported no capabilities.</p>
                          )}
                    </section>
                  );
                })}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
