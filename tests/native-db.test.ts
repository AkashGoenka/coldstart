import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

/**
 * The SQLite binding in the native module (crates/find/src/db.rs, wrapped by loadDb in src/cache/index-db.ts): the one
 * SQLite engine in the process. CI runs this on ubuntu/windows/macos, so it is also the check that the bundled SQLite
 * builds and opens files on each OS.
 */
const Db = await (await import('../src/cache/index-db.js')).loadDb();

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-native-db-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('native Db', () => {
  it('round-trips null, integer, real, text (unicode) and blob values', () => {
    const db = new Db(path.join(dir, 'a.db'));
    db.exec('CREATE TABLE t(a, b, c, d, e)');
    db.exec('BEGIN');
    const n = db.runMany('INSERT INTO t VALUES (?,?,?,?,?)', [
      [null, 42, 1.5, 'héllo ✓ 𝄞', Buffer.from([0, 1, 255])],
      [-7, 2 ** 53 - 1, 1765000000000.25, '', Buffer.alloc(0)],
    ]);
    db.exec('COMMIT');
    expect(n).toBe(2);
    const rows = db.query('SELECT a, b, c, d, e, typeof(b), typeof(c) FROM t ORDER BY rowid');
    expect(rows[0].slice(0, 4)).toEqual([null, 42, 1.5, 'héllo ✓ 𝄞']);
    expect(Buffer.from(rows[0][4] as unknown as Buffer)).toEqual(Buffer.from([0, 1, 255]));
    expect(rows[0].slice(5)).toEqual(['integer', 'real']);
    expect(rows[1].slice(0, 4)).toEqual([-7, 2 ** 53 - 1, 1765000000000.25, '']);
    expect(db.query('SELECT d FROM t WHERE a = ?', [-7])).toEqual([['']]);
    db.close();
  });

  it('a read-only connection sees committed WAL writes from another connection, never an open transaction', () => {
    const p = path.join(dir, 'wal.db');
    const w = new Db(p);
    w.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(x INTEGER)');
    w.runMany('INSERT INTO t VALUES (?)', [[1]]);
    const r = new Db(p, true);
    w.exec('BEGIN');
    w.runMany('INSERT INTO t VALUES (?)', [[2], [3]]);
    expect(r.query('SELECT count(*) FROM t')).toEqual([[1]]);
    w.exec('COMMIT');
    expect(r.query('SELECT count(*) FROM t')).toEqual([[3]]);
    expect(() => r.runMany('INSERT INTO t VALUES (?)', [[4]])).toThrow();
    r.close();
    w.close();
  });

  it('throws on bad SQL and after close', () => {
    const db = new Db(path.join(dir, 'c.db'));
    expect(() => db.exec('NOT SQL')).toThrow();
    db.close();
    db.close();
    expect(() => db.query('SELECT 1')).toThrow(/closed/);
  });
});
