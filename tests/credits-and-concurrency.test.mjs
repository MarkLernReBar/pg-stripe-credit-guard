import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BillingGuardEngine,
  InMemoryPgBillingStore,
} from "../dist/index.js";

const PLANS = {
  free: { id: "free", includedCredits: 10 },
  pro: { id: "pro", includedCredits: 100 },
};

function makeEngine(simulateRowLockYield = true) {
  const store = new InMemoryPgBillingStore({ simulateRowLockYield });
  const engine = new BillingGuardEngine({
    store,
    plans: PLANS,
    priceToPlan: { price_pro: "pro" },
  });
  return { store, engine };
}

describe("Atomic credit deduction, concurrency locking, grants, refunds, and ledger conservation", () => {
  it("deducts credits atomically and records a negative delta in the ledger", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 50 });

    const res = await engine.deductCredits({
      workspaceId: "ws_1",
      amount: 15,
      usageRef: "job_001",
      reason: "enrichment_batch",
    });

    assert.equal(res.status, "applied");
    if (res.status === "applied") {
      assert.equal(res.delta, -15);
      assert.equal(res.balanceAfter, 35);
    }

    const ledger = await engine.getLedger("ws_1");
    assert.equal(ledger.length, 2);
    assert.equal(ledger[1]?.entryType, "debit");
    assert.equal(ledger[1]?.delta, -15);
  });

  it("refuses debit when balance is insufficient without mutating balance or writing a debit row", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 10 });

    const res = await engine.deductCredits({
      workspaceId: "ws_1",
      amount: 11,
      usageRef: "job_overdraw",
    });

    assert.deepEqual(res, {
      status: "insufficient_credits",
      applied: false,
      workspaceId: "ws_1",
      idempotencyKey: "job_overdraw",
      requestedAmount: 11,
      balanceAvailable: 10,
    });

    const ws = await engine.getWorkspace("ws_1");
    assert.equal(ws?.creditBalance, 10);
    const ledger = await engine.getLedger("ws_1");
    assert.equal(ledger.length, 1);
  });

  it("allows an exact-balance debit down to 0", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 25 });

    const res = await engine.deductCredits({
      workspaceId: "ws_1",
      amount: 25,
      usageRef: "job_exact",
    });

    assert.equal(res.status, "applied");
    if (res.status === "applied") {
      assert.equal(res.balanceAfter, 0);
    }
  });

  it("deduplicates repeated usage_ref debits with zero double-charge", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 100 });

    const first = await engine.deductCredits({
      workspaceId: "ws_1",
      amount: 30,
      usageRef: "req_abc",
    });
    const retry = await engine.deductCredits({
      workspaceId: "ws_1",
      amount: 30,
      usageRef: "req_abc",
    });

    assert.equal(first.status, "applied");
    assert.equal(retry.status, "duplicate");
    if (retry.status === "duplicate") {
      assert.equal(retry.delta, -30);
      assert.equal(retry.balanceAfter, 70);
    }

    const recon = await engine.reconcileWorkspace("ws_1");
    assert.equal(recon.balanced, true);
    assert.equal(recon.creditBalance, 70);
  });

  it("rejects reusing an existing usage_ref with a different amount as idempotency_conflict", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 100 });

    await engine.deductCredits({
      workspaceId: "ws_1",
      amount: 20,
      usageRef: "req_conflict",
    });

    const conflict = await engine.deductCredits({
      workspaceId: "ws_1",
      amount: 35,
      usageRef: "req_conflict",
    });

    assert.equal(conflict.status, "idempotency_conflict");
    const ws = await engine.getWorkspace("ws_1");
    assert.equal(ws?.creditBalance, 80);
  });

  it("serializes a 30-way concurrent debit burst so balance never goes negative", async () => {
    const { engine } = makeEngine(true);
    await engine.provisionWorkspace({ workspaceId: "ws_storm", initialCredits: 100 });

    const attempts = Array.from({ length: 30 }, (_, idx) =>
      engine.deductCredits({
        workspaceId: "ws_storm",
        amount: 10,
        usageRef: `storm_debit_${idx}`,
      }),
    );

    const results = await Promise.all(attempts);
    const appliedCount = results.filter((r) => r.status === "applied").length;
    const refusedCount = results.filter((r) => r.status === "insufficient_credits").length;

    assert.equal(appliedCount, 10);
    assert.equal(refusedCount, 20);

    const ws = await engine.getWorkspace("ws_storm");
    assert.equal(ws?.creditBalance, 0);

    const recon = await engine.reconcileWorkspace("ws_storm");
    assert.equal(recon.balanced, true);
    assert.equal(recon.creditBalance, 0);
    assert.equal(recon.ledgerSum, 0);
    assert.equal(recon.entryCount, 11);
  });

  it("serializes a 20-way concurrent identical usage_ref storm into exactly 1 debit and 19 duplicates", async () => {
    const { engine } = makeEngine(true);
    await engine.provisionWorkspace({ workspaceId: "ws_dup_storm", initialCredits: 100 });

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        engine.deductCredits({
          workspaceId: "ws_dup_storm",
          amount: 15,
          usageRef: "shared_retry_key",
        }),
      ),
    );

    assert.equal(results.filter((r) => r.status === "applied").length, 1);
    assert.equal(results.filter((r) => r.status === "duplicate").length, 19);

    const ws = await engine.getWorkspace("ws_dup_storm");
    assert.equal(ws?.creditBalance, 85);
    const recon = await engine.reconcileWorkspace("ws_dup_storm");
    assert.equal(recon.balanced, true);
  });

  it("preserves exact ledger conservation under concurrent mixed grants, debits, and refunds", async () => {
    const { engine } = makeEngine(true);
    await engine.provisionWorkspace({ workspaceId: "ws_mix", initialCredits: 100 });

    const ops = [
      ...Array.from({ length: 12 }, (_, i) =>
        engine.deductCredits({
          workspaceId: "ws_mix",
          amount: 10,
          usageRef: `mix_d_${i}`,
        }),
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        engine.grantCredits({
          workspaceId: "ws_mix",
          amount: 25,
          grantRef: `mix_g_${i}`,
          mode: "add",
        }),
      ),
    ];

    await Promise.all(ops);
    const ws = await engine.getWorkspace("ws_mix");
    assert.ok(ws !== null && ws.creditBalance >= 0);

    const recon = await engine.reconcileWorkspace("ws_mix");
    assert.equal(recon.balanced, true);
    assert.equal(recon.ledgerSum, ws?.creditBalance);
    assert.deepEqual(recon.discrepancies, []);
  });

  it("isolates balances and ledgers across separate workspaces", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_a", initialCredits: 40 });
    await engine.provisionWorkspace({ workspaceId: "ws_b", initialCredits: 90 });

    await engine.deductCredits({
      workspaceId: "ws_a",
      amount: 40,
      usageRef: "same_ref",
    });

    const bDebit = await engine.deductCredits({
      workspaceId: "ws_b",
      amount: 10,
      usageRef: "same_ref",
    });

    assert.equal(bDebit.status, "applied");
    assert.equal((await engine.getWorkspace("ws_a"))?.creditBalance, 0);
    assert.equal((await engine.getWorkspace("ws_b"))?.creditBalance, 80);
  });

  it("supports idempotent additive credit top-ups and detects grant_ref conflicts", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 10 });

    const first = await engine.grantCredits({
      workspaceId: "ws_1",
      amount: 50,
      grantRef: "topup_001",
      mode: "add",
    });
    const dup = await engine.grantCredits({
      workspaceId: "ws_1",
      amount: 50,
      grantRef: "topup_001",
      mode: "add",
    });
    const conflict = await engine.grantCredits({
      workspaceId: "ws_1",
      amount: 75,
      grantRef: "topup_001",
      mode: "add",
    });

    assert.equal(first.status, "applied");
    assert.equal(dup.status, "duplicate");
    assert.equal(conflict.status, "idempotency_conflict");
    assert.equal((await engine.getWorkspace("ws_1"))?.creditBalance, 60);
  });

  it("supports period_reset (replace mode) up or down while preserving sum(ledger) == balance", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 200 });

    const resetDown = await engine.grantCredits({
      workspaceId: "ws_1",
      amount: 100,
      grantRef: "cycle_2026_05",
      mode: "replace",
      reason: "monthly_reset",
    });
    assert.equal(resetDown.status, "applied");
    if (resetDown.status === "applied") {
      assert.equal(resetDown.delta, -100);
      assert.equal(resetDown.balanceAfter, 100);
    }

    const resetUp = await engine.grantCredits({
      workspaceId: "ws_1",
      amount: 500,
      grantRef: "cycle_2026_06",
      mode: "replace",
      reason: "plan_upgrade",
    });
    assert.equal(resetUp.status, "applied");
    if (resetUp.status === "applied") {
      assert.equal(resetUp.delta, 400);
      assert.equal(resetUp.balanceAfter, 500);
    }

    const recon = await engine.reconcileWorkspace("ws_1");
    assert.equal(recon.balanced, true);
    assert.equal(recon.ledgerSum, 500);
  });

  it("refunds credits idempotently and links originalUsageRef", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 100 });

    await engine.deductCredits({
      workspaceId: "ws_1",
      amount: 40,
      usageRef: "job_fail_1",
    });

    const r1 = await engine.refundCredits({
      workspaceId: "ws_1",
      amount: 15,
      refundRef: "ref_1",
      originalUsageRef: "job_fail_1",
    });
    const r1Dup = await engine.refundCredits({
      workspaceId: "ws_1",
      amount: 15,
      refundRef: "ref_1",
      originalUsageRef: "job_fail_1",
    });

    assert.equal(r1.status, "applied");
    assert.equal(r1Dup.status, "duplicate");
    assert.equal((await engine.getWorkspace("ws_1"))?.creditBalance, 75);
  });

  it("prevents over-refunding across split partial refunds against the same usage_ref", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 100 });

    await engine.deductCredits({
      workspaceId: "ws_1",
      amount: 40,
      usageRef: "job_40",
    });

    const part1 = await engine.refundCredits({
      workspaceId: "ws_1",
      amount: 25,
      refundRef: "ref_part_1",
      originalUsageRef: "job_40",
    });
    assert.equal(part1.status, "applied");

    const over = await engine.refundCredits({
      workspaceId: "ws_1",
      amount: 20,
      refundRef: "ref_part_2",
      originalUsageRef: "job_40",
    });
    assert.deepEqual(over, {
      status: "refund_exceeds_debit",
      applied: false,
      workspaceId: "ws_1",
      idempotencyKey: "ref_part_2",
      originalUsageRef: "job_40",
      requestedAmount: 20,
      refundableRemaining: 15,
    });

    const exactRemainder = await engine.refundCredits({
      workspaceId: "ws_1",
      amount: 15,
      refundRef: "ref_part_3",
      originalUsageRef: "job_40",
    });
    assert.equal(exactRemainder.status, "applied");
    assert.equal((await engine.getWorkspace("ws_1"))?.creditBalance, 100);
  });

  it("rejects refunds pointing at an unknown originalUsageRef", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 50 });

    const res = await engine.refundCredits({
      workspaceId: "ws_1",
      amount: 10,
      refundRef: "ref_missing",
      originalUsageRef: "usage_never_happened",
    });

    assert.equal(res.status, "original_debit_not_found");
    assert.equal((await engine.getWorkspace("ws_1"))?.creditBalance, 50);
  });

  it("rejects negative, zero, fractional, and empty-ref inputs with invalid_input", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_1", initialCredits: 50 });

    assert.equal(
      (await engine.deductCredits({ workspaceId: "ws_1", amount: 0, usageRef: "u1" })).status,
      "invalid_input",
    );
    assert.equal(
      (await engine.deductCredits({ workspaceId: "ws_1", amount: -5, usageRef: "u2" })).status,
      "invalid_input",
    );
    assert.equal(
      (await engine.deductCredits({ workspaceId: "ws_1", amount: 1.5, usageRef: "u3" })).status,
      "invalid_input",
    );
    assert.equal(
      (await engine.deductCredits({ workspaceId: "ws_1", amount: 5, usageRef: "  " })).status,
      "invalid_input",
    );
    assert.equal(
      (await engine.grantCredits({ workspaceId: "ws_1", amount: -1, grantRef: "g1", mode: "replace" })).status,
      "invalid_input",
    );
    assert.equal(
      (await engine.refundCredits({ workspaceId: "ws_1", amount: 0, refundRef: "r1" })).status,
      "invalid_input",
    );
  });

  it("returns workspace_not_found on credit mutations for unprovisioned workspaces", async () => {
    const { engine } = makeEngine();

    assert.equal(
      (await engine.deductCredits({ workspaceId: "ws_ghost", amount: 5, usageRef: "u1" })).status,
      "workspace_not_found",
    );
    assert.equal(
      (await engine.grantCredits({ workspaceId: "ws_ghost", amount: 5, grantRef: "g1" })).status,
      "workspace_not_found",
    );
    assert.equal(
      (await engine.refundCredits({ workspaceId: "ws_ghost", amount: 5, refundRef: "r1" })).status,
      "workspace_not_found",
    );
  });
});
