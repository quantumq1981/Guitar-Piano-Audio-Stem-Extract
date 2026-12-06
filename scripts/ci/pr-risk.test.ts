import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM script without type declarations
import { RULES, formatReport, parseUnifiedDiff, scanDiff } from './pr-risk.mjs';

type Finding = { rule: { id: string }; hits: { path: string; line: string }[] };
const ids = (fs: Finding[]) => fs.map((f) => f.rule.id);

const diff = (path: string, ...added: string[]) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1,0 +1,2 @@', ...added.map((l) => `+${l}`)].join('\n');

describe('pr-risk', () => {
  it('parses added lines per file and skips deleted files', () => {
    const text = [diff('apps/web/src/a.tsx', 'const x = 1;', 'await y();'), '--- a/gone.ts', '+++ /dev/null', '-old'].join('\n');
    expect(parseUnifiedDiff(text)).toEqual([{ path: 'apps/web/src/a.tsx', added: ['const x = 1;', 'await y();'] }]);
  });

  it('flags the PR #42 microphone case (await in a component) as lifecycle', () => {
    const files = parseUnifiedDiff(diff('apps/web/src/components/Enhance.tsx', '    await r.start();'));
    expect(ids(scanDiff(files))).toContain('lifecycle');
  });

  it('flags the PR #24 cases (listen-only guards)', () => {
    const files = parseUnifiedDiff(diff('apps/web/src/inference/disk-run-client.ts', "document.addEventListener('visibilitychange', onHide);"));
    expect(ids(scanDiff(files))).toEqual(expect.arrayContaining(['lifecycle', 'guards-now']));
  });

  it('flags the PR #40 case (argv parsing in a script)', () => {
    const files = parseUnifiedDiff(diff('packages/server/scripts/beats-parity.ts', "const threadsAt = process.argv.indexOf('--threads');"));
    expect(ids(scanDiff(files))).toContain('argv');
  });

  it('flags the PR #22 case (min over scores)', () => {
    const files = parseUnifiedDiff(diff('packages/server/scripts/compare-models.ts', 'if (snr < worst) worst = snr;'));
    expect(ids(scanDiff(files))).toContain('invalid-numbers');
  });

  it('flags the PR #29 case (a second sample-rate source)', () => {
    const files = parseUnifiedDiff(diff('apps/web/src/components/StemMixer.tsx', 'const rate = context.sampleRate;'));
    expect(ids(scanDiff(files))).toContain('single-source');
  });

  it('flags the PR #38 case (a counter advanced by the requested amount)', () => {
    const files = parseUnifiedDiff(diff('apps/web/src/audio/stretched-mix.ts', '      this.#fed += adv;'));
    expect(ids(scanDiff(files))).toContain('single-source');
  });

  it('flags model, e2e and enhance files by path alone', () => {
    const files = parseUnifiedDiff(
      [diff('packages/core/src/models/registry.ts', 'x'), diff('scripts/e2e/enhance.mjs', 'x'), diff('packages/core/src/enhance/plan.ts', 'x')].join('\n'),
    );
    expect(ids(scanDiff(files))).toEqual(expect.arrayContaining(['model-artifact', 'e2e', 'enhance-dsp']));
  });

  it('ignores comment-only lines and unrelated files', () => {
    const files = parseUnifiedDiff([diff('apps/web/src/a.ts', '// await nothing here', ' * await in a doc comment'), diff('docs/API.md', 'await')].join('\n'));
    expect(scanDiff(files)).toEqual([]);
  });

  it('every rule names a skill, and the report says a clean scan proves nothing', () => {
    for (const r of RULES as { skill: string }[]) expect(r.skill.length).toBeGreaterThan(0);
    expect(formatReport([], 'origin/main')).toMatch(/not evidence of safety/);
  });
});
