// resetParsers() must let the old web-tree-sitter runtime be collected. Deleting its require.cache entry was not
// enough: Node also keeps a required module in its parent's `children`, which pinned every old runtime and its wasm
// memory (~32–40 MB each) for the life of the process — every parse timeout, and every idle unload in the keeper,
// leaked one. GC can't be forced here, so this checks the cause: nothing in Node's module graph still holds it.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { ensureParsersReady, resetParsers, parsersReady } from '../src/indexer/extractors/parser-factory.js';
import { parseFile } from '../src/indexer/parser.js';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

describe('resetParsers', () => {
  it('drops the old runtime from require.cache AND every parent\'s children, then parsing still works', async () => {
    await ensureParsersReady();
    const id = require.resolve('web-tree-sitter');
    const old = require.cache[id];
    expect(old).toBeDefined();

    resetParsers();
    expect(parsersReady()).toBe(false);
    expect(require.cache[id]).toBeUndefined();
    for (const m of [old!.parent, ...Object.values(require.cache)]) {
      expect(m?.children ?? []).not.toContain(old);
    }

    // The next parse reloads a fresh runtime transparently.
    const self = fileURLToPath(import.meta.url);
    const parsed = await parseFile(self, 'typescript', 'tests/parser-reset-leak.test.ts');
    expect(parsed?.imports).toContain('vitest');
    expect(parsersReady()).toBe(true);
  });
});
