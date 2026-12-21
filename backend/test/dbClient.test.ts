import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync, existsSync } from 'fs';
import os from 'os';
import path from 'path';
import pg from 'pg';

import {
  getPgPool,
  openSqlClient,
  toPgDdl,
  toPgPlaceholders,
  type DbOptions,
  type SqlClient
} from '../src/dbClient.js';
import { dropSchema, freshSchema, hasPg, pgBaseUrl, schemaQuery } from './helpers/pg.js';

function tempSqlitePath(name: string): string {
  return path.join(os.tmpdir(), `ring-intercom-client-${name}-${Date.now()}-${process.pid}.db`);
}

describe('toPgPlaceholders', () => {
  it('numbers placeholders in order', () => {
    expect(toPgPlaceholders('SELECT * FROM t WHERE a = ? AND b IN (?, ?)')).toBe(
      'SELECT * FROM t WHERE a = $1 AND b IN ($2, $3)'
    );
  });

  it('leaves SQL without placeholders unchanged', () => {
    expect(toPgPlaceholders('SELECT 1')).toBe('SELECT 1');
  });

  it("ignores ? inside string literals, including escaped '' quotes", () => {
    expect(toPgPlaceholders("SELECT '?', 'it''s ?', ? FROM t")).toBe("SELECT '?', 'it''s ?', $1 FROM t");
  });

  it('ignores ? inside quoted identifiers and keeps quoted aliases', () => {
    expect(toPgPlaceholders('SELECT a AS "what?", b AS "userId" FROM t WHERE c = ?')).toBe(
      'SELECT a AS "what?", b AS "userId" FROM t WHERE c = $1'
    );
  });

  it('handles placeholders across lines and many parameters', () => {
    const sql = Array.from({ length: 12 }, () => '?').join(',\n');
    expect(toPgPlaceholders(sql)).toBe(Array.from({ length: 12 }, (_, i) => `$${i + 1}`).join(',\n'));
  });
});

describe('toPgDdl', () => {
  it('turns every AUTOINCREMENT primary key into SERIAL, ignoring case and spacing', () => {
    const ddl = `
      CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT);
      CREATE TABLE b (id integer   primary key
        autoincrement);`;
    const out = toPgDdl(ddl);
    expect(out).not.toMatch(/autoincrement/i);
    expect(out.match(/SERIAL PRIMARY KEY/g)).toHaveLength(2);
  });

  it('leaves other DDL alone', () => {
    const ddl = 'CREATE TABLE s (key TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)';
    expect(toPgDdl(ddl)).toBe(ddl);
  });
});

