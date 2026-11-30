// The mark of a Claude agent: a burst of rounded rays of uneven length, drawn for this app (an
// original glyph, not the vendor logo). It turns while the agent works (`.spark.turning`, CSS on
// the compositor) and stays still otherwise or with reduced motion.

/** Rays as [angle in degrees, length 0–1]: uneven on purpose, so the burst reads as hand-made. */
const RAYS: [number, number][] = [
  [0, 1],
  [33, 0.74],
  [61, 0.92],
  [92, 0.7],
  [122, 1],
  [151, 0.78],
  [182, 0.94],
  [211, 0.72],
  [241, 0.98],
  [272, 0.76],
  [302, 0.9],
  [331, 0.7],
];

const INNER = 2.4;
const OUTER = 7.2;

const PATH = RAYS.map(([deg, len]) => {
  const a = (deg * Math.PI) / 180;
  const r = INNER + (OUTER - INNER) * len;
  const x0 = 8 + Math.cos(a) * INNER;
  const y0 = 8 + Math.sin(a) * INNER;
  const x1 = 8 + Math.cos(a) * r;
  const y1 = 8 + Math.sin(a) * r;
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}L${x1.toFixed(2)} ${y1.toFixed(2)}`;
}).join('');

export function Spark({
  turning = false,
  className = '',
}: {
  turning?: boolean;
  className?: string;
}) {
  return (
    // The rotation runs on the HTML wrapper: Chrome composites transform animations of HTML
    // elements, not of SVG ones, and an SVG that turns would restyle the whole map every frame.
    <span
      className={`spark${turning ? ' turning' : ''}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 16 16">
        <path d={PATH} />
      </svg>
    </span>
  );
}
