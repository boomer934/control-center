import type { AgentAccess } from '@control-center/ipc-contract';
import { useState } from 'react';
import { AccessPicker } from '../ui/AccessPicker';
import { AgentMark, PROVIDER_NAME, type AgentProvider } from '../ui/AgentMark';
import { Glyph, Icon } from '../ui/icons';
import { ProviderSwitch } from '../ui/ProviderSwitch';
import { Segmented, type SegmentedOption } from '../ui/Segmented';
import { Select, type SelectOption } from '../ui/Select';
import {
  Badge,
  Button,
  Check,
  Field,
  FilterTag,
  IconButton,
  Kbd,
  Sigil,
  StateTag,
  Switch,
  Tag,
  TextInput,
  type SemanticState,
} from '../ui/primitives';

const STATES: SemanticState[] = [
  'idle',
  'reading',
  'writing',
  'running',
  'waiting',
  'error',
  'done',
];

const MODELS: SelectOption<string>[] = [
  { value: 'opus', label: 'Opus 5.5' },
  { value: 'sonnet', label: 'Sonnet 5.5' },
  { value: 'haiku', label: 'Haiku 5.5' },
  { value: 'sonnet-4', label: 'Sonnet 4', disabled: true },
];

const EFFORTS: SelectOption<string>[] = [
  { value: 'low', label: 'Low', description: 'Fast, for small edits' },
  { value: 'medium', label: 'Medium', description: 'The default of the CLI' },
  { value: 'high', label: 'High', description: 'Thinks longer before acting' },
];

const DENSITY: SegmentedOption<string>[] = [
  { value: 'compact', label: 'Compact' },
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'auto', label: 'Auto', disabled: true },
];

const PROVIDERS: AgentProvider[] = ['claude', 'codex'];

/**
 * Internal page with every base component and all its states. The visual tests take their
 * screenshots here, so nothing on it moves or depends on data.
 */
