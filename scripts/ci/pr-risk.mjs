/**
 * Pre-PR risk scan: reads the diff against the base branch and says which sections of
 * `.claude/skills/pre-pr-review/SKILL.md` (and which other project skills) the change
 * needs, with the added lines that triggered each one.
 *
 * It is a POINTER, not a gate: a pattern match proves nothing about a bug, and a clean
 * scan proves nothing about its absence. Its job is to make sure the right checklist is
 * read before Codex reads the diff. Every rule exists because of a real review finding
 * (the PR numbers are in the skill).
 *
 *   node scripts/ci/pr-risk.mjs [base=origin/main]
 *
 * Pure part: `parseUnifiedDiff`, `scanDiff`, `RULES` (unit-tested in pr-risk.test.ts).
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * @typedef {{ path: string, added: string[] }} FileDiff
 * @typedef {{ id: string, title: string, skill: string, files: RegExp, lines: RegExp | null }} Rule
 * @typedef {{ rule: Rule, hits: { path: string, line: string }[] }} Finding
 */

/** @type {readonly Rule[]} */
export const RULES = [
  {
    id: 'lifecycle',
    title: 'Async work that can outlive its screen (cancel, stale result, cleanup)',
    skill: 'pre-pr-review §1',
    files: /^apps\/web\/src\/.*\.(tsx?|mjs)$/,
    lines: /\bawait\b|\.then\(|setTimeout\(|setInterval\(|new (Worker|AudioContext|OfflineAudioContext|MediaRecorder)\b|getUserMedia|addEventListener\(|\.resume\(\)|requestAnimationFrame\(/,
  },
  {
    id: 'guards-now',
    title: 'Guards that only listen for changes must also check the current state',
    skill: 'pre-pr-review §1.4',
    files: /^apps\/web\/src\//,
    lines: /visibilitychange|getBattery|chargingchange|levelchange|onLine|matchMedia\(/,
  },
  {
    id: 'single-source',
    title: 'A value with two sources (sample rate, version, file name, counters)',
    skill: 'pre-pr-review §2',
    files: /\.(tsx?|mjs)$/,
    // #29: context.sampleRate / MODEL_SAMPLE_RATE beside a buffer's own rate. #36: a version gate.
    // #38: a counter advanced by the requested amount (`#fed += adv`) instead of the delivered one.
    lines: /\b(context|ctx|audioContext)\.sampleRate\b|MODEL_SAMPLE_RATE|RUN_MANIFEST_VERSION|\.version\s*[!=]==|\+=\s*\w*(adv|want|req|frames|len)\w*\b/,
  },
  {
    id: 'invalid-numbers',
    title: 'Min/max/compare over measured numbers (NaN must not vanish)',
    skill: 'pre-pr-review §3',
    files: /\.(tsx?|mjs)$/,
    // #22: `if (snr < worst)` silently skips NaN, where Math.min propagated it.
    lines: /\b\w*(snr|score|err|db|loss|parity)\w*\s*[<>]=?\s*\w|[<>]=?\s*(worst|best|lowest|highest)\w*|Math\.(min|max)\(\.\.\./i,
  },
  {
    id: 'argv',
    title: 'Command-line argument parsing (optional flags shift positions)',
    skill: 'pre-pr-review §4',
    files: /^(scripts\/|packages\/server\/(scripts|src\/cli))/,
    lines: /process\.argv|indexOf\(['"]--|argv\.(includes|indexOf|slice|filter)/,
  },
  {
    id: 'strings-paths',
    title: 'Strings that name files or are parsed by another program',
    skill: 'pre-pr-review §4',
    files: /\.(tsx?|mjs)$/,
    lines: /quote\w*\(|\.replace\(\/\\s|encodeURI|\.wav['"`]|path\.join|FILE\s/,
  },
  {
    id: 'stored-data',
    title: 'Data that outlives the build (OPFS, run.json, cache): old data must stay reachable',
    skill: 'pre-pr-review §5',
    files: /\.(tsx?|mjs)$/,
    lines: /getDirectory|getFileHandle|createSyncAccessHandle|run\.json|parseStoredManifest|parseRunManifest|caches\.open|localStorage/,
  },
  {
    id: 'model-artifact',
    title: 'Model artifact, registry entry or parity tooling',
    skill: 'model-artifact-change',
    files: /^(packages\/core\/src\/models\/|scripts\/(fold_webgpu|mobile_\w+|beat_this_onnx)\.py|packages\/server\/scripts\/(compare-models|beats-parity)\.ts|\.github\/workflows\/(pages|mobile-graph|mobile-model)\.yml)/,
    lines: null,
  },
  {
    id: 'e2e',
    title: 'Browser E2E script',
    skill: 'browser-audio-e2e',
    files: /^scripts\/e2e\//,
    lines: null,
  },
  {
    id: 'enhance-dsp',
    title: 'Cleanup / mastering engine',
    skill: 'audio-mastering-engineer',
    files: /^packages\/core\/src\/(enhance|dsp\/(loudness|true-peak|mix-measure))\b/,
    lines: null,
  },
];

/**
 * Splits `git diff --unified=0` output into files and their added lines.
 * Deleted files (`+++ /dev/null`) are skipped: nothing of theirs can break.
 * @param {string} text
 * @returns {FileDiff[]}
 */
export function parseUnifiedDiff(text) {
  /** @type {FileDiff[]} */
  const files = [];
  /** @type {FileDiff | null} */
  let cur = null;
  for (const raw of text.split('\n')) {
    if (raw.startsWith('+++ ')) {
      const target = raw.slice(4).trim();
      cur = target === '/dev/null' ? null : { path: target.replace(/^b\//, ''), added: [] };
      if (cur) files.push(cur);
    } else if (raw.startsWith('+') && cur) {
      cur.added.push(raw.slice(1));
    }
  }
  return files;
}

/**
 * Which rules a diff touches. A rule with `lines: null` fires on the file path alone.
 * Comment-only lines are ignored, so documenting a risk does not trigger its rule.
 * @param {readonly FileDiff[]} files
 * @param {readonly Rule[]} [rules]
 * @returns {Finding[]}
 */
export function scanDiff(files, rules = RULES) {
  /** @type {Finding[]} */
  const out = [];
  for (const rule of rules) {
    /** @type {{ path: string, line: string }[]} */
    const hits = [];
    for (const f of files) {
      if (!rule.files.test(f.path)) continue;
      if (rule.lines === null) {
        hits.push({ path: f.path, line: '(file changed)' });
        continue;
      }
      for (const line of f.added) {
        const code = line.trim();
        if (code === '' || /^(\/\/|\*|\/\*|#)/.test(code)) continue;
        if (rule.lines.test(code)) hits.push({ path: f.path, line: code.length > 110 ? `${code.slice(0, 107)}…` : code });
      }
    }
    if (hits.length > 0) out.push({ rule, hits });
  }
  return out;
}

/** @param {Finding[]} findings @param {string} base */
export function formatReport(findings, base) {
  if (findings.length === 0) return `pr-risk: no checklist section matched the diff against ${base}. That is not evidence of safety; read .claude/skills/pre-pr-review/SKILL.md §0 anyway.`;
  const lines = [`pr-risk: the diff against ${base} needs these checklist sections before the PR opens:`, ''];
  for (const { rule, hits } of findings) {
    lines.push(`■ ${rule.title}  →  ${rule.skill}`);
    for (const h of hits.slice(0, 6)) lines.push(`    ${h.path}: ${h.line}`);
    if (hits.length > 6) lines.push(`    … ${hits.length - 6} more`);
  }
  lines.push('', 'For each section, write down in the PR body what you checked (the case, and the test that pins it).');
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const base = process.argv[2] ?? 'origin/main';
  let diff;
  try {
    const mergeBase = execFileSync('git', ['merge-base', base, 'HEAD'], { encoding: 'utf8' }).trim();
    diff = execFileSync('git', ['diff', '--unified=0', '--no-color', mergeBase], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    console.error(`pr-risk: cannot diff against ${base} (${e instanceof Error ? e.message.split('\n')[0] : String(e)}). Fetch it first: git fetch origin main`);
    process.exit(2);
  }
  console.log(formatReport(scanDiff(parseUnifiedDiff(diff)), base));
}
