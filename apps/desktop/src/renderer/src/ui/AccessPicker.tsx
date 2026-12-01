// The access level of the next turn (5j.2, levels of 5j.1 / ADR 0023). Full access is only
// requested here: the main process asks for a native confirmation every time before it applies.
import type { AgentAccess } from '@control-center/ipc-contract';
import { Icon } from './icons';
import { Select, type SelectOption } from './Select';

export const ACCESS_OPTIONS: readonly SelectOption<AgentAccess>[] = [
  {
    value: 'manual',
    label: 'Manual',
    description: 'Asks before edits and commands',
    icon: <Icon name="hand" className="ic acc-ic acc-manual" />,
  },
  {
    value: 'auto-edit',
    label: 'Accept edits',
    description: 'Edits in this worktree apply, commands ask',
    icon: <Icon name="edit-check" className="ic acc-ic acc-auto-edit" />,
  },
  {
    value: 'full',
    label: 'Full access',
    description: 'No prompts, no sandbox',
    icon: <Icon name="shield-off" className="ic acc-ic acc-full" />,
  },
];

export function AccessPicker({
  value,
  onChange,
  disabled,
  title,
  staticOpen,
  forceFocus,
}: {
  value: AgentAccess;
  onChange(access: AgentAccess): void;
  disabled?: boolean;
  title?: string;
  /** Open and still, for the components page only. */
  staticOpen?: boolean;
  /** Static focus look, for the components page only. */
  forceFocus?: boolean;
}) {
  return (
    <Select
      className={`access-pick is-${value}`}
      label="Access"
      value={value}
      options={ACCESS_OPTIONS}
      onChange={onChange}
      disabled={disabled}
      title={title}
      staticOpen={staticOpen}
      forceFocus={forceFocus}
    />
  );
}
