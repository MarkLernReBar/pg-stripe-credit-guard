import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BillingGuardEngine,
  InMemoryPgBillingStore,
  parseStripeWebhookEvent,
  signStripeWebhookPayload,
} from "../dist/index.js";

const WEBHOOK_SECRET = "whsec_test_billing_guard";

const PLANS = {
  free: { id: "free", includedCredits: 25 },
  pro: { id: "pro", includedCredits: 500 },
  scale: { id: "scale", includedCredits: 2500 },
};

const PRICE_TO_PLAN = {
  price_pro_monthly: "pro",
  price_scale_monthly: "scale",
};

function makeEngine(opts = {}) {
  const store = new InMemoryPgBillingStore({
    simulateRowLockYield: opts.simulateRowLockYield ?? false,
  });
  const engine = new BillingGuardEngine({
    store,
    plans: PLANS,
    priceToPlan: PRICE_TO_PLAN,
    freePlanId: "free",
    webhookSecret: WEBHOOK_SECRET,
  });
  return { store, engine };
}

function makeSubEvent({
  id,
  type,
  created,
  workspaceId = "ws_01",
  subscriptionId = "sub_100",
  customerId = "cus_100",
  priceId = "price_pro_monthly",
  metadataPlanId,
  status = "active",
}) {
  return {
    id,
    type,
    created,
    data: {
      object: {
        id:
          type.startsWith("customer.subscription.") ? subscriptionId : `obj_${id}`,
        subscription: type.startsWith("customer.subscription.")
          ? undefined
          : subscriptionId,
        customer: customerId,
        status,
        metadata: {
          workspace_id: workspaceId,
          ...(metadataPlanId ? { plan_id: metadataPlanId } : {}),
        },
        items: priceId ? { data: [{ price: { id: priceId } }] } : undefined,
      },
    },
  };
}

