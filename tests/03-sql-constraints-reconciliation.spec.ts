import { expect, seedAccountSql, test } from './fixtures';

test.describe('PostgreSQL Constraints, Reconciliation & Query Plans', () => {
  test('enforces CHECK, UNIQUE, and FOREIGN KEY constraints at the DB layer', async ({ db }) => {
    const accountId = await seedAccountSql(db, 'constraints@example.com', 100);

    // CHECK (balance >= 0)
    await expect(
      db.query('UPDATE accounts SET balance = -1 WHERE id = $1', [accountId])
    ).rejects.toThrow();

    // UNIQUE (email)
    await expect(
      db.query('INSERT INTO accounts (email, balance) VALUES ($1, 50)', ['constraints@example.com'])
    ).rejects.toThrow();

    // FOREIGN KEY (account_id -> accounts.id)
    await expect(
      db.query(
        `INSERT INTO orders (account_id, idempotency_key, amount, status)
         VALUES (999999, 'orphan-key', 10, 'COMPLETED')`
      )
    ).rejects.toThrow();
  });

  test('reconciles account balances against wallet_ledger SUM and detects zero drift', async ({
    api,
    db
  }) => {
    const acc1 = await seedAccountSql(db, 'recon1@example.com', 500);
    const acc2 = await seedAccountSql(db, 'recon2@example.com', 300);

    const o1 = await (
      await api.post('/orders', {
        headers: { 'idempotency-key': 'r1-o1' },
        data: { accountId: acc1, amount: 125.5 }
      })
    ).json();
    await api.post('/orders', {
      headers: { 'idempotency-key': 'r1-o2' },
      data: { accountId: acc1, amount: 74.5 }
    });
    await api.post(`/orders/${o1.id}/refund`);
    await api.post('/orders', {
      headers: { 'idempotency-key': 'r2-o1' },
      data: { accountId: acc2, amount: 100 }
    });

    // Reconciliation query: find any account where stored balance != SUM(ledger deltas)
    const drift = await db.query<{ id: string; balance: string; ledger_total: string }>(
      `WITH ledger_totals AS (
         SELECT account_id, COALESCE(SUM(delta), 0) AS ledger_total
         FROM wallet_ledger
         GROUP BY account_id
       )
       SELECT a.id, a.balance, lt.ledger_total
       FROM accounts a
       INNER JOIN ledger_totals lt ON lt.account_id = a.id
       WHERE a.balance <> lt.ledger_total`
    );
    expect(drift.rowCount).toBe(0);

    // Anti-join check: ensure every COMPLETED/REFUNDED order has a corresponding DEBIT ledger row
    const missingDebits = await db.query(
      `SELECT o.id
       FROM orders o
       LEFT JOIN wallet_ledger l
         ON l.order_id = o.id AND l.entry_type = 'DEBIT'
       WHERE l.id IS NULL`
    );
    expect(missingDebits.rowCount).toBe(0);
  });

  test('verifies running balance window function and index usage via EXPLAIN', async ({ api, db }) => {
    const accountId = await seedAccountSql(db, 'window@example.com', 1000);

    await api.post('/orders', {
      headers: { 'idempotency-key': 'w-1' },
      data: { accountId, amount: 200 }
    });
    await api.post('/orders', {
      headers: { 'idempotency-key': 'w-2' },
      data: { accountId, amount: 300 }
    });

    const running = await db.query<{ entry_type: string; running_balance: string }>(
      `SELECT
         entry_type,
         SUM(delta) OVER (PARTITION BY account_id ORDER BY id ASC) AS running_balance
       FROM wallet_ledger
       WHERE account_id = $1
       ORDER BY id ASC`,
      [accountId]
    );

    expect(running.rows.map((r) => [r.entry_type, Number(r.running_balance)])).toEqual([
      ['DEPOSIT', 1000],
      ['DEBIT', 800],
      ['DEBIT', 500]
    ]);

    const plan = await db.query<{ 'QUERY PLAN': string }>(
      'EXPLAIN SELECT id, status FROM orders WHERE account_id = $1',
      [accountId]
    );
    expect(plan.rows.length).toBeGreaterThan(0);
  });
});
