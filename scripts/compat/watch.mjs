// Daily compatibility watch (phase 5h.6), driven by .github/workflows/compat-watch.yml.
//
//   node scripts/compat/watch.mjs plan --open-issues <titles.json>
//     Prints `claude=<version>` and `codex=<version>` lines for $GITHUB_OUTPUT: the latest npm
//     releases that compat.json does not list yet and that have no open review issue. A provider
//     with nothing new prints an empty value.
//
//   node scripts/compat/watch.mjs apply --report <report.json> --out <dir> [--claude V] [--codex V]
//     Reads the probe report for exactly the requested versions. Compatible providers are added to
//     packages/agent-compat/compat.json in place and described in <dir>/pr.json; the others get an
//     issue body in <dir>/issues.json. The report comes from a job that ran freshly published CLIs,
//     so it is validated again here and compatibility is derived from its fields, not its status.
//
//   node scripts/compat/watch.mjs check --report <report.json> [--claude V] [--codex V]
//     Fails when the report is empty or does not match the plan, so the probe job stops before
//     uploading it.
/* eslint-disable security/detect-non-literal-fs-filename, security/detect-object-injection -- Paths come from the workflow arguments and the repository; keys are the fixed provider names. */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const compatPath = fileURLToPath(
  new URL('../../packages/agent-compat/compat.json', import.meta.url),
);
export const providers = {
  claude: { package: '@anthropic-ai/claude-code', label: 'Claude Code' },
  codex: { package: '@openai/codex', label: 'Codex' },
};

// Checked only after limiting the version to 80 characters; separators cannot match identifiers.
const exactVersionPattern =
  // eslint-disable-next-line security/detect-unsafe-regex
  /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*)?$/;
const effortPattern = /^[a-z][a-z0-9-]{0,23}$/;
const MAX_EFFORTS = 8;
const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_REGISTRY_BYTES = 64 * 1024;
const STATUSES = ['compatible', 'changed', 'broken'];

export function isExactVersion(value) {
  return typeof value === 'string' && value.length <= 80 && exactVersionPattern.test(value);
}

export function issueTitle(provider, version) {
  return `compat: ${providers[provider].label} ${version} needs review`;
}

/** The providers whose latest release is neither tested nor already waiting in an open issue. */
export function planProbe(compat, latest, openTitles) {
  const open = new Set(openTitles);
  const plan = {};
  for (const provider of Object.keys(providers)) {
    const version = latest[provider];
    if (!isExactVersion(version)) continue;
    if (compat[provider].tested.includes(version)) continue;
    if (open.has(issueTitle(provider, version))) continue;
    plan[provider] = version;
  }
  return plan;
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isEmptyArray = (value) => Array.isArray(value) && value.length === 0;

/**
 * True only when the probe fields themselves show nothing removed or changed. A report whose
 * status says "compatible" without the matching fields is not trusted.
 */
export function isCompatible(provider, result, compat) {
  if (!isObject(result) || result.status !== 'compatible') return false;
  if (provider === 'claude') {
    const { efforts } = result;
    return (
      isEmptyArray(result.missingFlags) &&
      isEmptyArray(result.missingModes) &&
      isEmptyArray(result.removedEfforts) &&
      Array.isArray(efforts) &&
      efforts.length <= MAX_EFFORTS &&
      new Set(efforts).size === efforts.length &&
      efforts.every((effort) => typeof effort === 'string' && effortPattern.test(effort)) &&
      compat.claude.fallbackEfforts.every((effort) => efforts.includes(effort))
    );
  }
  const { protocol, features } = result;
  return (
    isObject(protocol) &&
    isObject(features) &&
    isEmptyArray(protocol.removedMethods) &&
    isEmptyArray(protocol.changedFields) &&
    isEmptyArray(features.removed) &&
    isEmptyArray(features.changed)
  );
}

/** Parses the probe output and keeps only the requested providers at the requested versions. */
export function parseReport(text, requested) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_REPORT_BYTES) {
    throw new Error('report exceeds limit');
  }
  if (text.trim() === '') throw new Error('report is empty');
  const report = JSON.parse(text);
  if (!isObject(report) || !isObject(report.providers)) throw new Error('unexpected report');
  const reported = Object.keys(report.providers).sort();
  const wanted = Object.keys(requested).sort();
  if (reported.join() !== wanted.join()) throw new Error('report does not match the plan');
  for (const provider of wanted) {
    const result = report.providers[provider];
    if (!isObject(result) || result.version !== requested[provider]) {
      throw new Error('report does not match the plan');
    }
    if (!STATUSES.includes(result.status)) throw new Error('unexpected status');
  }
  return report.providers;
}

/** compat.json with the compatible versions appended and any new Claude effort levels added. */
export function applyCompatible(compat, results) {
  const next = structuredClone(compat);
  for (const [provider, result] of Object.entries(results)) {
    if (!next[provider].tested.includes(result.version)) next[provider].tested.push(result.version);
    if (provider === 'claude') {
      for (const effort of result.efforts) {
        if (!next.claude.fallbackEfforts.includes(effort)) next.claude.fallbackEfforts.push(effort);
      }
      if (next.claude.fallbackEfforts.length > MAX_EFFORTS) throw new Error('too many efforts');
    }
  }
  return next;
}

/** A bounded copy for the issue body: the report text is data from a third-party binary. */
export function bounded(value, depth = 0) {
  if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 200)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (depth >= 5) return '…';
  if (Array.isArray(value)) {
    const items = value.slice(0, 50).map((item) => bounded(item, depth + 1));
    return value.length > 50 ? [...items, `… ${value.length - 50} more`] : items;
  }
  if (isObject(value)) {
    const entries = Object.entries(value).slice(0, 50);
    return Object.fromEntries(
      entries.map(([key, item]) => [key.slice(0, 80), bounded(item, depth + 1)]),
    );
  }
  return null;
}

