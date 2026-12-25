import fs from 'node:fs';
import path from 'node:path';
import { Pool, PoolClient } from 'pg';
import { PGlite } from '@electric-sql/pglite';

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface DbClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface DbAdapter extends DbClient {
  initSchema(): Promise<void>;
  resetData(): Promise<void>;
  withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA_PATH = path.resolve(__dirname, '..', 'sql', 'schema.sql');

/**
 * Create a PostgreSQL adapter using `pg` when DATABASE_URL is set,
 * or embedded PGlite (PostgreSQL WASM) for zero-setup local runs.
 */
export async function createDbAdapter(): Promise<DbAdapter> {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    return createPgPoolAdapter(databaseUrl);
  }
  return createPgliteAdapter();
}

function createPgPoolAdapter(connectionString: string): DbAdapter {
  const pool = new Pool({ connectionString });

  return {
    async query<T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
      const res = await pool.query(sql, params);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
    },
    async initSchema(): Promise<void> {
      const ddl = fs.readFileSync(SCHEMA_PATH, 'utf-8');
      await pool.query(ddl);
    },
    async resetData(): Promise<void> {
      await pool.query('TRUNCATE TABLE wallet_ledger, orders, accounts RESTART IDENTITY CASCADE');
    },
    async withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
      const client: PoolClient = await pool.connect();
      try {
        await client.query('BEGIN');
        const txClient: DbClient = {
          async query<R>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
            const res = await client.query(sql, params);
            return { rows: res.rows as R[], rowCount: res.rowCount ?? res.rows.length };
          }
        };
        const result = await fn(txClient);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async close(): Promise<void> {
      await pool.end();
    }
  };
}

async function createPgliteAdapter(): Promise<DbAdapter> {
  const db = new PGlite();
  // Serialize transactions on PGlite's single connection so concurrent Promise.all tests behave deterministically.
  let txQueue: Promise<unknown> = Promise.resolve();

  return {
    async query<T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
      const res = await db.query(sql, params);
      return { rows: res.rows as T[], rowCount: res.rows.length || (res.affectedRows ?? 0) };
    },
    async initSchema(): Promise<void> {
      const ddl = fs.readFileSync(SCHEMA_PATH, 'utf-8');
      await db.exec(ddl);
    },
    async resetData(): Promise<void> {
      await db.exec('TRUNCATE TABLE wallet_ledger, orders, accounts RESTART IDENTITY CASCADE');
    },
    withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
      const run = txQueue.then(() =>
        db.transaction(async (pgTx) => {
          const txClient: DbClient = {
            async query<R>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
              const res = await pgTx.query(sql, params);
              return { rows: res.rows as R[], rowCount: res.rows.length || (res.affectedRows ?? 0) };
            }
          };
          return fn(txClient);
        })
      );
      txQueue = run.catch(() => undefined);
      return run;
    },
    async close(): Promise<void> {
      await db.close();
    }
  };
}