/** Behaviour the SqlClient interface promises, checked on each backend. */
function clientSuite(name: string, setup: () => Promise<DbOptions>, teardown: () => Promise<void>) {
  describe(`SqlClient on ${name}`, () => {
    let options: DbOptions;
    let client: SqlClient;

    beforeAll(async () => {
      options = await setup();
      client = await openSqlClient(options);
      await client.exec(`
        CREATE TABLE IF NOT EXISTS items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          qty INTEGER NOT NULL DEFAULT 0,
          note TEXT
        );
        CREATE TABLE IF NOT EXISTS parents (id INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS children (
          id INTEGER PRIMARY KEY,
          parent_id INTEGER NOT NULL,
          FOREIGN KEY(parent_id) REFERENCES parents(id) ON DELETE CASCADE
        );
      `);
    });

    afterAll(async () => {
      await client.close();
      await teardown();
    });

    it('reports its dialect', () => {
      expect(client.dialect).toBe(options.client);
    });

    it('runs, gets and lists with parameters', async () => {
      await client.run('INSERT INTO items (name, qty, note) VALUES (?, ?, ?)', 'a', 1, null);
      await client.run('INSERT INTO items (name, qty) VALUES (?, ?)', 'b', 2);
      const a = await client.get<{ id: number; name: string; qty: number; note: string | null }>(
        'SELECT * FROM items WHERE name = ?',
        'a'
      );
      expect(a).toMatchObject({ name: 'a', qty: 1, note: null });
      expect(a?.id).toBeTypeOf('number');
      expect(await client.get('SELECT * FROM items WHERE name = ?', 'missing')).toBeUndefined();
      const rows = await client.all<{ name: string }>('SELECT name FROM items ORDER BY name');
      expect(rows.map((r) => r.name)).toEqual(['a', 'b']);
      expect(await client.all('SELECT * FROM items WHERE qty > ?', 100)).toEqual([]);
    });

    it('auto-increments ids', async () => {
      await client.run('INSERT INTO items (name) VALUES (?)', 'auto-1');
      await client.run('INSERT INTO items (name) VALUES (?)', 'auto-2');
      const rows = await client.all<{ id: number }>(
        "SELECT id FROM items WHERE name LIKE 'auto-%' ORDER BY id"
      );
      expect(rows[1].id).toBe(rows[0].id + 1);
    });

    it('returns COUNT and SUM as JS numbers', async () => {
      const row = await client.get<{ n: number; total: number }>(
        'SELECT COUNT(1) AS n, SUM(qty) AS total FROM items'
      );
      expect(row?.n).toBeTypeOf('number');
      expect(row?.total).toBeTypeOf('number');
      expect(row?.n).toBeGreaterThanOrEqual(2);
    });

    it('keeps quoted camelCase aliases', async () => {
      const row = await client.get<Record<string, unknown>>(
        'SELECT name AS "itemName", qty AS "itemQty" FROM items WHERE name = ?',
        'a'
      );
      expect(row).toEqual({ itemName: 'a', itemQty: 1 });
    });

    it('passes strings containing ?, quotes and $n through untouched', async () => {
      const value = `?, '?', "?", $1, it's`;
      await client.run('INSERT INTO items (name, note) VALUES (?, ?)', 'tricky', value);
      expect((await client.get<{ note: string }>('SELECT note FROM items WHERE name = ?', 'tricky'))?.note).toBe(
        value
      );
      // A literal '?' in the SQL itself is not treated as a placeholder.
      const row = await client.get<{ q: string; name: string }>(
        "SELECT '?' AS q, name FROM items WHERE name = ?",
        'tricky'
      );
      expect(row).toEqual({ q: '?', name: 'tricky' });
    });

    it('supports ON CONFLICT upserts', async () => {
      const upsert = `INSERT INTO items (name, qty) VALUES (?, ?)
        ON CONFLICT(name) DO UPDATE SET qty = excluded.qty`;
      await client.run(upsert, 'up', 1);
      await client.run(upsert, 'up', 7);
      expect((await client.get<{ qty: number }>('SELECT qty FROM items WHERE name = ?', 'up'))?.qty).toBe(7);
    });

    it('rejects constraint violations', async () => {
      await expect(client.run('INSERT INTO items (name) VALUES (?)', 'a')).rejects.toThrow();
      await expect(client.run('INSERT INTO items (qty) VALUES (?)', 1)).rejects.toThrow();
      await expect(client.run('INSERT INTO children (id, parent_id) VALUES (?, ?)', 1, 999)).rejects.toThrow();
    });

    it('enforces ON DELETE CASCADE', async () => {
      await client.run('INSERT INTO parents (id) VALUES (?)', 10);
      await client.run('INSERT INTO children (id, parent_id) VALUES (?, ?)', 20, 10);
      await client.run('DELETE FROM parents WHERE id = ?', 10);
      expect(await client.get('SELECT * FROM children WHERE id = ?', 20)).toBeUndefined();
    });

    it('rejects invalid SQL', async () => {
      await expect(client.get('SELEC nonsense')).rejects.toThrow();
      await expect(client.exec('CREATE TABL broken (x)')).rejects.toThrow();
    });

    it('runs several statements in one exec', async () => {
      await client.exec(`
        INSERT INTO items (name, qty) VALUES ('multi-1', 1);
        INSERT INTO items (name, qty) VALUES ('multi-2', 2);
      `);
      const row = await client.get<{ n: number }>("SELECT COUNT(1) AS n FROM items WHERE name LIKE 'multi-%'");
      expect(row?.n).toBe(2);
    });

    describe('transactions', () => {
      it('commits and returns the callback result', async () => {
        const result = await client.transaction(async (tx) => {
          await tx.run('INSERT INTO items (name) VALUES (?)', 'tx-commit');
          // The transaction sees its own writes.
          expect(await tx.get('SELECT * FROM items WHERE name = ?', 'tx-commit')).toBeDefined();
          return 42;
        });
        expect(result).toBe(42);
        expect(await client.get('SELECT * FROM items WHERE name = ?', 'tx-commit')).toBeDefined();
      });

      it('rolls back every statement when the callback throws', async () => {
        await expect(
          client.transaction(async (tx) => {
            await tx.run('INSERT INTO items (name) VALUES (?)', 'tx-rollback-1');
            await tx.run('UPDATE items SET qty = 999 WHERE name = ?', 'a');
            throw new Error('boom');
          })
        ).rejects.toThrow('boom');
        expect(await client.get('SELECT * FROM items WHERE name = ?', 'tx-rollback-1')).toBeUndefined();
        expect((await client.get<{ qty: number }>('SELECT qty FROM items WHERE name = ?', 'a'))?.qty).toBe(1);
      });

      it('rolls back when a statement fails', async () => {
        await expect(
          client.transaction(async (tx) => {
            await tx.run('INSERT INTO items (name) VALUES (?)', 'tx-fail');
            await tx.run('INSERT INTO items (name) VALUES (?)', 'a'); // duplicate
          })
        ).rejects.toThrow();
        expect(await client.get('SELECT * FROM items WHERE name = ?', 'tx-fail')).toBeUndefined();
      });

      it('leaves the client usable after a rollback', async () => {
        await client.transaction(async (tx) => {
          await tx.run('INSERT INTO items (name) VALUES (?)', 'after-rollback');
        });
        expect(await client.get('SELECT * FROM items WHERE name = ?', 'after-rollback')).toBeDefined();
      });

      it('supports exec and introspection inside a transaction', async () => {
        await client.transaction(async (tx) => {
          await tx.exec('CREATE TABLE IF NOT EXISTS tx_table (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
          expect(await tx.tableExists('tx_table')).toBe(true);
          expect(await tx.columnNames('tx_table')).toEqual(expect.arrayContaining(['id', 'v']));
        });
        expect(await client.tableExists('tx_table')).toBe(true);
      });
    });

    describe('introspection', () => {
      it('detects tables', async () => {
        expect(await client.tableExists('items')).toBe(true);
        expect(await client.tableExists('nope')).toBe(false);
      });

      it('lists columns, empty for missing tables', async () => {
        expect((await client.columnNames('items')).sort()).toEqual(['id', 'name', 'note', 'qty']);
        expect(await client.columnNames('nope')).toEqual([]);
      });

      it('sees columns added later', async () => {
        await client.exec('ALTER TABLE items ADD COLUMN extra TEXT');
        expect(await client.columnNames('items')).toContain('extra');
      });
    });
  });
}

const sqlitePath = tempSqlitePath('suite');
clientSuite(
  'SQLite',
  async () => ({ client: 'sqlite', filename: sqlitePath }),
  async () => rmSync(sqlitePath, { force: true })
);

describe('openSqlClient on SQLite', () => {
  it('creates a new file in read-write mode and enables foreign keys', async () => {
    const file = tempSqlitePath('rw');
    const client = await openSqlClient({ client: 'sqlite', filename: file });
    expect(existsSync(file)).toBe(true);
    expect((await client.get<{ foreign_keys: number }>('PRAGMA foreign_keys'))?.foreign_keys).toBe(1);
    expect(getPgPool(client)).toBeNull();
    await client.close();
    rmSync(file, { force: true });
  });

  it('refuses a missing file in read-only mode without creating it', async () => {
    const file = tempSqlitePath('ro-missing');
    await expect(openSqlClient({ client: 'sqlite', filename: file, readonly: true })).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
  });

  it('refuses writes in read-only mode', async () => {
    const file = tempSqlitePath('ro');
    const rw = await openSqlClient({ client: 'sqlite', filename: file });
    await rw.exec('CREATE TABLE t (x INTEGER)');
    await rw.close();
    const ro = await openSqlClient({ client: 'sqlite', filename: file, readonly: true });
    expect(await ro.tableExists('t')).toBe(true);
    await expect(ro.run('INSERT INTO t (x) VALUES (?)', 1)).rejects.toThrow();
    await ro.close();
    rmSync(file, { force: true });
  });
});

if (hasPg) {
  let url = '';
  clientSuite(
    'Postgres',
    async () => {
      url = await freshSchema('client');
      return { client: 'postgres', connectionString: url };
    },
    async () => dropSchema(url)
  );

  describe('Postgres-specific behaviour', () => {
    let schemaUrl = '';
    let client: SqlClient;

    beforeAll(async () => {
      schemaUrl = await freshSchema('pgonly');
      client = await openSqlClient({ client: 'postgres', connectionString: schemaUrl });
      await client.exec('CREATE TABLE iso (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
    });

    afterAll(async () => {
      await client.close();
      await dropSchema(schemaUrl);
    });

    it('creates SERIAL columns for AUTOINCREMENT ids', async () => {
      const result = await schemaQuery(
        schemaUrl,
        `SELECT column_default FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'iso' AND column_name = 'id'`
      );
      expect(result.rows[0].column_default).toMatch(/^nextval\(/);
    });

    it('parses BIGINT values as numbers', async () => {
      const row = await client.get<{ big: number }>('SELECT CAST(? AS BIGINT) AS big', 9_007_199_254);
      expect(row?.big).toBe(9_007_199_254);
    });

    it('hides uncommitted transaction writes from other connections', async () => {
      let seenOutside: unknown = 'not checked';
      await client.transaction(async (tx) => {
        await tx.run('INSERT INTO iso (v) VALUES (?)', 'pending');
        // A plain query on the client goes to another pooled connection.
        seenOutside = await client.get('SELECT * FROM iso WHERE v = ?', 'pending');
      });
      expect(seenOutside).toBeUndefined();
      expect(await client.get('SELECT * FROM iso WHERE v = ?', 'pending')).toBeDefined();
    });

    it('runs concurrent transactions on separate connections', async () => {
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          client.transaction(async (tx) => {
            await tx.run('INSERT INTO iso (v) VALUES (?)', `concurrent-${i}`);
          })
        )
      );
      const row = await client.get<{ n: number }>("SELECT COUNT(1) AS n FROM iso WHERE v LIKE 'concurrent-%'");
      expect(row?.n).toBe(5);
    });

    it('releases connections after failed transactions', async () => {
      // More failures than the default pool size (10) would exhaust it if leaked.
      for (let i = 0; i < 15; i += 1) {
        await expect(
          client.transaction(async () => {
            throw new Error('fail');
          })
        ).rejects.toThrow('fail');
      }
      expect(await client.get('SELECT 1 AS ok')).toEqual({ ok: 1 });
    });

    it('exposes its pool for the session store', () => {
      expect(getPgPool(client)).toBeInstanceOf(pg.Pool);
    });

    it('scopes table checks to the current schema', async () => {
      // "iso" exists in this test's schema only.
      const other = await freshSchema('pgonly_other');
      const otherClient = await openSqlClient({ client: 'postgres', connectionString: other });
      expect(await otherClient.tableExists('iso')).toBe(false);
      expect(await otherClient.columnNames('iso')).toEqual([]);
      await otherClient.close();
      await dropSchema(other);
    });

    it('falls back to the PG* environment variables without a connection string', async () => {
      const parsed = new URL(pgBaseUrl!);
      const saved = { ...process.env };
      process.env.PGHOST = parsed.hostname;
      process.env.PGPORT = parsed.port || '5432';
      process.env.PGUSER = decodeURIComponent(parsed.username);
      process.env.PGPASSWORD = decodeURIComponent(parsed.password);
      process.env.PGDATABASE = parsed.pathname.slice(1);
      try {
        const envClient = await openSqlClient({ client: 'postgres' });
        expect(await envClient.get('SELECT current_database() AS db')).toEqual({ db: parsed.pathname.slice(1) });
        await envClient.close();
      } finally {
        for (const key of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE']) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    });

    it('fails at open time when the server is unreachable', async () => {
      await expect(
        openSqlClient({ client: 'postgres', connectionString: 'postgres://nobody@127.0.0.1:1/none' })
      ).rejects.toThrow();
    });

    it('fails at open time when the database does not exist', async () => {
      const bad = new URL(pgBaseUrl!);
      bad.pathname = '/database_that_does_not_exist_47';
      await expect(openSqlClient({ client: 'postgres', connectionString: bad.toString() })).rejects.toThrow(
        /does not exist/
      );
    });
  });
} else {
  describe.skip('SqlClient on Postgres (set TEST_DATABASE_URL to run)', () => {
    it('skipped', () => {});
  });
}
