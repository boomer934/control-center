// File-type icons of the Live map: one authored sprite (16 px grid, 1.5 px rounded strokes, the
// stroke weight of the design system glyphs), coloured by the `--ft-*` tokens. The shape says the
// kind of file, the colour its family; the state of a node stays on its border, fill and glyph.
import { memo } from 'react';

export type FileKind =
  | 'ts'
  | 'js'
  | 'react'
  | 'json'
  | 'md'
  | 'style'
  | 'html'
  | 'py'
  | 'go'
  | 'rs'
  | 'config'
  | 'lock'
  | 'image'
  | 'shell'
  | 'file';

/** Shape of each kind (sprite symbol) and its colour token. */
const KINDS: Record<FileKind, { shape: string; tone: string }> = {
  ts: { shape: 'braces', tone: 'ts' },
  js: { shape: 'braces', tone: 'js' },
  react: { shape: 'atom', tone: 'react' },
  json: { shape: 'brackets', tone: 'json' },
  md: { shape: 'text', tone: 'md' },
  style: { shape: 'hash', tone: 'style' },
  html: { shape: 'angle', tone: 'html' },
  py: { shape: 'py', tone: 'py' },
  go: { shape: 'go', tone: 'go' },
  rs: { shape: 'gear', tone: 'rs' },
  config: { shape: 'sliders', tone: 'config' },
  lock: { shape: 'lock', tone: 'config' },
  image: { shape: 'image', tone: 'image' },
  shell: { shape: 'prompt', tone: 'shell' },
  file: { shape: 'page', tone: '' },
};

const BY_EXTENSION: Record<string, FileKind> = {
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  tsx: 'react',
  jsx: 'react',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  csv: 'json',
  xml: 'json',
  md: 'md',
  mdx: 'md',
  txt: 'md',
  rst: 'md',
  css: 'style',
  scss: 'style',
  sass: 'style',
  less: 'style',
  html: 'html',
  htm: 'html',
  svg: 'html',
  vue: 'html',
  svelte: 'html',
  py: 'py',
  pyi: 'py',
  ipynb: 'py',
  go: 'go',
  rs: 'rs',
  yml: 'config',
  yaml: 'config',
  toml: 'config',
  ini: 'config',
  cfg: 'config',
  conf: 'config',
  env: 'config',
  lock: 'lock',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  ico: 'image',
  avif: 'image',
  mp4: 'image',
  webm: 'image',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ps1: 'shell',
  psm1: 'shell',
  bat: 'shell',
  cmd: 'shell',
};

const BY_NAME: Record<string, FileKind> = {
  dockerfile: 'config',
  makefile: 'shell',
  license: 'md',
  '.gitignore': 'config',
  '.gitattributes': 'config',
  '.npmrc': 'config',
  '.editorconfig': 'config',
  '.prettierrc': 'config',
  '.claudeignore': 'config',
  'pnpm-lock.yaml': 'lock',
  'package-lock.json': 'lock',
  'yarn.lock': 'lock',
  'cargo.lock': 'lock',
};

/** Kind of a file from its name (the base name or a path): extension first, then known names. */
export function fileKind(name: string): FileKind {
  const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase();
  const known = BY_NAME[base];
  if (known) return known;
  if (base.startsWith('.env')) return 'config';
  if (/\.config\.[cm]?[jt]s$/.test(base) || /^tsconfig.*\.json$/.test(base)) return 'config';
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? BY_EXTENSION[base.slice(dot + 1)] : undefined) ?? 'file';
}

/** Test and spec files keep their language colour and gain the flask shape. */
const isTest = (name: string) => /\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$/i.test(name);

/** The icon of a file, from the sprite (rendered once by the map with <FileIconSprite />). */
export const FileIcon = memo(function FileIcon({ name }: { name: string }) {
  const kind = fileKind(name);
  const { shape, tone } = KINDS[kind];
  return (
    <svg className={`ft${tone ? ` ft-${tone}` : ''}`} viewBox="0 0 16 16" aria-hidden="true">
      <use href={`#ft-${isTest(name) ? 'test' : shape}`} />
    </svg>
  );
});

/** Open or closed folder, same stroke as the file icons. */
export function FolderIcon({ open = false }: { open?: boolean }) {
  return (
    <svg className="ft ft-folder" viewBox="0 0 16 16" aria-hidden="true">
      <use href={open ? '#ft-folder-open' : '#ft-folder'} />
    </svg>
  );
}

