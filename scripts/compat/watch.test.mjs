import { describe, expect, it } from 'vitest';
import {
  applyCompatible,
  compatPath,
  formatJson,
  isCompatible,
  issueBody,
  issueTitle,
  parseReport,
  planProbe,
  pullRequest,
} from './watch.mjs';

// Same shape as packages/agent-compat/compat.json (phase 5h.4).
const compat = {
  claude: {
    tested: ['2.1.322', '2.1.326'],
    fallbackModels: [
      { id: 'fable', label: 'Fable' },
      { id: 'opus', label: 'Opus' },
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'haiku', label: 'Haiku' },
    ],
    fallbackEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  codex: { tested: ['0.171.0-alpha.13.2'] },
};

const claudeOk = {
  version: '2.1.330',
  status: 'compatible',
  missingFlags: [],
  missingModes: [],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  removedEfforts: [],
};
const codexOk = {
  version: '0.172.0',
  status: 'compatible',
  protocol: { addedMethods: ['ClientRequest:new/method'], removedMethods: [], changedFields: [] },
  features: { added: ['shiny'], removed: [], changed: [] },
};

describe('compat watch plan', () => {
  it('probes only untested releases without an open review issue', () => {
    expect(planProbe(compat, { claude: '2.1.326', codex: '0.172.0' }, [])).toEqual({
      codex: '0.172.0',
    });
    expect(
      planProbe(compat, { claude: '2.1.330', codex: '0.172.0' }, [issueTitle('codex', '0.172.0')]),
    ).toEqual({ claude: '2.1.330' });
  });

  it('ignores anything that is not an exact version', () => {
    expect(planProbe(compat, { claude: 'latest', codex: '0.172.0\nclaude=1.0.0' }, [])).toEqual({});
  });
});

describe('compat watch report', () => {
  const requested = { claude: '2.1.330', codex: '0.172.0' };
  const report = (providers) => JSON.stringify({ status: 'compatible', providers });

  it('accepts only the planned providers at the planned versions', () => {
    expect(parseReport(report({ claude: claudeOk, codex: codexOk }), requested)).toEqual({
      claude: claudeOk,
      codex: codexOk,
    });
    expect(() => parseReport(report({ claude: claudeOk }), requested)).toThrow();
    expect(() =>
      parseReport(
        report({ claude: { ...claudeOk, version: '2.1.331' }, codex: codexOk }),
        requested,
      ),
    ).toThrow();
    expect(() =>
      parseReport(report({ claude: { ...claudeOk, status: 'fine' }, codex: codexOk }), requested),
    ).toThrow();
    expect(() => parseReport('x'.repeat(1024 * 1024 + 1), requested)).toThrow();
  });

  it('rejects an empty or invalid report', () => {
    expect(() => parseReport('', requested)).toThrow('report is empty');
    expect(() => parseReport(' \n', requested)).toThrow('report is empty');
    expect(() => parseReport('{"status":', requested)).toThrow();
    expect(() => parseReport('[]', requested)).toThrow('unexpected report');
  });

  it('derives compatibility from the fields, not from the status', () => {
    expect(isCompatible('claude', claudeOk, compat)).toBe(true);
    expect(isCompatible('codex', codexOk, compat)).toBe(true);
    expect(isCompatible('claude', { ...claudeOk, missingFlags: ['--effort'] }, compat)).toBe(false);
    expect(
      isCompatible('claude', { ...claudeOk, missingModes: ['bypassPermissions'] }, compat),
    ).toBe(false);
    const { missingModes: _, ...withoutModes } = claudeOk;
    expect(isCompatible('claude', withoutModes, compat)).toBe(false);
    expect(isCompatible('claude', { ...claudeOk, efforts: ['low', 'high'] }, compat)).toBe(false);
    expect(
      isCompatible('claude', { ...claudeOk, efforts: [...claudeOk.efforts, 'Bad Level'] }, compat),
    ).toBe(false);
    expect(
      isCompatible(
        'codex',
        { ...codexOk, protocol: { ...codexOk.protocol, changedFields: [{ field: 'x' }] } },
        compat,
      ),
    ).toBe(false);
    expect(
      isCompatible(
        'codex',
        { ...codexOk, features: { ...codexOk.features, removed: ['apps'] } },
        compat,
      ),
    ).toBe(false);
    expect(isCompatible('codex', { version: '0.172.0', status: 'compatible' }, compat)).toBe(false);
    expect(isCompatible('codex', { ...codexOk, status: 'changed' }, compat)).toBe(false);
  });
});

describe('compat watch output', () => {
  it('appends tested versions and new Claude effort levels only', () => {
    const next = applyCompatible(compat, {
      claude: { ...claudeOk, efforts: [...claudeOk.efforts, 'ultra'] },
      codex: codexOk,
    });
    expect(next.claude.tested).toEqual(['2.1.322', '2.1.326', '2.1.330']);
    expect(next.claude.fallbackEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(next.claude.fallbackModels).toEqual(compat.claude.fallbackModels);
    expect(next.codex.tested).toEqual(['0.171.0-alpha.13.2', '0.172.0']);
    expect(compat.claude.tested).toHaveLength(2);
  });

  it('formats compat.json the way prettier checks it', async () => {
    const prettier = await import('prettier');
    const options = (await prettier.resolveConfig(compatPath)) ?? {};
    const text = await formatJson(compatPath, applyCompatible(compat, { codex: codexOk }));
    expect(await prettier.check(text, { ...options, filepath: compatPath })).toBe(true);
    expect(JSON.parse(text).codex.tested).toContain('0.172.0');
  });

  it('names the pull request with a conventional title and a compat/ branch', () => {
    expect(pullRequest({ claude: claudeOk, codex: codexOk })).toMatchObject({
      branch: 'compat/claude-2.1.330-codex-0.172.0',
      title: 'chore(compat): test Claude Code 2.1.330 and Codex 0.172.0',
    });
  });

  it('keeps the report inside the code fence of the issue', () => {
    const body = issueBody('codex', {
      ...codexOk,
      status: 'broken',
      protocol: { changedFields: [{ field: '```\n@someone', before: 'x'.repeat(500) }] },
    });
    expect(body.match(/```/g)).toHaveLength(2);
    expect(body).not.toContain('x'.repeat(201));
    expect(issueTitle('codex', '0.172.0')).toBe('compat: Codex 0.172.0 needs review');
  });
});