export function ComponentsPage() {
  const [filters, setFilters] = useState({ errors: true, warnings: false });
  const [sw, setSw] = useState(true);
  const [chk, setChk] = useState(true);
  const [model, setModel] = useState('sonnet');
  const [effort, setEffort] = useState('medium');
  const [access, setAccess] = useState<AgentAccess>('manual');
  const [density, setDensity] = useState('compact');
  const [provider, setProvider] = useState<AgentProvider>('claude');
  const noop = () => undefined;

  return (
    <div className="gallery" data-testid="components-page">
      <h1 className="gallery-title">Components</h1>

      <section id="states" data-testid="gal-states" aria-labelledby="gal-states-h">
        <h2 id="gal-states-h">Semantic states</h2>
        <div className="gal-row">
          {STATES.map((s) => (
            <StateTag key={s} state={s} />
          ))}
        </div>
      </section>

      <section id="agents" data-testid="gal-agents" aria-labelledby="gal-agents-h">
        <h2 id="gal-agents-h">Agent sigils</h2>
        <div className="gal-row">
          <Sigil code="CL" agent="claude" />
          <Sigil code="EX" agent="codex" />
          <Sigil code="C2" agent="sub" />
          <Sigil code="QW" agent="local" />
        </div>
      </section>

      <section id="marks" data-testid="gal-marks" aria-labelledby="gal-marks-h">
        <h2 id="gal-marks-h">Agent marks: colour · inherited · grayscale</h2>
        <div className="gal-row">
          {PROVIDERS.map((p) => (
            <span key={p} className="gal-mark">
              <AgentMark provider={p} />
              {PROVIDER_NAME[p]}
            </span>
          ))}
          {PROVIDERS.map((p) => (
            <span key={`${p}-inherit`} className="gal-mark">
              <AgentMark provider={p} tone="inherit" />
              {PROVIDER_NAME[p]}
            </span>
          ))}
          <span className="gal-row gal-gray">
            {PROVIDERS.map((p) => (
              <span key={`${p}-gray`} className="gal-mark">
                <AgentMark provider={p} />
                <Sigil code={p === 'codex' ? 'EX' : 'CL'} agent={p} />
              </span>
            ))}
          </span>
        </div>
      </section>

      <section id="segmented" data-testid="gal-segmented" aria-labelledby="gal-segmented-h">
        <h2 id="gal-segmented-h">Segmented and agent switch: default · focus · busy</h2>
        <div className="gal-col">
          <div className="gal-row">
            <span data-testid="demo-segmented">
              <Segmented label="Density" value={density} options={DENSITY} onChange={setDensity} />
            </span>
            <Segmented
              label="Density (focus)"
              value="comfortable"
              options={DENSITY}
              onChange={noop}
              forceFocus
            />
            <Segmented
              label="Density (disabled)"
              value="compact"
              options={DENSITY}
              onChange={noop}
              disabled
            />
          </div>
          <div className="gal-row">
            <span data-testid="demo-provider">
              <ProviderSwitch value={provider} onChange={setProvider} />
            </span>
            <ProviderSwitch value="codex" onChange={noop} forceFocus />
            <ProviderSwitch value="claude" onChange={noop} busy />
          </div>
        </div>
      </section>

      <section id="selects" data-testid="gal-selects" aria-labelledby="gal-selects-h">
        <h2 id="gal-selects-h">Selects and access: default · focus · disabled · open</h2>
        <div className="gal-col">
          <div className="gal-row">
            <span data-testid="demo-select">
              <Select label="Model" value={model} options={MODELS} onChange={setModel} />
            </span>
            <Select
              label="Model (focus)"
              value="opus"
              options={MODELS}
              onChange={noop}
              forceFocus
            />
            <Select
              label="Model (disabled)"
              value="haiku"
              options={MODELS}
              onChange={noop}
              disabled
              title="Stop the turn to change the model"
            />
            <span data-testid="demo-access">
              <AccessPicker value={access} onChange={setAccess} />
            </span>
            <AccessPicker value="auto-edit" onChange={noop} />
            <AccessPicker value="full" onChange={noop} />
          </div>
          <div className="gal-row gal-top">
            <Select
              label="Effort (open)"
              value={effort}
              options={EFFORTS}
              onChange={setEffort}
              staticOpen
            />
            <Select
              label="Model (open)"
              value="sonnet"
              options={MODELS}
              onChange={noop}
              staticOpen
            />
            <AccessPicker value="auto-edit" onChange={noop} staticOpen />
          </div>
        </div>
      </section>

      <section id="working" aria-labelledby="gal-working-h">
        <h2 id="gal-working-h">Agent marks while working (not in the visual tests: they move)</h2>
        <div className="gal-row">
          {PROVIDERS.map((p) => (
            <span key={`${p}-turning`} className="gal-mark">
              <AgentMark provider={p} turning />
              {PROVIDER_NAME[p]} works
            </span>
          ))}
        </div>
      </section>

      <section id="buttons" data-testid="gal-buttons" aria-labelledby="gal-buttons-h">
        <h2 id="gal-buttons-h">Buttons: default · hover · focus · disabled</h2>
        <div className="gal-col">
          <div className="gal-row">
            <Button variant="primary">
              Approve <Kbd>Enter</Kbd>
            </Button>
            <Button variant="primary" forceState="hover">
              Approve
            </Button>
            <Button variant="primary" forceState="focus">
              Approve
            </Button>
            <Button variant="primary" disabled>
              Approve
            </Button>
          </div>
          <div className="gal-row">
            <Button>
              Deny <Kbd>Esc</Kbd>
            </Button>
            <Button forceState="hover">Deny</Button>
            <Button forceState="focus">Deny</Button>
            <Button disabled>Deny</Button>
          </div>
          <div className="gal-row">
            <Button variant="ghost">
              <Icon name="copy" />
              Copy report
            </Button>
            <Button variant="ghost" forceState="hover">
              <Icon name="copy" />
              Copy report
            </Button>
            <Button variant="ghost" forceState="focus">
              <Icon name="copy" />
              Copy report
            </Button>
            <Button variant="ghost" disabled>
              <Icon name="copy" />
              Copy report
            </Button>
          </div>
          <div className="gal-row">
            <Button variant="danger">
              <Icon name="restore" />
              Restore 4 files
            </Button>
            <Button variant="danger" forceState="focus">
              Discard
            </Button>
            <Button variant="danger" disabled>
              Discard
            </Button>
            <Button large variant="primary">
              Finish
            </Button>
            <IconButton label="Fit" pressed={false}>
              <Icon name="fit" />
            </IconButton>
            <IconButton label="Follow" pressed>
              <Icon name="follow" />
            </IconButton>
          </div>
        </div>
      </section>

      <section id="kbd" data-testid="gal-kbd" aria-labelledby="gal-kbd-h">
        <h2 id="gal-kbd-h">Kbd</h2>
        <div className="gal-row">
          <Kbd>Ctrl+K</Kbd>
          <Kbd>Ctrl+Shift+P</Kbd>
          <Kbd>Enter</Kbd>
          <Kbd>Esc</Kbd>
        </div>
      </section>

      <section id="inputs" data-testid="gal-inputs" aria-labelledby="gal-inputs-h">
        <h2 id="gal-inputs-h">Inputs: default · focus · invalid · disabled</h2>
        <div className="gal-row gal-top">
          <Field label="Ollama URL" hint="Local only. Nothing leaves this machine.">
            <TextInput defaultValue="http://127.0.0.1:11434" aria-label="Ollama URL" />
          </Field>
          <Field label="Search">
            <TextInput icon="search" forceFocus defaultValue="schema" aria-label="Search" />
          </Field>
          <Field label="Scrollback lines" error="Must be between 1,000 and 100,000.">
            <TextInput invalid defaultValue="-200" aria-label="Scrollback lines" />
          </Field>
          <Field label="Session model">
            <TextInput
              disabled
              placeholder="Offline: Claude unavailable"
              aria-label="Session model"
            />
          </Field>
        </div>
        <div className="gal-row">
          <Switch checked={sw} onChange={setSw} label="Switch" />
          <Switch checked={false} onChange={() => undefined} label="Switch off" />
          <Check checked={chk} onChange={setChk} label="Check" />
          <Check checked={false} onChange={() => undefined} label="Check off" />
        </div>
      </section>

      <section id="chips" data-testid="gal-chips" aria-labelledby="gal-chips-h">
        <h2 id="gal-chips-h">Tags and chips</h2>
        <div className="gal-row">
          <Tag kind="live">Live 2:14</Tag>
          <Tag kind="cp">
            <Glyph name="i-flag" />
            cp-3 · before edit
          </Tag>
          <FilterTag
            pressed={filters.errors}
            onToggle={() => setFilters((f) => ({ ...f, errors: !f.errors }))}
          >
            Errors
          </FilterTag>
          <FilterTag
            pressed={filters.warnings}
            onToggle={() => setFilters((f) => ({ ...f, warnings: !f.warnings }))}
          >
            Warnings
          </FilterTag>
          <Tag kind="neutral">
            <Glyph name="i-box" />
            Docker off
          </Tag>
          <Tag kind="mono">claude-opus-5-5</Tag>
          <Badge>3</Badge>
          <Badge error>2</Badge>
        </div>
      </section>
    </div>
  );
}