describe("Monotonic Stripe webhook guards and subscription tombstones", () => {
  it("upgrades a workspace on checkout.session.completed and advances watermark", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    const res = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_checkout_1",
        type: "checkout.session.completed",
        created: 1_750_000_100,
        priceId: "price_pro_monthly",
      }),
    );

    assert.equal(res.status, "applied");
    if (res.status === "applied") {
      assert.equal(res.planId, "pro");
      assert.equal(res.previousPlanId, "free");
      assert.equal(res.creditBalance, 500);
      assert.equal(res.creditDelta, 475);
      assert.equal(res.watermark, 1_750_000_100);
    }

    const recon = await engine.reconcileWorkspace("ws_01");
    assert.equal(recon.balanced, true);
    assert.equal(recon.creditBalance, 500);
    assert.equal(recon.ledgerSum, 500);
  });

  it("blocks out-of-order subscription.updated arriving AFTER subscription.deleted via tombstone", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_activate",
        type: "checkout.session.completed",
        created: 1000,
        subscriptionId: "sub_zombie",
        priceId: "price_pro_monthly",
      }),
    );

    const cancelRes = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_delete",
        type: "customer.subscription.deleted",
        created: 2000,
        subscriptionId: "sub_zombie",
        status: "canceled",
      }),
    );
    assert.equal(cancelRes.status, "applied");

    // Late update carries a higher created timestamp than delete, yet tombstone still blocks resurrection.
    const lateUpdate = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_late_update",
        type: "customer.subscription.updated",
        created: 2005,
        subscriptionId: "sub_zombie",
        priceId: "price_scale_monthly",
        status: "active",
      }),
    );
    assert.deepEqual(lateUpdate, {
      status: "tombstoned_subscription",
      applied: false,
      workspaceId: "ws_01",
      eventId: "evt_late_update",
      subscriptionId: "sub_zombie",
    });

    const ws = await engine.getWorkspace("ws_01");
    assert.equal(ws?.planId, "free");
    assert.equal(ws?.stripeSubscriptionId, null);
    assert.equal(ws?.creditBalance, 25);
    assert.deepEqual(ws?.canceledSubscriptionIds, ["sub_zombie"]);

    const tombstones = await engine.getTombstones("ws_01");
    assert.equal(tombstones.length, 1);
    assert.equal(tombstones[0]?.subscriptionId, "sub_zombie");
  });

  it("blocks delayed invoice.paid for a tombstoned subscription", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_del",
        type: "customer.subscription.deleted",
        created: 2000,
        subscriptionId: "sub_closed",
        status: "canceled",
      }),
    );

    const lateInvoice = await engine.processStripeEvent({
      id: "evt_late_inv",
      type: "invoice.paid",
      created: 2001,
      data: {
        object: {
          id: "in_001",
          subscription: "sub_closed",
          customer: "cus_100",
          subscription_details: { metadata: { workspace_id: "ws_01" } },
          lines: { data: [{ price: { id: "price_pro_monthly" } }] },
        },
      },
    });

    assert.equal(lateInvoice.status, "tombstoned_subscription");
    const ws = await engine.getWorkspace("ws_01");
    assert.equal(ws?.planId, "free");
    assert.equal(ws?.creditBalance, 25);
  });

  it("rejects stale events where created < lastStripeEventCreated", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_new_scale",
        type: "checkout.session.completed",
        created: 5000,
        subscriptionId: "sub_new",
        priceId: "price_scale_monthly",
      }),
    );

    const stale = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_old_pro",
        type: "customer.subscription.updated",
        created: 4999,
        subscriptionId: "sub_new",
        priceId: "price_pro_monthly",
      }),
    );

    assert.deepEqual(stale, {
      status: "stale_event",
      applied: false,
      workspaceId: "ws_01",
      eventId: "evt_old_pro",
      eventCreated: 4999,
      lastEventCreated: 5000,
    });

    const ws = await engine.getWorkspace("ws_01");
    assert.equal(ws?.planId, "scale");
    assert.equal(ws?.creditBalance, 2500);
  });

  it("allows distinct same-second events without false stale rejection", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    const first = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_same_sec_1",
        type: "checkout.session.completed",
        created: 5000,
        subscriptionId: "sub_1",
        priceId: "price_pro_monthly",
      }),
    );
    const second = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_same_sec_2",
        type: "customer.subscription.updated",
        created: 5000,
        subscriptionId: "sub_1",
        priceId: "price_scale_monthly",
      }),
    );

    assert.equal(first.status, "applied");
    assert.equal(second.status, "applied");
    const ws = await engine.getWorkspace("ws_01");
    assert.equal(ws?.planId, "scale");
    assert.equal(ws?.creditBalance, 2500);
  });

  it("deduplicates exact duplicate Stripe event.id retries", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    const evt = makeSubEvent({
      id: "evt_dup_1",
      type: "invoice.paid",
      created: 3000,
      subscriptionId: "sub_1",
      priceId: "price_pro_monthly",
    });

    const first = await engine.processStripeEvent(evt);
    await engine.deductCredits({
      workspaceId: "ws_01",
      amount: 100,
      usageRef: "run_1",
    });
    const retry = await engine.processStripeEvent(evt);

    assert.equal(first.status, "applied");
    assert.deepEqual(retry, {
      status: "duplicate_event",
      applied: false,
      workspaceId: "ws_01",
      eventId: "evt_dup_1",
      originalOutcome: "applied",
    });

    // Duplicate invoice.paid must not reset the 400 remaining credits back to 500.
    const ws = await engine.getWorkspace("ws_01");
    assert.equal(ws?.creditBalance, 400);
  });

  it("records rejected stale_event in processed events so retries hit duplicate_event", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_v2",
        type: "checkout.session.completed",
        created: 9000,
        priceId: "price_scale_monthly",
      }),
    );

    const staleEvt = makeSubEvent({
      id: "evt_v1_late",
      type: "customer.subscription.updated",
      created: 8500,
      priceId: "price_pro_monthly",
    });

    const firstReject = await engine.processStripeEvent(staleEvt);
    const secondReject = await engine.processStripeEvent(staleEvt);

    assert.equal(firstReject.status, "stale_event");
    assert.deepEqual(secondReject, {
      status: "duplicate_event",
      applied: false,
      workspaceId: "ws_01",
      eventId: "evt_v1_late",
      originalOutcome: "stale_event",
    });
  });

  it("isolates cancellation of an older unrelated subscription without downgrading the active subscription", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_sub_2_active",
        type: "checkout.session.completed",
        created: 6000,
        subscriptionId: "sub_2",
        priceId: "price_scale_monthly",
      }),
    );

    const oldCancel = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_sub_1_deleted",
        type: "customer.subscription.deleted",
        created: 6010,
        subscriptionId: "sub_1",
        status: "canceled",
      }),
    );

    assert.deepEqual(oldCancel, {
      status: "tombstoned_unrelated",
      applied: true,
      workspaceId: "ws_01",
      eventId: "evt_sub_1_deleted",
      tombstonedSubscriptionId: "sub_1",
      activeSubscriptionId: "sub_2",
      planId: "scale",
      creditBalance: 2500,
    });

    const ws = await engine.getWorkspace("ws_01");
    assert.equal(ws?.planId, "scale");
    assert.equal(ws?.stripeSubscriptionId, "sub_2");
    assert.deepEqual(ws?.canceledSubscriptionIds, ["sub_1"]);
  });

  it("allows resubscribing with a fresh subscription ID after an old one was tombstoned", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_1",
        type: "checkout.session.completed",
        created: 1000,
        subscriptionId: "sub_old",
        priceId: "price_pro_monthly",
      }),
    );
    await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_2",
        type: "customer.subscription.deleted",
        created: 2000,
        subscriptionId: "sub_old",
        status: "canceled",
      }),
    );

    const resub = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_3",
        type: "checkout.session.completed",
        created: 3000,
        subscriptionId: "sub_fresh",
        priceId: "price_scale_monthly",
      }),
    );

    assert.equal(resub.status, "applied");
    const ws = await engine.getWorkspace("ws_01");
    assert.equal(ws?.planId, "scale");
    assert.equal(ws?.stripeSubscriptionId, "sub_fresh");
    assert.equal(ws?.creditBalance, 2500);
  });

  it("treats subscription.updated with canceled, unpaid, or incomplete_expired as a tombstone cancellation", async () => {
    for (const terminalStatus of ["canceled", "unpaid", "incomplete_expired"]) {
      const { engine } = makeEngine();
      await engine.provisionWorkspace({ workspaceId: "ws_term" });

      await engine.processStripeEvent(
        makeSubEvent({
          id: `evt_act_${terminalStatus}`,
          type: "checkout.session.completed",
          created: 100,
          workspaceId: "ws_term",
          subscriptionId: `sub_${terminalStatus}`,
          priceId: "price_pro_monthly",
        }),
      );

      const res = await engine.processStripeEvent(
        makeSubEvent({
          id: `evt_term_${terminalStatus}`,
          type: "customer.subscription.updated",
          created: 200,
          workspaceId: "ws_term",
          subscriptionId: `sub_${terminalStatus}`,
          status: terminalStatus,
        }),
      );

      assert.equal(res.status, "applied");
      const ws = await engine.getWorkspace("ws_term");
      assert.equal(ws?.planId, "free");
      assert.ok(ws?.canceledSubscriptionIds.includes(`sub_${terminalStatus}`));
    }
  });

  it("resolves authoritative Stripe price ID ahead of stale checkout metadata.plan_id", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    const res = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_price_wins",
        type: "customer.subscription.updated",
        created: 1000,
        priceId: "price_scale_monthly",
        metadataPlanId: "pro",
      }),
    );

    assert.equal(res.status, "applied");
    if (res.status === "applied") {
      assert.equal(res.planId, "scale");
      assert.equal(res.creditBalance, 2500);
    }
  });

  it("does not wipe consumed credits on same-plan subscription.updated events", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_start",
        type: "checkout.session.completed",
        created: 1000,
        priceId: "price_pro_monthly",
      }),
    );
    await engine.deductCredits({
      workspaceId: "ws_01",
      amount: 120,
      usageRef: "usage_1",
    });

    // Metadata/card update on same plan must preserve the 380 balance.
    const samePlanUpdate = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_card_update",
        type: "customer.subscription.updated",
        created: 1100,
        priceId: "price_pro_monthly",
      }),
    );
    assert.equal(samePlanUpdate.status, "applied");
    if (samePlanUpdate.status === "applied") {
      assert.equal(samePlanUpdate.creditBalance, 380);
      assert.equal(samePlanUpdate.creditDelta, 0);
    }
  });

  it("resolves workspace_id across metadata, subscription_details.metadata, and client_reference_id", () => {
    const fromMeta = parseStripeWebhookEvent({
      id: "evt_a",
      type: "invoice.paid",
      created: 10,
      data: { object: { metadata: { workspace_id: "ws_meta" } } },
    });
    assert.equal(fromMeta.ok && fromMeta.event.workspaceId, "ws_meta");

    const fromSubDetails = parseStripeWebhookEvent({
      id: "evt_b",
      type: "invoice.paid",
      created: 10,
      data: {
        object: { subscription_details: { metadata: { workspace_id: "ws_sub" } } },
      },
    });
    assert.equal(fromSubDetails.ok && fromSubDetails.event.workspaceId, "ws_sub");

    const fromClientRef = parseStripeWebhookEvent({
      id: "evt_c",
      type: "checkout.session.completed",
      created: 10,
      data: { object: { client_reference_id: "ws_ref" } },
    });
    assert.equal(fromClientRef.ok && fromClientRef.event.workspaceId, "ws_ref");
  });

  it("does not poison processed events when workspace_not_found occurs before provisioning", async () => {
    const { engine } = makeEngine();
    const evt = makeSubEvent({
      id: "evt_early_delivery",
      type: "checkout.session.completed",
      created: 1000,
      workspaceId: "ws_late_provision",
      priceId: "price_pro_monthly",
    });

    const first = await engine.processStripeEvent(evt);
    assert.equal(first.status, "workspace_not_found");

    await engine.provisionWorkspace({ workspaceId: "ws_late_provision" });
    const retry = await engine.processStripeEvent(evt);
    assert.equal(retry.status, "applied");
  });

  it("returns unmapped_plan and unhandled_event cleanly without mutating balance", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    const unmapped = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_unknown_price",
        type: "checkout.session.completed",
        created: 1000,
        priceId: "price_unconfigured",
      }),
    );
    assert.equal(unmapped.status, "unmapped_plan");

    const unhandled = await engine.processStripeEvent(
      makeSubEvent({
        id: "evt_cust_created",
        type: "customer.created",
        created: 1001,
      }),
    );
    assert.equal(unhandled.status, "unhandled_event");

    const ws = await engine.getWorkspace("ws_01");
    assert.equal(ws?.planId, "free");
    assert.equal(ws?.creditBalance, 25);
  });

  it("verifies signatures end-to-end in handleVerifiedWebhook before touching the store", async () => {
    const { engine } = makeEngine();
    await engine.provisionWorkspace({ workspaceId: "ws_01" });

    const now = 1_750_000_500;
    const rawBody = JSON.stringify(
      makeSubEvent({
        id: "evt_signed_1",
        type: "checkout.session.completed",
        created: now,
        priceId: "price_pro_monthly",
      }),
    );

    const badSig = await engine.handleVerifiedWebhook({
      rawBody,
      signatureHeader: `t=${now},v1=${"f".repeat(64)}`,
      nowSec: now,
    });
    assert.deepEqual(badSig, {
      status: "invalid_signature",
      applied: false,
      reason: "signature_mismatch",
    });

    const validHeader = signStripeWebhookPayload({
      rawBody,
      secret: WEBHOOK_SECRET,
      timestampSec: now,
    });
    const okRes = await engine.handleVerifiedWebhook({
      rawBody,
      signatureHeader: validHeader,
      nowSec: now,
    });
    assert.equal(okRes.status, "applied");
  });

  it("handles concurrent checkout.session.completed + subscription.updated without double resetting credits", async () => {
    const { engine } = makeEngine({ simulateRowLockYield: true });
    await engine.provisionWorkspace({ workspaceId: "ws_race" });

    const checkoutEvt = makeSubEvent({
      id: "evt_race_checkout",
      type: "checkout.session.completed",
      created: 2000,
      workspaceId: "ws_race",
      subscriptionId: "sub_race",
      priceId: "price_pro_monthly",
    });
    const updateEvt = makeSubEvent({
      id: "evt_race_update",
      type: "customer.subscription.updated",
      created: 2000,
      workspaceId: "ws_race",
      subscriptionId: "sub_race",
      priceId: "price_pro_monthly",
    });

    const [r1, r2] = await Promise.all([
      engine.processStripeEvent(checkoutEvt),
      engine.processStripeEvent(updateEvt),
    ]);

    assert.equal(r1.status, "applied");
    assert.equal(r2.status, "applied");

    const recon = await engine.reconcileWorkspace("ws_race");
    assert.equal(recon.balanced, true);
    assert.equal(recon.creditBalance, 500);
    assert.equal(recon.ledgerSum, 500);
  });

  it("rejects malformed webhook payloads at the parse boundary", () => {
    assert.equal(parseStripeWebhookEvent("{bad json").ok, false);
    assert.equal(parseStripeWebhookEvent([]).ok, false);
    assert.equal(parseStripeWebhookEvent({ type: "invoice.paid" }).ok, false);
    assert.equal(parseStripeWebhookEvent({ id: "evt_1" }).ok, false);
    assert.equal(
      parseStripeWebhookEvent({ id: "evt_1", type: "invoice.paid", created: -1 }).ok,
      false,
    );
  });
});
