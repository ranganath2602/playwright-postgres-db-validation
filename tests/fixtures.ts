import http from 'node:http';
import { test as base, APIRequestContext, request as playwrightRequest } from '@playwright/test';
import { createApp } from '../src/app';
import { createDbAdapter, DbAdapter } from '../src/db';

interface WorkerFixtures {
  db: DbAdapter;
  apiUrl: string;
}

interface TestFixtures {
  api: APIRequestContext;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  db: [
    async ({}, use) => {
      const db = await createDbAdapter();
      await db.initSchema();
      await use(db);
      await db.close();
    },
    { scope: 'worker' }
  ],

  apiUrl: [
    async ({ db }, use) => {
      const app = createApp(db);
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind local test server port');
      }
      const url = `http://127.0.0.1:${address.port}`;
      await use(url);
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
    { scope: 'worker' }
  ],

  api: async ({ db, apiUrl }, use) => {
    await db.resetData();
    const apiContext = await playwrightRequest.newContext({ baseURL: apiUrl });
    await use(apiContext);
    await apiContext.dispose();
  }
});

export { expect } from '@playwright/test';

/** Seed an account + deposit entry directly via SQL for deterministic test setup. */
export async function seedAccountSql(db: DbAdapter, email: string, balance: number): Promise<number> {
  return db.withTransaction(async (tx) => {
    const res = await tx.query<{ id: string | number }>(
      'INSERT INTO accounts (email, balance) VALUES ($1, $2) RETURNING id',
      [email, balance]
    );
    const accountId = Number(res.rows[0].id);
    if (balance > 0) {
      await tx.query(
        `INSERT INTO wallet_ledger (account_id, order_id, entry_type, delta)
         VALUES ($1, NULL, 'DEPOSIT', $2)`,
        [accountId, balance]
      );
    }
    return accountId;
  });
}
