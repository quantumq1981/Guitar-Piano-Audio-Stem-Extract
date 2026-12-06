import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Project skills load by their frontmatter. In YAML a plain scalar ends at " #", so an
 * unquoted description holding "#diagnostics" or "PRs #16" was silently cut there (found
 * in ios-device-check and pre-pr-review after PR #42). Every description must be a
 * double-quoted string, and must say what it says without being cut.
 */
const root = join(import.meta.dirname, '../../.claude/skills');
const skills = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

function frontmatter(name: string): Map<string, string> {
  const text = readFileSync(join(root, name, 'SKILL.md'), 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m?.[1]) throw new Error(`${name}: no frontmatter`);
  const out = new Map<string, string>();
  for (const line of m[1].split('\n')) {
    const kv = /^(\w[\w-]*):\s*(.*)$/.exec(line);
    if (kv?.[1] && kv[2] !== undefined) out.set(kv[1], kv[2]);
  }
  return out;
}

describe('project skills', () => {
  it('exist', () => expect(skills.length).toBeGreaterThan(0));

  for (const name of skills) {
    it(`${name}: name matches its folder and the description is a complete double-quoted string`, () => {
      const fm = frontmatter(name);
      expect(fm.get('name')).toBe(name);
      const raw = fm.get('description') ?? '';
      expect(raw).toMatch(/^"(?:[^"\\]|\\.)*"$/);
      const value = JSON.parse(raw) as string; // YAML double-quoted escapes used here are a subset of JSON's
      expect(value.length).toBeGreaterThan(80);
      expect(value.length).toBeLessThanOrEqual(1024);
      expect(value).toMatch(/[.)"]$/); // ends a sentence: not cut mid-way
    });
  }
});
