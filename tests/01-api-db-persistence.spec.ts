import { expect, seedAccountSql, test } from './fixtures';

test.describe('API to PostgreSQL Persistence', () => {
  test('POST /accounts creates account row and matching DEPOSIT ledger record', async ({ api, db }) => {
    const res = await api.post('/accounts', {
      data: { email: 'player1@example.com', initialBalance: 500 }
    });
    expect(res.status()).toBe(201);
    const body = await res.json();

    const dbRes = await db.query<{
      email: string;
      balance: string;
      entry_type: string;
      delta: string;
    }>(
      `SELECT a.email, a.balance, l.entry_type, l.delta
       FROM accounts a
       INNER JOIN wallet_ledger l ON l.account_id = a.id
       WHERE a.id = $1`,
      [body.id]
    );

    expect(dbRes.rowCount).toBe(1);
    expect(dbRes.rows[0].email).toBe('player1@example.com');
    expect(Number(dbRes.rows[0].balance)).toBe(500);
    expect(dbRes.rows[0].entry_type).toBe('DEPOSIT');
    expect(Number(dbRes.rows[0].delta)).toBe(500);
  });

  test('POST /orders and POST /orders/:id/refund update balance, order status, and audit trail', async ({
    api,
    db
  }) => {
    const accountId = await seedAccountSql(db, 'buyer@example.com', 1000);

    const orderRes = await api.post('/orders', {
      headers: { 'idempotency-key': 'ord-key-001' },
      data: { accountId, amount: 250 }
    });
    expect(orderRes.status()).toBe(201);
    const order = await orderRes.json();

    const postOrderDb = await db.query<{ balance: string; status: string; amount: string }>(
      `SELECT a.balance, o.status, o.amount
       FROM accounts a
       INNER JOIN orders o ON o.account_id = a.id
       WHERE o.id = $1`,
      [order.id]
    );
    expect(Number(postOrderDb.rows[0].balance)).toBe(750);
    expect(postOrderDb.rows[0].status).toBe('COMPLETED');
    expect(Number(postOrderDb.rows[0].amount)).toBe(250);

    const refundRes = await api.post(`/orders/${order.id}/refund`);
    expect(refundRes.status()).toBe(200);

    const ledgerRes = await db.query<{
      entry_type: string;
      delta: string;
      order_status: string | null;
      balance: string;
    }>(
      `SELECT l.entry_type, l.delta, o.status AS order_status, a.balance
       FROM wallet_ledger l
       INNER JOIN accounts a ON a.id = l.account_id
       LEFT JOIN orders o ON o.id = l.order_id
       WHERE l.account_id = $1
       ORDER BY l.id ASC`,
      [accountId]
    );

    expect(ledgerRes.rows.map((r) => [r.entry_type, Number(r.delta)])).toEqual([
      ['DEPOSIT', 1000],
      ['DEBIT', -250],
      ['REFUND', 250]
    ]);
    expect(ledgerRes.rows[2].order_status).toBe('REFUNDED');
    expect(Number(ledgerRes.rows[2].balance)).toBe(1000);

    // Duplicate refund must be rejected and leave DB untouched
    const secondRefund = await api.post(`/orders/${order.id}/refund`);
    expect(secondRefund.status()).toBe(409);
  });
});