export function issueBody(provider, result) {
  // Backticks are escaped so the report cannot close the code fence.
  const json = JSON.stringify(bounded(result), null, 2).replaceAll('`', '\\u0060');
  return [
    `The daily compatibility watch probed ${providers[provider].label} ${result.version} without login and the result is **${result.status}**.`,
    '',
    'The app was not changed and no pull request was opened. Check the report, adapt the app if needed, then add the version to `packages/agent-compat/compat.json` by hand.',
    '',
    '```json',
    json.slice(0, 60_000),
    '```',
    '',
    '_Opened by `.github/workflows/compat-watch.yml` (phase 5h.6)._',
  ].join('\n');
}

export function pullRequest(results) {
  const names = Object.entries(results).map(
    ([provider, { version }]) => `${providers[provider].label} ${version}`,
  );
  const slug = Object.entries(results)
    .map(([provider, { version }]) => `${provider}-${version}`)
    .join('-');
  return {
    branch: `compat/${slug}`,
    title: `chore(compat): test ${names.join(' and ')}`,
    body: [
      `The daily compatibility watch probed ${names.join(' and ')} without login: compatible.`,
      '',
      'This pull request only adds the versions to `packages/agent-compat/compat.json` (and any new Claude effort level). Auto-merge is on: it waits for the required checks, and the "Project memory updated" check fails if a `compat/` branch touches any other file.',
      '',
      '_Opened by `.github/workflows/compat-watch.yml` (phase 5h.6)._',
    ].join('\n'),
  };
}

async function latestVersion(packageName) {
  const url = `https://registry.npmjs.org/${packageName.replace('/', '%2f')}/latest`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`registry answered ${response.status}`);
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_REGISTRY_BYTES) throw new Error('registry answer too large');
  const { version } = JSON.parse(text);
  if (!isExactVersion(version)) throw new Error('unexpected registry version');
  return version;
}

function readJson(file, limit) {
  if (statSync(file).size > limit) throw new Error('file exceeds limit');
  return readFileSync(file, 'utf8');
}

export async function formatJson(file, value) {
  const prettier = await import('prettier');
  const options = (await prettier.resolveConfig(file)) ?? {};
  return prettier.format(JSON.stringify(value), { ...options, filepath: file });
}

async function plan(args) {
  const { values } = parseArgs({ args, options: { 'open-issues': { type: 'string' } } });
  const compat = JSON.parse(readFileSync(compatPath, 'utf8'));
  const open = values['open-issues']
    ? JSON.parse(readJson(values['open-issues'], MAX_REPORT_BYTES))
    : [];
  const titles = Array.isArray(open) ? open.map((issue) => issue?.title).filter(Boolean) : [];
  const latest = Object.fromEntries(
    await Promise.all(
      Object.entries(providers).map(async ([provider, { package: name }]) => [
        provider,
        await latestVersion(name),
      ]),
    ),
  );
  const next = planProbe(compat, latest, titles);
  for (const provider of Object.keys(providers)) {
    process.stdout.write(`${provider}=${next[provider] ?? ''}\n`);
  }
}

/** The report path, the --out directory if any, and the planned versions from the arguments. */
function reportArgs(args) {
  const { values } = parseArgs({
    args,
    options: {
      report: { type: 'string' },
      out: { type: 'string' },
      claude: { type: 'string' },
      codex: { type: 'string' },
    },
  });
  if (!values.report) throw new Error('--report is required');
  const requested = Object.fromEntries(
    Object.keys(providers)
      .filter((provider) => values[provider])
      .map((provider) => [provider, values[provider]]),
  );
  if (
    Object.keys(requested).length === 0 ||
    !Object.values(requested).every((version) => isExactVersion(version))
  ) {
    throw new Error('pass the planned exact versions');
  }
  return { report: values.report, out: values.out, requested };
}

function check(args) {
  const { report, requested } = reportArgs(args);
  parseReport(readJson(report, MAX_REPORT_BYTES), requested);
  process.stdout.write('report matches the plan\n');
}

async function apply(args) {
  const { report, out: outDir, requested } = reportArgs(args);
  if (!outDir) throw new Error('--out is required');
  const compat = JSON.parse(readFileSync(compatPath, 'utf8'));
  const results = parseReport(readJson(report, MAX_REPORT_BYTES), requested);
  const compatible = {};
  const issues = [];
  for (const [provider, result] of Object.entries(results)) {
    if (isCompatible(provider, result, compat)) compatible[provider] = result;
    else
      issues.push({
        title: issueTitle(provider, result.version),
        body: issueBody(provider, result),
      });
  }
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  issues.forEach((issue, index) => {
    issue.file = join(out, `issue-${index}.md`);
    writeFileSync(issue.file, issue.body);
  });
  writeFileSync(
    join(out, 'issues.json'),
    JSON.stringify(issues.map(({ title, file }) => ({ title, file }))),
  );
  if (Object.keys(compatible).length > 0) {
    writeFileSync(compatPath, await formatJson(compatPath, applyCompatible(compat, compatible)));
    const pr = pullRequest(compatible);
    const bodyFile = join(out, 'pr.md');
    writeFileSync(bodyFile, pr.body);
    writeFileSync(
      join(out, 'pr.json'),
      JSON.stringify({ branch: pr.branch, title: pr.title, bodyFile }),
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'plan') await plan(args);
    else if (command === 'apply') await apply(args);
    else if (command === 'check') check(args);
    else throw new Error('Usage: watch.mjs plan|apply|check …');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'failed'}\n`);
    process.exitCode = 1;
  }
}
