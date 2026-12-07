import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  PostgresRpcBillingStore,
  validateMigrationFile,
  validateMigrationSql,
} from "../dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = join(__dirname, "..", "sql", "001_monotonic_billing_guards.sql");
const MIGRATION_SQL = readFileSync(MIGRATION_PATH, "utf8");

describe("PostgreSQL SQL migration static invariant verifier", () => {
  it("passes all static security and monotonicity checks on sql/001_monotonic_billing_guards.sql", () => {
    const report = validateMigrationFile(MIGRATION_PATH);
    assert.equal(
      report.ok,
      true,
      `Expected all SQL checks to pass; failed: ${JSON.stringify(report.failedChecks)}`,
    );
    assert.equal(report.failedChecks.length, 0);
    assert.ok(report.checks.length >= 13);
  });

  it("fails row_level_for_update_locks when FOR UPDATE is removed from deduct_workspace_credits", () => {
    const mutated = MIGRATION_SQL.replace(
      /(create or replace function public\.deduct_workspace_credits[\s\S]*?)for update;/i,
      "$1;",
    );
    const report = validateMigrationSql(mutated);
    assert.equal(report.ok, false);
    assert.ok(report.failedChecks.some((c) => c.id === "row_level_for_update_locks"));
  });

  it("fails security_definer_search_path when SET search_path is stripped from any SECURITY DEFINER function", () => {
    const mutated = MIGRATION_SQL.replace(
      /set search_path = pg_catalog, public/i,
      "",
    );
    const report = validateMigrationSql(mutated);
    assert.equal(report.ok, false);
    assert.ok(report.failedChecks.some((c) => c.id === "security_definer_search_path"));
  });

  it("fails subscription_tombstone_guard when tombstone check is removed", () => {
    const mutated = MIGRATION_SQL.replaceAll("tombstoned_subscription", "removed_guard");
    const report = validateMigrationSql(mutated);
    assert.equal(report.ok, false);
    assert.ok(report.failedChecks.some((c) => c.id === "subscription_tombstone_guard"));
  });

  it("fails monotonic_watermark_guard when event_created watermark comparison is removed", () => {
    const mutated = MIGRATION_SQL.replace(
      /p_event_created < v_ws\.last_stripe_event_created/i,
      "false",
    );
    const report = validateMigrationSql(mutated);
    assert.equal(report.ok, false);
    assert.ok(report.failedChecks.some((c) => c.id === "monotonic_watermark_guard"));
  });

  it("fails stripe_event_idempotency_guard when duplicate_event lookup is removed", () => {
    const mutated = MIGRATION_SQL.replaceAll("duplicate_event", "no_dedupe");
    const report = validateMigrationSql(mutated);
    assert.equal(report.ok, false);
    assert.ok(report.failedChecks.some((c) => c.id === "stripe_event_idempotency_guard"));
  });

  it("fails non_negative_balance_constraint when CHECK (credit_balance >= 0) is removed", () => {
    const mutated = MIGRATION_SQL.replace(
      /credit_balance bigint not null default 0 check \(credit_balance >= 0\)/i,
      "credit_balance bigint not null default 0",
    );
    const report = validateMigrationSql(mutated);
    assert.equal(report.ok, false);
    assert.ok(report.failedChecks.some((c) => c.id === "non_negative_balance_constraint"));
  });

  it("fails ledger_append_only_trigger when immutability trigger is removed", () => {
    const mutated = MIGRATION_SQL.replace(
      /create trigger trg_billing_credit_ledger_immutable[\s\S]*?;/i,
      "",
    );
    const report = validateMigrationSql(mutated);
    assert.equal(report.ok, false);
    assert.ok(report.failedChecks.some((c) => c.id === "ledger_append_only_trigger"));
  });

  it("fails public_execute_revoked when REVOKE ALL FROM PUBLIC is removed", () => {
    const mutated = MIGRATION_SQL.replace(
      /revoke all on function public\.deduct_workspace_credits[\s\S]*?;/i,
      "",
    );
    const report = validateMigrationSql(mutated);
    assert.equal(report.ok, false);
    assert.ok(report.failedChecks.some((c) => c.id === "public_execute_revoked"));
  });

  it("binds exact RPC SQL calls and parameters in PostgresRpcBillingStore", async () => {
    const calls = [];
    const fakeDb = {
      async query(sql, params) {
        calls.push({ sql, params });
        if (sql.includes("apply_stripe_subscription_event")) {
          return {
            rows: [
              {
                status: "applied",
                applied: true,
                workspace_id: "ws_pg",
                event_id: "evt_pg_1",
                plan_id: "pro",
                previous_plan_id: "free",
                credit_balance: "500",
                credit_delta: "475",
                subscription_id: "sub_pg_1",
                watermark: "1750000100",
                original_outcome: null,
              },
            ],
          };
        }
        if (sql.includes("deduct_workspace_credits")) {
          return {
            rows: [
              {
                status: "applied",
                applied: true,
                workspace_id: "ws_pg",
                idempotency_key: "usage_pg_1",
                delta: "-10",
                balance_after: "490",
                ledger_seq: "2",
              },
            ],
          };
        }
        if (sql.includes("grant_workspace_credits")) {
          return {
            rows: [
              {
                status: "applied",
                applied: true,
                workspace_id: "ws_pg",
                idempotency_key: "grant_pg_1",
                delta: "100",
                balance_after: "590",
                ledger_seq: "3",
              },
            ],
          };
        }
        if (sql.includes("refund_workspace_credits")) {
          return {
            rows: [
              {
                status: "applied",
                applied: true,
                workspace_id: "ws_pg",
                idempotency_key: "refund_pg_1",
                delta: "10",
                balance_after: "600",
                ledger_seq: "4",
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const pgStore = new PostgresRpcBillingStore(fakeDb);

    const subRes = await pgStore.applySubscriptionEvent({
      workspaceId: "ws_pg",
      eventId: "evt_pg_1",
      eventType: "checkout.session.completed",
      eventCreated: 1750000100,
      planId: "pro",
      subscriptionId: "sub_pg_1",
      customerId: "cus_pg_1",
      subscriptionStatus: "active",
      creditMode: "replace",
      creditAmount: 500,
      freePlanId: "free",
    });
    assert.equal(subRes.status, "applied");
    if (subRes.status === "applied") {
      assert.equal(subRes.creditBalance, 500);
      assert.equal(subRes.watermark, 1750000100);
    }

    const dedRes = await pgStore.deductCredits({
      workspaceId: "ws_pg",
      amount: 10,
      usageRef: "usage_pg_1",
    });
    assert.equal(dedRes.status, "applied");
    if (dedRes.status === "applied") {
      assert.equal(dedRes.delta, -10);
      assert.equal(dedRes.balanceAfter, 490);
    }

    const grantRes = await pgStore.grantCredits({
      workspaceId: "ws_pg",
      amount: 100,
      grantRef: "grant_pg_1",
      mode: "add",
    });
    assert.equal(grantRes.status, "applied");

    const refundRes = await pgStore.refundCredits({
      workspaceId: "ws_pg",
      amount: 10,
      refundRef: "refund_pg_1",
      originalUsageRef: "usage_pg_1",
    });
    assert.equal(refundRes.status, "applied");

    assert.equal(calls.length, 4);
    assert.ok(calls[0]?.sql.includes("public.apply_stripe_subscription_event("));
    assert.ok(calls[1]?.sql.includes("public.deduct_workspace_credits("));
    assert.ok(calls[2]?.sql.includes("public.grant_workspace_credits("));
    assert.ok(calls[3]?.sql.includes("public.refund_workspace_credits("));
  });

  it("maps SQL rejection statuses cleanly in PostgresRpcBillingStore", async () => {
    const queue = [
      {
        status: "tombstoned_subscription",
        applied: false,
        workspace_id: "ws_pg",
        event_id: "evt_z",
        plan_id: "free",
        previous_plan_id: "free",
        credit_balance: "20",
        credit_delta: "0",
        subscription_id: null,
        watermark: "100",
        original_outcome: null,
      },
      {
        status: "stale_event",
        applied: false,
        workspace_id: "ws_pg",
        event_id: "evt_s",
        plan_id: "pro",
        previous_plan_id: "pro",
        credit_balance: "100",
        credit_delta: "0",
        subscription_id: "sub_1",
        watermark: "500",
        original_outcome: null,
      },
      {
        status: "insufficient_credits",
        applied: false,
        workspace_id: "ws_pg",
        idempotency_key: "u_1",
        delta: "0",
        balance_after: "5",
        ledger_seq: null,
      },
      {
        status: "duplicate",
        applied: false,
        workspace_id: "ws_pg",
        idempotency_key: "u_2",
        delta: "-10",
        balance_after: "90",
        ledger_seq: "7",
      },
    ];
    const pgStore = new PostgresRpcBillingStore({
      async query() {
        const next = queue.shift();
        return { rows: next ? [next] : [] };
      },
    });

    const zombie = await pgStore.applySubscriptionEvent({
      workspaceId: "ws_pg",
      eventId: "evt_z",
      eventType: "customer.subscription.updated",
      eventCreated: 120,
      planId: "pro",
      subscriptionId: "sub_dead",
      customerId: null,
      subscriptionStatus: "active",
      creditMode: "replace_on_plan_change",
      creditAmount: 100,
      freePlanId: "free",
    });
    assert.equal(zombie.status, "tombstoned_subscription");

    const stale = await pgStore.applySubscriptionEvent({
      workspaceId: "ws_pg",
      eventId: "evt_s",
      eventType: "customer.subscription.updated",
      eventCreated: 400,
      planId: "pro",
      subscriptionId: "sub_1",
      customerId: null,
      subscriptionStatus: "active",
      creditMode: "replace_on_plan_change",
      creditAmount: 100,
      freePlanId: "free",
    });
    assert.equal(stale.status, "stale_event");
    if (stale.status === "stale_event") {
      assert.equal(stale.lastEventCreated, 500);
    }

    const insuff = await pgStore.deductCredits({
      workspaceId: "ws_pg",
      amount: 10,
      usageRef: "u_1",
    });
    assert.equal(insuff.status, "insufficient_credits");
    if (insuff.status === "insufficient_credits") {
      assert.equal(insuff.balanceAvailable, 5);
    }

    const dup = await pgStore.deductCredits({
      workspaceId: "ws_pg",
      amount: 10,
      usageRef: "u_2",
    });
    assert.equal(dup.status, "duplicate");
    if (dup.status === "duplicate") {
      assert.equal(dup.ledgerSeq, 7);
    }
  });
});
