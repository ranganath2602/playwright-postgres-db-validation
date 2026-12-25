import { expect, seedAccountSql, test } from './fixtures';

test.describe('Transactions, Rollbacks, Idempotency & Concurrency', () => {
  test('rolls back account debit when mid-transaction failure occurs (zero orphan rows)', async ({
    api,
    db
  }) => {
    const accountId = await seedAccountSql(db, 'rollback@example.com', 400);

    const res = await api.post('/orders', {
      headers: { 'idempotency-key': 'fail-mid-tx' },
      data: { accountId, amount: 150, simulateFailure: true }
    });
    expect(res.status()).toBe(500);

    const acc = await db.query<{ balance: string }>('SELECT balance FROM accounts WHERE id = $1', [accountId]);
    const orders = await db.query('SELECT id FROM orders WHERE account_id = $1', [accountId]);
    const debits = await db.query(
      `SELECT id FROM wallet_ledger WHERE account_id = $1 AND entry_type = 'DEBIT'`,
      [accountId]
    );

    expect(Number(acc.rows[0].balance)).toBe(400);
    expect(orders.rowCount).toBe(0);
    expect(debits.rowCount).toBe(0);
  });

  test('enforces idempotency on repeated POST /orders with same Idempotency-Key', async ({ api, db }) => {
    const accountId = await seedAccountSql(db, 'idem@example.com', 500);

    const first = await api.post('/orders', {
      headers: { 'idempotency-key': 'same-key-123' },
      data: { accountId, amount: 120 }
    });
    const second = await api.post('/orders', {
      headers: { 'idempotency-key': 'same-key-123' },
      data: { accountId, amount: 120 }
    });

    expect(first.status()).toBe(201);
    expect(second.status()).toBe(200);
    expect((await second.json()).id).toBe((await first.json()).id);

    const summary = await db.query<{ order_count: string; balance: string }>(
      `SELECT COUNT(o.id) AS order_count, a.balance
       FROM accounts a
       LEFT JOIN orders o ON o.account_id = a.id
       WHERE a.id = $1
       GROUP BY a.balance`,
      [accountId]
    );

    expect(Number(summary.rows[0].order_count)).toBe(1);
    expect(Number(summary.rows[0].balance)).toBe(380);
  });

  test('prevents double-spending under parallel concurrent POST /orders requests', async ({ api, db }) => {
    // Balance is 100, and 6 parallel requests each try to spend 40 (max 2 can succeed = 80 spent, 20 left).
    const accountId = await seedAccountSql(db, 'race@example.com', 100);

    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        api.post('/orders', {
          headers: { 'idempotency-key': `concurrent-key-${i}` },
          data: { accountId, amount: 40 }
        })
      )
    );

    const statuses = responses.map((r) => r.status());
    expect(statuses.filter((s) => s === 201)).toHaveLength(2);
    expect(statuses.filter((s) => s === 409)).toHaveLength(4);

    const dbCheck = await db.query<{ balance: string; order_count: string; ledger_sum: string }>(
      `SELECT
         a.balance,
         (SELECT COUNT(*) FROM orders WHERE account_id = a.id) AS order_count,
         (SELECT SUM(delta) FROM wallet_ledger WHERE account_id = a.id) AS ledger_sum
       FROM accounts a
       WHERE a.id = $1`,
      [accountId]
    );

    expect(Number(dbCheck.rows[0].balance)).toBe(20);
    expect(Number(dbCheck.rows[0].order_count)).toBe(2);
    expect(Number(dbCheck.rows[0].ledger_sum)).toBe(20);
  });
});
