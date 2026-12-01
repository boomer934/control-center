// The mark of an agent provider. Claude keeps its spark; Codex has "Prisma", a hexagonal ring of
// six rounded segments with one cut, drawn for this app (an original glyph, not a vendor logo).
// While the agent works the prism turns in 60° steps; like the spark, the rotation runs on the
// HTML wrapper so the compositor handles it (ADR 0019), and reduced motion keeps it still.
import { Spark } from './Spark';

export type AgentProvider = 'claude' | 'codex';

export const PROVIDER_NAME: Record<AgentProvider, string> = { claude: 'Claude', codex: 'Codex' };

/** Two-letter sigils of the providers: fixed, so they read the same everywhere. */
export const PROVIDER_CODE: Record<AgentProvider, string> = { claude: 'CL', codex: 'EX' };

const CENTER = 8;
const RADIUS = 6;
const GAP = 1.9;
/** The last side is drawn only this far: the cut that shows the prism turning. */
const CUT = 0.42;

const PRISM = Array.from({ length: 6 }, (_, k) => {
  const at = (i: number) => {
    const a = ((-90 + 60 * i) * Math.PI) / 180;
    return [CENTER + RADIUS * Math.cos(a), CENTER + RADIUS * Math.sin(a)] as const;
  };
  const [x0, y0] = at(k);
  const [x1, y1] = at(k + 1);
  const length = Math.hypot(x1 - x0, y1 - y0);
  const ux = (x1 - x0) / length;
  const uy = (y1 - y0) / length;
  const start = GAP / 2;
  const end = k === 5 ? length * CUT : length - GAP / 2;
  const p = (t: number) => `${(x0 + ux * t).toFixed(2)} ${(y0 + uy * t).toFixed(2)}`;
  return `M${p(start)}L${p(end)}`;
}).join('');

export function Prism({
  turning = false,
  className = '',
}: {
  turning?: boolean;
  className?: string;
}) {
  return (
    <span
      className={`prism${turning ? ' turning' : ''}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 16 16">
        <path d={PRISM} />
      </svg>
    </span>
  );
}

/**
 * Glyph of a provider in its own colour (`--ag-claude`, `--ag-codex`). `tone="inherit"` keeps the
 * surrounding colour instead, for surfaces that already carry one (the waiting plate, a branch).
 */
export function AgentMark({
  provider,
  turning = false,
  tone = 'provider',
  className = '',
}: {
  provider: AgentProvider;
  turning?: boolean;
  tone?: 'provider' | 'inherit';
  className?: string;
}) {
  const cls = ['agent-mark', tone === 'provider' && `am-${provider}`, className]
    .filter(Boolean)
    .join(' ');
  return provider === 'codex' ? (
    <Prism turning={turning} className={cls} />
  ) : (
    <Spark turning={turning} className={cls} />
  );
}