/** Chevron that turns with the folder state (down: open). */
export function Chevron({ open }: { open: boolean }) {
  return (
    <svg className={`chev${open ? ' open' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

// The symbols use currentColor; stroke width, caps and joins come from map.css (`.ft`).
const SPRITE = `
<symbol id="ft-page" viewBox="0 0 16 16"><path d="M4 1.75h5l3.25 3.25v9.25H4z"/><path d="M9 1.75V5h3.25"/></symbol>
<symbol id="ft-braces" viewBox="0 0 16 16"><path d="M5.5 2.5c-1.5 0-2 .6-2 2v1.6c0 .9-.5 1.4-1.5 1.9 1 .5 1.5 1 1.5 1.9v1.6c0 1.4.5 2 2 2"/><path d="M10.5 2.5c1.5 0 2 .6 2 2v1.6c0 .9.5 1.4 1.5 1.9-1 .5-1.5 1-1.5 1.9v1.6c0 1.4-.5 2-2 2"/></symbol>
<symbol id="ft-atom" viewBox="0 0 16 16"><ellipse cx="8" cy="8" rx="6.25" ry="2.5"/><ellipse cx="8" cy="8" rx="6.25" ry="2.5" transform="rotate(60 8 8)"/><ellipse cx="8" cy="8" rx="6.25" ry="2.5" transform="rotate(120 8 8)"/><circle cx="8" cy="8" r=".9" class="fill"/></symbol>
<symbol id="ft-brackets" viewBox="0 0 16 16"><path d="M5.5 2.5H3.25v11H5.5"/><path d="M10.5 2.5h2.25v11H10.5"/><circle cx="8" cy="8" r=".9" class="fill"/></symbol>
<symbol id="ft-text" viewBox="0 0 16 16"><path d="M2.75 4h10.5M2.75 7h10.5M2.75 10h10.5M2.75 13h6"/></symbol>
<symbol id="ft-hash" viewBox="0 0 16 16"><path d="M6.25 2.25l-1.5 11.5M11.25 2.25l-1.5 11.5M2.75 5.75h11M2.25 10.25h11"/></symbol>
<symbol id="ft-angle" viewBox="0 0 16 16"><path d="M5.25 4.25L1.75 8l3.5 3.75M10.75 4.25L14.25 8l-3.5 3.75"/><path d="M9.25 2.75l-2.5 10.5"/></symbol>
<symbol id="ft-py" viewBox="0 0 16 16"><path d="M8 7.25H4.25A1.75 1.75 0 0 1 2.5 5.5V4a1.75 1.75 0 0 1 1.75-1.75h4.5A1.75 1.75 0 0 1 10.5 4v4.75"/><path d="M8 8.75h3.75a1.75 1.75 0 0 1 1.75 1.75V12a1.75 1.75 0 0 1-1.75 1.75h-4.5A1.75 1.75 0 0 1 5.5 12V7.25"/><circle cx="5" cy="4.6" r=".75" class="fill"/><circle cx="11" cy="11.4" r=".75" class="fill"/></symbol>
<symbol id="ft-go" viewBox="0 0 16 16"><path d="M1.5 6h4M2.5 10h3"/><path d="M14.25 8a4.25 4.25 0 1 1-1.25-3"/><path d="M14.25 8H10.5"/></symbol>
<symbol id="ft-gear" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.25"/><path d="M8 1.75v2M8 12.25v2M1.75 8h2M12.25 8h2M3.6 3.6L5 5M11 11l1.4 1.4M3.6 12.4L5 11M11 5l1.4-1.4"/></symbol>
<symbol id="ft-sliders" viewBox="0 0 16 16"><path d="M2.5 4.5h11M2.5 11.5h11"/><circle cx="6" cy="4.5" r="1.75" class="hole"/><circle cx="10.5" cy="11.5" r="1.75" class="hole"/></symbol>
<symbol id="ft-lock" viewBox="0 0 16 16"><rect x="3" y="7" width="10" height="7" rx="1.75"/><path d="M5.25 7V5.25a2.75 2.75 0 0 1 5.5 0V7"/><path d="M8 9.75v1.5"/></symbol>
<symbol id="ft-image" viewBox="0 0 16 16"><rect x="2" y="2.75" width="12" height="10.5" rx="1.75"/><circle cx="5.75" cy="6.25" r="1.1"/><path d="M2.5 12l3.75-3.5 2.5 2.25L11 8.5l2.75 2.75"/></symbol>
<symbol id="ft-prompt" viewBox="0 0 16 16"><path d="M2.75 4.25L6.5 8l-3.75 3.75"/><path d="M8.5 12h4.75"/></symbol>
<symbol id="ft-test" viewBox="0 0 16 16"><path d="M6 1.75h4M6.75 1.75v4.5L2.9 12.6a1.1 1.1 0 0 0 .95 1.65h8.3a1.1 1.1 0 0 0 .95-1.65L9.25 6.25v-4.5"/><path d="M4.6 9.75h6.8"/></symbol>
<symbol id="ft-folder" viewBox="0 0 16 16"><path d="M1.75 4.25c0-.8.6-1.5 1.4-1.5h3l1.6 1.75h5.1c.8 0 1.4.6 1.4 1.4v6.35c0 .8-.6 1.5-1.4 1.5H3.15c-.8 0-1.4-.7-1.4-1.5z"/></symbol>
<symbol id="ft-folder-open" viewBox="0 0 16 16"><path d="M1.75 12V4.25c0-.8.6-1.5 1.4-1.5h3l1.6 1.75h4.6c.8 0 1.4.6 1.4 1.4V7"/><path d="M1.9 12.6l1.75-4.75c.2-.5.6-.85 1.15-.85h9.05c.6 0 1 .6.8 1.15l-1.6 4.4c-.2.5-.65.7-1.15.7H2.75c-.5 0-.95-.15-.85-.65z"/></symbol>
`;

/** Renders the file-icon symbols once per map. */
export function FileIconSprite() {
  // A constant of the bundle, never user data.
  return (
    <svg width="0" height="0" className="sr-only" aria-hidden="true">
      <defs dangerouslySetInnerHTML={{ __html: SPRITE }} />
    </svg>
  );
}
