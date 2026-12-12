// splitIdentifiers (src/kb/search.ts) replaced a quadratic regex with a one-pass scan. It must split text exactly
// as the regex did — pinned here against the regex itself — and stay fast on the input that made the regex slow.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { splitIdentifiers, identWords } from '../src/kb/search.js';

// The original implementation, verbatim.
const IDENT = /[A-Za-z0-9_$~][A-Za-z0-9_$.\/\-~]*[A-Za-z0-9_$]|[A-Za-z0-9]/g;
const splitWord = (w: string): string => w
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  .replace(/[_$.\/\-~]+/g, ' ');
const reference = (text: string): string => text.replace(IDENT, (w) =>
  /[a-z0-9][A-Z]|[A-Z]{2,}[a-z]|[_$\/~]|\w[.\-]\w/.test(w) ? splitWord(w) : w);

describe('splitIdentifiers = the old IDENT regex', () => {
  it('fixed cases', () => {
    for (const s of [
      '', 'a', '~', '~~~', '.', '-a-', 'finalizeBatchCoverage', 'kb_write', 'src/kb/write-batch.ts',
      '~/foo/bar.ts', 'a~', '~a', '$x', 'x$', '__init__', 'v1.2.3', 'HTTPServer', 'a.b-c/d~e', '...abc...',
      '-~-~a', 'a b  c', 'foo.', '.foo', 'A--', '~~a~~', 'hooks/kb-elicit.mjs is used', 'é~a',
    ]) expect(splitIdentifiers(s), JSON.stringify(s)).toBe(reference(s));
  });

  it('seeded fuzz over the characters that matter', () => {
    const alphabet = 'aZ9_$~./- \tbYé';
    let seed = 12345;
    const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let n = 0; n < 20_000; n++) {
      let s = '';
      const len = Math.floor(rnd() * 24);
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
      expect(splitIdentifiers(s), JSON.stringify(s)).toBe(reference(s));
      expect(identWords(s), JSON.stringify(s)).toEqual(s.match(IDENT) ?? []);
    }
  });

  it('real notebook text', () => {
    const dir = join(process.cwd(), '.coldstart', 'notebook', 'notes');
    let files: string[] = [];
    try { files = readdirSync(dir).filter((f) => f.endsWith('.md')).slice(0, 200); } catch { /* no notebook */ }
    for (const f of files) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(splitIdentifiers(text), f).toBe(reference(text));
    }
  });

  it('is linear on the input that made the regex quadratic', () => {
    for (const bad of ['~'.repeat(200_000), `a${'.'.repeat(200_000)}`, '~-'.repeat(100_000)]) {
      const t = performance.now();
      splitIdentifiers(bad);
      expect(performance.now() - t).toBeLessThan(500);
    }
  });
});
