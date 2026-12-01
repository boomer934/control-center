// Claude or Codex for the next chat (5j.2): a Segmented whose chosen segment takes the colour of
// its provider. During a turn it is disabled, because the running agent cannot be swapped.
import { AgentMark, PROVIDER_NAME, type AgentProvider } from './AgentMark';
import { Segmented, type SegmentedOption } from './Segmented';

const PROVIDERS: readonly AgentProvider[] = ['claude', 'codex'];

export const SWITCH_BUSY_TITLE = 'Stop the turn to switch agent';

export function ProviderSwitch({
  value,
  onChange,
  busy = false,
  forceFocus,
}: {
  value: AgentProvider;
  onChange(provider: AgentProvider): void;
  /** A turn is running: the switch is disabled and says why. */
  busy?: boolean;
  /** Static focus look, for the components page only. */
  forceFocus?: boolean;
}) {
  const options: SegmentedOption<AgentProvider>[] = PROVIDERS.map((provider) => ({
    value: provider,
    name: PROVIDER_NAME[provider],
    accent: `var(--ag-${provider})`,
    label: (
      <>
        <AgentMark provider={provider} tone="inherit" className="seg-mark" />
        {PROVIDER_NAME[provider]}
      </>
    ),
  }));
  return (
    <Segmented
      className="provider-switch"
      label="Agent"
      value={value}
      options={options}
      onChange={onChange}
      disabled={busy}
      title={busy ? SWITCH_BUSY_TITLE : undefined}
      forceFocus={forceFocus}
    />
  );
}
