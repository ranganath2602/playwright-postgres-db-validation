import express, { Express } from 'express';
import { DbAdapter } from './db';

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

interface AccountRow {
  id: string | number;
  email: string;
  balance: string;
}

interface OrderRow {
  id: string | number;
  account_id: string | number;
  idempotency_key: string;
  amount: string;
  status: string;
}

/**
 * Minimal Wallet & Orders REST API backed by PostgreSQL.
 * Designed as the System Under Test (SUT) for API + SQL database validation.
 */
export function createApp(db: DbAdapter): Express {
  const app = express();
  app.use(express.json());

  app.post('/accounts', async (req, res) => {
    try {
      const { email, initialBalance = 0 } = req.body as { email?: string; initialBalance?: number };
      if (!email || typeof initialBalance !== 'number' || initialBalance < 0) {
        return res.status(400).json({ error: 'Valid email and non-negative initialBalance required' });
      }

      const account = await db.withTransaction(async (tx) => {
        const created = await tx.query<AccountRow>(
          'INSERT INTO accounts (email, balance) VALUES ($1, $2) RETURNING id, email, balance',
          [email, initialBalance]
        );
        const row = created.rows[0];
        if (initialBalance > 0) {
          await tx.query(
            `INSERT INTO wallet_ledger (account_id, order_id, entry_type, delta)
             VALUES ($1, NULL, 'DEPOSIT', $2)`,
            [row.id, initialBalance]
          );
        }
        return row;
      });

      return res.status(201).json({
        id: Number(account.id),
        email: account.email,
        balance: Number(account.balance)
      });
    } catch (err: unknown) {
      const pgCode = (err as { code?: string }).code;
      if (pgCode === '23505') {
        return res.status(409).json({ error: 'Account email already exists' });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/accounts/:id', async (req, res) => {
    const result = await db.query<AccountRow>(
      'SELECT id, email, balance FROM accounts WHERE id = $1',
      [Number(req.params.id)]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Account not found' });
    }
    const row = result.rows[0];
    return res.json({
      id: Number(row.id),
      email: row.email,
      balance: Number(row.balance)
    });
  });

  app.post('/orders', async (req, res) => {
    try {
      const idempotencyKey = req.header('idempotency-key');
      const { accountId, amount, simulateFailure = false } = req.body as {
        accountId?: number;
        amount?: number;
        simulateFailure?: boolean;
      };

      if (!idempotencyKey || !accountId || typeof amount !== 'number' || amount <= 0) {
        return res.status(400).json({ error: 'idempotency-key, accountId, and positive amount required' });
      }

      const orderResult = await db.withTransaction(async (tx) => {
        const existing = await tx.query<OrderRow>(
          'SELECT id, account_id, idempotency_key, amount, status FROM orders WHERE idempotency_key = $1',
          [idempotencyKey]
        );
        if (existing.rows.length > 0) {
          return { duplicate: true, order: existing.rows[0] };
        }

        // Row-level lock prevents concurrent double-spending on the same wallet.
        const accRes = await tx.query<AccountRow>(
          'SELECT id, balance FROM accounts WHERE id = $1 FOR UPDATE',
          [accountId]
        );
        if (accRes.rows.length === 0) {
          throw new HttpError(404, 'Account not found');
        }

        const currentBalance = Number(accRes.rows[0].balance);
        if (currentBalance < amount) {
          throw new HttpError(409, 'Insufficient balance');
        }

        await tx.query('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [amount, accountId]);

        if (simulateFailure) {
          throw new HttpError(500, 'Simulated downstream failure after debit');
        }

        const inserted = await tx.query<OrderRow>(
          `INSERT INTO orders (account_id, idempotency_key, amount, status)
           VALUES ($1, $2, $3, 'COMPLETED')
           RETURNING id, account_id, idempotency_key, amount, status`,
          [accountId, idempotencyKey, amount]
        );
        const order = inserted.rows[0];

        await tx.query(
          `INSERT INTO wallet_ledger (account_id, order_id, entry_type, delta)
           VALUES ($1, $2, 'DEBIT', $3)`,
          [accountId, order.id, -amount]
        );

        return { duplicate: false, order };
      });

      const statusCode = orderResult.duplicate ? 200 : 201;
      return res.status(statusCode).json({
        id: Number(orderResult.order.id),
        accountId: Number(orderResult.order.account_id),
        idempotencyKey: orderResult.order.idempotency_key,
        amount: Number(orderResult.order.amount),
        status: orderResult.order.status
      });
    } catch (err: unknown) {
      if (err instanceof HttpError) {
        return res.status(err.status).json({ error: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/orders/:id/refund', async (req, res) => {
    try {
      const orderId = Number(req.params.id);
      const refunded = await db.withTransaction(async (tx) => {
        const orderRes = await tx.query<OrderRow>(
          'SELECT id, account_id, idempotency_key, amount, status FROM orders WHERE id = $1 FOR UPDATE',
          [orderId]
        );
        if (orderRes.rows.length === 0) {
          throw new HttpError(404, 'Order not found');
        }
        const order = orderRes.rows[0];
        if (order.status === 'REFUNDED') {
          throw new HttpError(409, 'Order already refunded');
        }

        const amount = Number(order.amount);
        await tx.query(
          `UPDATE orders SET status = 'REFUNDED', updated_at = NOW() WHERE id = $1`,
          [orderId]
        );
        await tx.query('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [
          amount,
          order.account_id
        ]);
        await tx.query(
          `INSERT INTO wallet_ledger (account_id, order_id, entry_type, delta)
           VALUES ($1, $2, 'REFUND', $3)`,
          [order.account_id, orderId, amount]
        );

        return { ...order, status: 'REFUNDED' };
      });

      return res.json({
        id: Number(refunded.id),
        accountId: Number(refunded.account_id),
        amount: Number(refunded.amount),
        status: refunded.status
      });
    } catch (err: unknown) {
      if (err instanceof HttpError) {
        return res.status(err.status).json({ error: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  return app;
}
