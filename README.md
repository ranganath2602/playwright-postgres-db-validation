# API & PostgreSQL Database Validation QA Suite

Automated **Playwright + TypeScript + PostgreSQL** quality engineering project demonstrating end-to-end API-to-database validation, transaction rollback verification, concurrency/double-spend protection, schema constraint testing, and SQL ledger reconciliation.

## What Is Validated

1. **API ↔ DB Persistence (`tests/01-api-db-persistence.spec.ts`)**
   - Verifies HTTP `POST /accounts`, `POST /orders`, and `POST /orders/:id/refund` persist exact rows, foreign keys, statuses, and audit ledger records in PostgreSQL (`INNER JOIN` / `LEFT JOIN`).
2. **Transactions, Rollbacks & Concurrency (`tests/02-transactions-concurrency.spec.ts`)**
   - **Mid-transaction rollback:** Forces a failure after debiting and asserts balance stays unchanged with zero orphan `orders` or `wallet_ledger` rows.
   - **Idempotency:** Sends duplicate `POST /orders` with the same `Idempotency-Key` and confirms a single order and single debit.
   - **Race-condition safety:** Fires parallel `Promise.all` requests exceeding wallet balance and confirms row-level locking (`FOR UPDATE`) + `CHECK (balance >= 0)` block double-spending.
3. **Constraints, Reconciliation & Query Plans (`tests/03-sql-constraints-reconciliation.spec.ts`)**
   - **Negative constraint tests:** Verifies PostgreSQL enforces `CHECK`, `UNIQUE`, and `FOREIGN KEY` constraints directly.
   - **SQL reconciliation:** Uses `CTE`s (`WITH`), `SUM()`, `GROUP BY`, `LEFT JOIN ... WHERE IS NULL`, and window functions (`SUM(...) OVER (...)`) to detect balance drift or missing audit entries.
   - **Query plan check:** Runs `EXPLAIN` against indexed queries.

## Architecture

- **SUT (`src/app.ts`, `src/db.ts`, `sql/schema.sql`):** Minimal Express REST API backed by PostgreSQL (`accounts`, `orders`, `wallet_ledger`).
- **Dual Execution Mode:**
  - **Local (Zero Docker/Postgres required):** Automatically uses `@electric-sql/pglite` (real PostgreSQL compiled to WebAssembly) so `npm test` runs anywhere out of the box.
  - **Docker / CI (`DATABASE_URL`):** Automatically switches to `pg` (`Pool`) against PostgreSQL 16.

## Running Locally

```bash
npm install
npm run typecheck
npm test
```

## Running Against PostgreSQL 16 (Docker)

```bash
docker compose up -d
DATABASE_URL=postgres://qa_user:qa_password@localhost:5432/wallet_qa npm test
```
