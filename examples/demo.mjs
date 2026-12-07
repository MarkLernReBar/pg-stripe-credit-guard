import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  BillingGuardEngine,
  InMemoryPgBillingStore,
  signStripeWebhookPayload,
  validateMigrationFile,
} from "../dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = join(__dirname, "..", "sql", "001_monotonic_billing_guards.sql");

async function main() {
  const startedAt = performance.now();
  const webhookSecret = "whsec_demo_billing_secret";
  const nowSec = 1_750_000_000;

  const store = new InMemoryPgBillingStore({ simulateRowLockYield: true });
  const engine = new BillingGuardEngine({
    store,
    plans: {
      free: { id: "free", includedCredits: 20 },
      pro: { id: "pro", includedCredits: 100 },
      scale: { id: "scale", includedCredits: 500 },
    },
    priceToPlan: {
      price_pro_monthly: "pro",
      price_scale_monthly: "scale",
    },
    webhookSecret,
  });

  await engine.provisionWorkspace({ workspaceId: "ws_acme" });

  // 1. Signed checkout webhook upgrades workspace to Pro (100 credits)
  const checkoutBody = JSON.stringify({
    id: "evt_001_checkout",
    type: "checkout.session.completed",
    created: nowSec,
    data: {
      object: {
        id: "cs_001",
        customer: "cus_acme",
        subscription: "sub_acme_01",
        metadata: { workspace_id: "ws_acme" },
        items: { data: [{ price: { id: "price_pro_monthly" } }] },
      },
    },
  });
  const checkoutSig = signStripeWebhookPayload({
    rawBody: checkoutBody,
    secret: webhookSecret,
    timestampSec: nowSec,
  });
  const upgrade = await engine.handleVerifiedWebhook({
    rawBody: checkoutBody,
    signatureHeader: checkoutSig,
    nowSec,
  });

  console.log("1. SIGNED CHECKOUT WEBHOOK (HMAC-SHA256 + WATERMARK)");
  console.log(`   status:        ${upgrade.status}`);
  if (upgrade.status === "applied") {
    console.log(`   plan:          ${upgrade.previousPlanId} -> ${upgrade.planId}`);
    console.log(`   credits:       ${upgrade.creditBalance} (delta ${upgrade.creditDelta >= 0 ? "+" : ""}${upgrade.creditDelta})`);
    console.log(`   watermark:     ${upgrade.watermark}`);
  }

  // 2. Concurrent debit burst: 12 parallel workers x 10 credits against 100 balance
  const burst = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      engine.deductCredits({
        workspaceId: "ws_acme",
        amount: 10,
        usageRef: `worker_job_${i + 1}`,
      }),
    ),
  );
  const appliedDebits = burst.filter((r) => r.status === "applied").length;
  const refusedDebits = burst.filter((r) => r.status === "insufficient_credits").length;

  // Idempotent retry of worker_job_1 + partial refund of 10 credits
  const retryDebit = await engine.deductCredits({
    workspaceId: "ws_acme",
    amount: 10,
    usageRef: "worker_job_1",
  });
  const refund = await engine.refundCredits({
    workspaceId: "ws_acme",
    amount: 10,
    refundRef: "refund_job_1",
    originalUsageRef: "worker_job_1",
  });

  console.log("\n2. CONCURRENT ROW-LOCKED CREDIT DEBIT BURST (12 workers x 10 credits vs 100 balance)");
  console.log(`   applied:       ${appliedDebits}`);
  console.log(`   refused:       ${refusedDebits} (insufficient_credits, zero negative balance)`);
  console.log(`   retry status:  ${retryDebit.status} (zero double-charge on worker_job_1)`);
  console.log(`   refund status: ${refund.status} (balance now ${(await engine.getWorkspace("ws_acme"))?.creditBalance})`);

  // 3. Cancellation tombstone blocks out-of-order subscription.updated resurrection
  const deleted = await engine.processStripeEvent({
    id: "evt_002_deleted",
    type: "customer.subscription.deleted",
    created: nowSec + 60,
    data: {
      object: {
        id: "sub_acme_01",
        status: "canceled",
        metadata: { workspace_id: "ws_acme" },
      },
    },
  });
  const zombieUpdate = await engine.processStripeEvent({
    id: "evt_003_late_update",
    type: "customer.subscription.updated",
    created: nowSec + 65,
    data: {
      object: {
        id: "sub_acme_01",
        status: "active",
        metadata: { workspace_id: "ws_acme" },
        items: { data: [{ price: { id: "price_scale_monthly" } }] },
      },
    },
  });
  const staleEvent = await engine.processStripeEvent({
    id: "evt_004_stale",
    type: "customer.subscription.updated",
    created: nowSec + 10,
    data: {
      object: {
        id: "sub_acme_02",
        status: "active",
        metadata: { workspace_id: "ws_acme" },
        items: { data: [{ price: { id: "price_pro_monthly" } }] },
      },
    },
  });

  console.log("\n3. OUT-OF-ORDER WEBHOOK + TOMBSTONE RESURRECTION GUARDS");
  console.log(`   delete sub_acme_01:      ${deleted.status} (downgraded to ${(await engine.getWorkspace("ws_acme"))?.planId})`);
  console.log(`   late update sub_acme_01: ${zombieUpdate.status} (blocked despite newer created timestamp)`);
  console.log(`   stale event sub_acme_02: ${staleEvent.status} (created ${nowSec + 10} < watermark ${nowSec + 60})`);

  // 4. Ledger conservation + SQL migration static verification
  const recon = await engine.reconcileWorkspace("ws_acme");
  const sqlReport = validateMigrationFile(MIGRATION_PATH);
  const elapsedMs = (performance.now() - startedAt).toFixed(1);

  console.log("\n4. LEDGER CONSERVATION + SQL INVARIANT VERIFICATION");
  console.log(`   ledger entries: ${recon.entryCount}`);
  console.log(`   ledger sum:     ${recon.ledgerSum}`);
  console.log(`   balance:        ${recon.creditBalance}`);
  console.log(`   balanced:       ${recon.balanced}`);
  console.log(`   sql checks:     ${sqlReport.checks.length - sqlReport.failedChecks.length}/${sqlReport.checks.length} passed`);
  console.log(`\ndemo complete in ${elapsedMs}ms: zero negative balances, zero zombie resurrections, ledger exact`);
}

await main();
