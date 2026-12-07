# pg-stripe-credit-guard

**Monotonic Stripe webhook watermarks, permanent subscription tombstones, and row-locked PostgreSQL credit RPCs prevent zombie subscription resurrections, negative balances, and double-charged credits under concurrent retries.**
`pg-stripe-credit-guard` ships a PostgreSQL 15 through 17 SQL migration kit alongside a strict TypeScript state engine, constant-time HMAC-SHA256 webhook verifier, faithful in-memory PostgreSQL row-lock simulator, and static SQL invariant checker on Node 20+ with zero runtime dependencies.

[![CI](https://github.com/MarkLernReBar/pg-stripe-credit-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/MarkLernReBar/pg-stripe-credit-guard/actions/workflows/ci.yml)
![Node 20+](https://img.shields.io/badge/node-20%2B-blue)
![Tests: 57 passed](https://img.shields.io/badge/tests-57%20passed-brightgreen)
![Deps: zero runtime deps](https://img.shields.io/badge/deps-zero%20runtime%20deps-informational)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

## Why standard approaches break

Stripe delivers webhooks at least once and out of order, parallel workers race on read-then-write credit balances, and mutable balance columns drift away from audit logs across retries and partial refunds.

| Failure mode | What naive setups do | What pg-stripe-credit-guard guarantees mechanically |
| --- | --- | --- |
| Zombie subscription resurrection | Apply incoming `customer.subscription.updated` or `invoice.paid` events blindly, so a delayed update arriving after `customer.subscription.deleted` reactivates a canceled paid plan. | `apply_stripe_subscription_event` writes every canceled subscription ID to `billing_subscription_tombstones` and `canceled_subscription_ids`, then blocks any later activation for that ID with `tombstoned_subscription` even when its `created` timestamp is newer. |
| Stale webhook overwrites and duplicate retries | Overwrite workspace plan and credits on every webhook delivery without tracking event IDs or timestamps, letting older events downgrade newer upgrades and duplicate `invoice.paid` retries re-grant credits. | `billing_processed_events` deduplicates repeated deliveries by `event_id` (`duplicate_event`), while `last_stripe_event_created` rejects older events (`stale_event`) and permits distinct same-second Stripe events. |
| Concurrent credit overdraw races | Read `credit_balance` in application code, check `balance >= amount`, and run a separate `UPDATE`, allowing parallel workers to drive balances negative or double-charge on network retries. | `deduct_workspace_credits` acquires a `SELECT ... FOR UPDATE` row lock on `billing_workspaces`, enforces `UNIQUE (workspace_id, idempotency_key)` on `usage_ref`, rejects conflicts (`idempotency_conflict`), and refuses overdraws (`insufficient_credits`) above a `CHECK (credit_balance >= 0)` constraint. |
| Ledger drift and over-refunds | Mutate `credit_balance` directly during period resets, downgrades, or manual refunds, breaking balance reconciliation and allowing repeated partial refunds to exceed the original debit. | Every provision, plan reset, debit, grant, and refund writes an exact signed `delta` to append-only `billing_credit_ledger` protected by a `BEFORE UPDATE OR DELETE` trigger, while `refund_workspace_credits` caps cumulative refunds against the referenced debit (`refund_exceeds_debit`). |
| Webhook forgery and `SECURITY DEFINER` hijacking | Compare signatures with `===`, skip replay windows, or omit `SET search_path` on privileged PostgreSQL functions. | `verifyStripeWebhookSignature` runs constant-time `timingSafeEqual` HMAC-SHA256 verification with replay-window bounds and multi-secret rotation, and `validateMigrationSql` verifies that every `SECURITY DEFINER` function pins `SET search_path = pg_catalog, public` and revokes execute from `PUBLIC`. |

## Verify in 30 seconds

Install dev dependencies, run strict TypeScript checks, build the package, execute the 57-test suite, and run the offline demonstration with zero Stripe keys or live PostgreSQL instance:

```sh
npm install
npm run typecheck
npm run build
npm test
npm run demo
```

Exact output from running `npm run demo`:

```text
1. SIGNED CHECKOUT WEBHOOK (HMAC-SHA256 + WATERMARK)
   status:        applied
   plan:          free -> pro
   credits:       100 (delta +80)
   watermark:     1750000000

2. CONCURRENT ROW-LOCKED CREDIT DEBIT BURST (12 workers x 10 credits vs 100 balance)
   applied:       10
   refused:       2 (insufficient_credits, zero negative balance)
   retry status:  duplicate (zero double-charge on worker_job_1)
   refund status: applied (balance now 10)

3. OUT-OF-ORDER WEBHOOK + TOMBSTONE RESURRECTION GUARDS
   delete sub_acme_01:      applied (downgraded to free)
   late update sub_acme_01: tombstoned_subscription (blocked despite newer created timestamp)
   stale event sub_acme_02: stale_event (created 1750000010 < watermark 1750000060)

4. LEDGER CONSERVATION + SQL INVARIANT VERIFICATION
   ledger entries: 14
   ledger sum:     20
   balance:        20
   balanced:       true
   sql checks:     14/14 passed

demo complete in 7.5ms: zero negative balances, zero zombie resurrections, ledger exact
```

Exact summary from running `npm test`:

```text
ℹ tests 57
ℹ suites 4
ℹ pass 57
ℹ fail 0
```

## Architecture

Every webhook and credit request passes through boundary signature and payload validation, acquires a per-workspace row lock (`SELECT ... FOR UPDATE`), checks idempotency and tombstone guards, and commits balance updates together with an immutable ledger row.

```mermaid
flowchart TD
    Webhook["Stripe Webhook POST (rawBody + Stripe-Signature)"] --> Sig["verifyStripeWebhookSignature (HMAC-SHA256 + Replay Window)"]
    Sig -->|valid| Parse["parseStripeWebhookEvent (Price-First Plan Resolution)"]
    Sig -->|invalid| SigReject["Return invalid_signature"]
    Parse --> Lock["SELECT ... FROM billing_workspaces FOR UPDATE"]
    Lock --> Dedupe{"event_id in billing_processed_events?"}
    Dedupe -->|yes| DupOut["Return duplicate_event"]
    Dedupe -->|no| CancelCheck{"Cancel transition?"}
    CancelCheck -->|yes| Tombstone["Write billing_subscription_tombstones + Isolate Active Sub"]
    CancelCheck -->|no| TombCheck{"subscription_id tombstoned?"}
    TombCheck -->|yes| TombOut["Return tombstoned_subscription"]
    TombCheck -->|no| Watermark{"event_created < last_stripe_event_created?"}
    Watermark -->|yes| StaleOut["Return stale_event"]
    Watermark -->|no| Commit["Update billing_workspaces + Append billing_credit_ledger"]

    Usage["Credit Debit / Grant / Refund Request"] --> CreditLock["SELECT ... FROM billing_workspaces FOR UPDATE"]
    CreditLock --> KeyCheck{"idempotency_key in billing_credit_ledger?"}
    KeyCheck -->|same params| CreditDup["Return duplicate"]
    KeyCheck -->|different params| CreditConflict["Return idempotency_conflict"]
    KeyCheck -->|new key| BalanceCheck{"Sufficient balance / Refund cap OK?"}
    BalanceCheck -->|no| CreditRefuse["Return insufficient_credits or refund_exceeds_debit"]
    BalanceCheck -->|yes| CreditCommit["Update credit_balance + Append billing_credit_ledger"]
```

## Core mechanics

### PostgreSQL migration kit

Apply `sql/001_monotonic_billing_guards.sql` on PostgreSQL 15, 16, or 17 to install four tables and five `SECURITY DEFINER` RPC functions:

- `billing_workspaces` stores `plan_id`, `credit_balance` with `CHECK (credit_balance >= 0)`, `last_stripe_event_created`, `last_stripe_event_id`, and `canceled_subscription_ids`.
- `billing_subscription_tombstones` records every canceled `(workspace_id, subscription_id)` pair with its canceling event ID and timestamp.
- `billing_processed_events` deduplicates Stripe webhook deliveries by primary key `event_id` and records each decision outcome.
- `billing_credit_ledger` enforces `UNIQUE (workspace_id, idempotency_key)` and attaches trigger `trg_billing_credit_ledger_immutable` to block `UPDATE` and `DELETE` statements.
- `provision_billing_workspace`, `apply_stripe_subscription_event`, `deduct_workspace_credits`, `grant_workspace_credits`, and `refund_workspace_credits` pin `SET search_path = pg_catalog, public`, acquire `FOR UPDATE` workspace row locks, and revoke execution from `PUBLIC`.

### TypeScript engine, simulator, and Postgres adapter

- `src/signature.ts` exports `verifyStripeWebhookSignature` and `signStripeWebhookPayload` using Node `node:crypto` HMAC-SHA256 and `timingSafeEqual`. It validates replay windows and supports arrays of rotating webhook secrets.
- `src/monotonic.ts` exports `BillingGuardEngine`, `parseStripeWebhookEvent`, `InMemoryPgBillingStore`, and `PostgresRpcBillingStore`. `InMemoryPgBillingStore` enforces per-workspace async row locks so concurrency races run deterministically offline in milliseconds. `PostgresRpcBillingStore` adapts any client implementing `query(sql, params)` (`pg`, `postgres`, or Neon) directly to the SQL RPCs.
- `src/sqlValidator.ts` exports `validateMigrationSql` and `validateMigrationFile`, running 14 static invariant checks over the SQL DDL and every `SECURITY DEFINER` function body.

## Usage

Run against the offline row-locked simulator in unit tests, or pass a live PostgreSQL client into `PostgresRpcBillingStore` in production:

```ts
import {
  BillingGuardEngine,
  InMemoryPgBillingStore,
  PostgresRpcBillingStore,
  validateMigrationFile,
} from "pg-stripe-credit-guard";

const store = new InMemoryPgBillingStore();
// In production with node-postgres (`pool`):
// const store = new PostgresRpcBillingStore(pool);

const engine = new BillingGuardEngine({
  store,
  plans: {
    free: { id: "free", includedCredits: 25 },
    pro: { id: "pro", includedCredits: 500 },
  },
  priceToPlan: {
    price_pro_monthly: "pro",
  },
  webhookSecret: [process.env.STRIPE_WEBHOOK_SECRET ?? ""],
});

await engine.provisionWorkspace({ workspaceId: "ws_acme" });

const debit = await engine.deductCredits({
  workspaceId: "ws_acme",
  amount: 10,
  usageRef: "job_2026_05_01_001",
});

const reconciliation = await engine.reconcileWorkspace("ws_acme");
const sqlAudit = validateMigrationFile("sql/001_monotonic_billing_guards.sql");
```

<!-- PORTFOLIO_STACK_START -->
## Part of the Proof-Carrying Agents stack

This repository belongs to **Layer 6. Fleet operations, durable kernels, billing, and economics** in Mark Lerner's open-source [Proof-Carrying Agents portfolio](https://github.com/MarkLernReBar). Every repository replaces prompt guesswork with a mechanical check you can verify offline.

| Repository | Mechanical guarantee |
| --- | --- |
| [deepfleet](https://github.com/MarkLernReBar/deepfleet) | Self-hostable mission control for LangChain Deep Agents with Python worker and code eject |
| [antigravity-plugin-openrouter](https://github.com/MarkLernReBar/antigravity-plugin-openrouter) | Native multi-model OpenRouter subagents and live CoT/cost MCP App telemetry |
| [sender-lifecycle-guard](https://github.com/MarkLernReBar/sender-lifecycle-guard) | Pin-first multi-rep sender identity routing and advisory-locked departed-sender freeze and atomic reassignment engine |
| **pg-stripe-credit-guard** (this repo) | Monotonic Stripe webhook watermarks, subscription tombstones, and atomic PostgreSQL credit deduction guards in TypeScript and SQL |
| [agent-motion-runtime](https://github.com/MarkLernReBar/agent-motion-runtime) | Motion-routed LangGraph middleware, prose-first gate, and algebraic capability gates |
| [durable-agent-kernel](https://github.com/MarkLernReBar/durable-agent-kernel) | Crash-resumable batch kernel with fencing tokens, canary circuit breakers, and redaction |
| [agent-bandit-policy](https://github.com/MarkLernReBar/agent-bandit-policy) | Stdlib contextual-bandit step selection, early-stop guardrails, and SQLite audit logs |
| [bb-change-gate](https://github.com/MarkLernReBar/bb-change-gate) | Zero-LLM flock SHA-256 cron change gate skipping idle wakes at $0 |
| [survive-cap](https://github.com/MarkLernReBar/survive-cap) | Pure-Python Kaplan-Meier survival curves preventing 2.4x multi-step queue overbooking |

Explore all 6 layers and the complete 50-repository architecture map on the [MarkLernReBar profile](https://github.com/MarkLernReBar).
<!-- PORTFOLIO_STACK_END -->

## License

MIT. See [LICENSE](LICENSE).
