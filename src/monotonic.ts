import {
  verifyStripeWebhookSignature,
  type SignatureRejectionReason,
} from "./signature.js";

export type CreditGrantMode = "add" | "replace";
export type SubscriptionCreditMode = "none" | "add" | "replace" | "replace_on_plan_change";
export type LedgerEntryType =
  | "grant"
  | "period_reset"
  | "debit"
  | "refund"
  | "subscription_adjustment";

export type StripeEventOutcome =
  | "applied"
  | "tombstoned_unrelated"
  | "tombstoned_subscription"
  | "stale_event"
  | "unmapped_plan"
  | "unhandled_event";

export interface PlanSpec {
  readonly id: string;
  readonly includedCredits: number;
}

export interface WorkspaceBillingRecord {
  readonly workspaceId: string;
  readonly planId: string;
  readonly creditBalance: number;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly lastStripeEventCreated: number;
  readonly lastStripeEventId: string | null;
  readonly canceledSubscriptionIds: readonly string[];
  readonly updatedAt: string;
}

export interface SubscriptionTombstoneRecord {
  readonly workspaceId: string;
  readonly subscriptionId: string;
  readonly canceledEventId: string;
  readonly canceledEventCreated: number;
  readonly reason: string;
  readonly tombstonedAt: string;
}

export interface ProcessedStripeEventRecord {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly eventType: string;
  readonly eventCreated: number;
  readonly outcome: StripeEventOutcome;
  readonly processedAt: string;
}

export interface CreditLedgerEntry {
  readonly seq: number;
  readonly workspaceId: string;
  readonly idempotencyKey: string;
  readonly entryType: LedgerEntryType;
  readonly delta: number;
  readonly balanceAfter: number;
  readonly requestedAmount: number;
  readonly creditMode: "add" | "replace" | "deduct";
  readonly reason: string;
  readonly stripeEventId: string | null;
  readonly originalUsageRef: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface LedgerConservationReport {
  readonly workspaceId: string;
  readonly exists: boolean;
  readonly balanced: boolean;
  readonly creditBalance: number;
  readonly ledgerSum: number;
  readonly entryCount: number;
  readonly discrepancies: readonly string[];
}

export interface NormalizedStripeEvent {
  readonly id: string;
  readonly type: string;
  readonly created: number;
  readonly workspaceId: string | null;
  readonly customerId: string | null;
  readonly subscriptionId: string | null;
  readonly subscriptionStatus: string | null;
  readonly priceId: string | null;
  readonly metadataPlanId: string | null;
}

export type ParseStripeEventResult =
  | { readonly ok: true; readonly event: NormalizedStripeEvent }
  | {
      readonly ok: false;
      readonly error: "invalid_json" | "invalid_event_shape" | "missing_event_id" | "missing_event_type" | "invalid_created_timestamp";
      readonly detail: string;
    };

export interface ProvisionWorkspaceInput {
  readonly workspaceId: string;
  readonly planId?: string;
  readonly initialCredits?: number;
}

export interface StoreApplyEventInput {
  readonly workspaceId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly eventCreated: number;
  readonly planId: string | null;
  readonly subscriptionId: string | null;
  readonly customerId: string | null;
  readonly subscriptionStatus: string | null;
  readonly creditMode: SubscriptionCreditMode;
  readonly creditAmount: number;
  readonly freePlanId: string;
}

export type ApplyStripeEventResult =
  | {
      readonly status: "applied";
      readonly applied: true;
      readonly workspaceId: string;
      readonly eventId: string;
      readonly planId: string;
      readonly previousPlanId: string;
      readonly creditBalance: number;
      readonly creditDelta: number;
      readonly subscriptionId: string | null;
      readonly watermark: number;
    }
  | {
      readonly status: "tombstoned_unrelated";
      readonly applied: true;
      readonly workspaceId: string;
      readonly eventId: string;
      readonly tombstonedSubscriptionId: string;
      readonly activeSubscriptionId: string | null;
      readonly planId: string;
      readonly creditBalance: number;
    }
  | {
      readonly status: "duplicate_event";
      readonly applied: false;
      readonly workspaceId: string;
      readonly eventId: string;
      readonly originalOutcome: StripeEventOutcome;
    }
  | {
      readonly status: "tombstoned_subscription";
      readonly applied: false;
      readonly workspaceId: string;
      readonly eventId: string;
      readonly subscriptionId: string;
    }
  | {
      readonly status: "stale_event";
      readonly applied: false;
      readonly workspaceId: string;
      readonly eventId: string;
      readonly eventCreated: number;
      readonly lastEventCreated: number;
    }
  | {
      readonly status: "workspace_not_found";
      readonly applied: false;
      readonly workspaceId: string;
      readonly eventId: string;
    }
  | {
      readonly status: "unmapped_plan";
      readonly applied: false;
      readonly workspaceId: string;
      readonly eventId: string;
    }
  | {
      readonly status: "unhandled_event";
      readonly applied: false;
      readonly workspaceId: string;
      readonly eventId: string;
      readonly eventType: string;
    };

export interface DeductCreditsInput {
  readonly workspaceId: string;
  readonly amount: number;
  readonly usageRef: string;
  readonly reason?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface GrantCreditsInput {
  readonly workspaceId: string;
  readonly amount: number;
  readonly grantRef: string;
  readonly mode?: CreditGrantMode;
  readonly reason?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RefundCreditsInput {
  readonly workspaceId: string;
  readonly amount: number;
  readonly refundRef: string;
  readonly originalUsageRef?: string;
  readonly reason?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type CreditMutationResult =
  | {
      readonly status: "applied";
      readonly applied: true;
      readonly workspaceId: string;
      readonly idempotencyKey: string;
      readonly delta: number;
      readonly balanceAfter: number;
      readonly ledgerSeq: number;
    }
  | {
      readonly status: "duplicate";
      readonly applied: false;
      readonly workspaceId: string;
      readonly idempotencyKey: string;
      readonly delta: number;
      readonly balanceAfter: number;
      readonly ledgerSeq: number;
    }
  | {
      readonly status: "idempotency_conflict";
      readonly applied: false;
      readonly workspaceId: string;
      readonly idempotencyKey: string;
      readonly balanceAfter: number;
      readonly detail: string;
    }
  | {
      readonly status: "insufficient_credits";
      readonly applied: false;
      readonly workspaceId: string;
      readonly idempotencyKey: string;
      readonly requestedAmount: number;
      readonly balanceAvailable: number;
    }
  | {
      readonly status: "refund_exceeds_debit";
      readonly applied: false;
      readonly workspaceId: string;
      readonly idempotencyKey: string;
      readonly originalUsageRef: string;
      readonly requestedAmount: number;
      readonly refundableRemaining: number;
    }
  | {
      readonly status: "original_debit_not_found";
      readonly applied: false;
      readonly workspaceId: string;
      readonly idempotencyKey: string;
      readonly originalUsageRef: string;
    }
  | {
      readonly status: "workspace_not_found";
      readonly applied: false;
      readonly workspaceId: string;
      readonly idempotencyKey: string;
    }
  | {
      readonly status: "invalid_input";
      readonly applied: false;
      readonly workspaceId: string;
      readonly idempotencyKey: string;
      readonly detail: string;
    };

export type ProcessWebhookResult =
  | ApplyStripeEventResult
  | {
      readonly status: "invalid_signature";
      readonly applied: false;
      readonly reason: SignatureRejectionReason;
    }
  | {
      readonly status: "invalid_payload";
      readonly applied: false;
      readonly error: string;
      readonly detail: string;
    }
  | {
      readonly status: "missing_workspace";
      readonly applied: false;
      readonly eventId: string;
    };

export interface BillingStore {
  provisionWorkspace(input: ProvisionWorkspaceInput): Promise<WorkspaceBillingRecord>;
  getWorkspace(workspaceId: string): Promise<WorkspaceBillingRecord | null>;
  getLedger(workspaceId: string): Promise<readonly CreditLedgerEntry[]>;
  getTombstones(workspaceId: string): Promise<readonly SubscriptionTombstoneRecord[]>;
  getProcessedEvent(eventId: string): Promise<ProcessedStripeEventRecord | null>;
  applySubscriptionEvent(input: StoreApplyEventInput): Promise<ApplyStripeEventResult>;
  deductCredits(input: DeductCreditsInput): Promise<CreditMutationResult>;
  grantCredits(input: GrantCreditsInput): Promise<CreditMutationResult>;
  refundCredits(input: RefundCreditsInput): Promise<CreditMutationResult>;
  verifyLedgerConservation(workspaceId: string): Promise<LedgerConservationReport>;
}

const CANCELED_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set([
  "canceled",
  "unpaid",
  "incomplete_expired",
]);

const ACTIVE_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set([
  "checkout.session.completed",
  "invoice.paid",
  "customer.subscription.created",
  "customer.subscription.updated",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readFirstPriceId(container: unknown): string | null {
  if (!isRecord(container)) return null;
  const data = container["data"];
  if (!Array.isArray(data) || data.length === 0) return null;
  const firstItem = data[0];
  if (!isRecord(firstItem)) return null;
  const price = firstItem["price"];
  if (!isRecord(price)) return null;
  return readTrimmedString(price["id"]);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Parses and normalizes a raw Stripe webhook payload (JSON string or parsed object)
 * into a validated `NormalizedStripeEvent` at the system boundary.
 */
export function parseStripeWebhookEvent(raw: unknown): ParseStripeEventResult {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw);
    } catch (err) {
      const detail = err instanceof Error ? err.message : "Malformed JSON payload";
      return { ok: false, error: "invalid_json", detail };
    }
  }

  if (!isRecord(candidate)) {
    return {
      ok: false,
      error: "invalid_event_shape",
      detail: "Stripe event payload must be a JSON object",
    };
  }

  const id = readTrimmedString(candidate["id"]);
  if (!id) {
    return {
      ok: false,
      error: "missing_event_id",
      detail: "Stripe event requires a non-empty string id",
    };
  }

  const type = readTrimmedString(candidate["type"]);
  if (!type) {
    return {
      ok: false,
      error: "missing_event_type",
      detail: "Stripe event requires a non-empty string type",
    };
  }

  const rawCreated = candidate["created"];
  const created = rawCreated === undefined ? 0 : rawCreated;
  if (!isNonNegativeSafeInt(created)) {
    return {
      ok: false,
      error: "invalid_created_timestamp",
      detail: "Stripe event created timestamp must be a non-negative integer",
    };
  }

  const data = isRecord(candidate["data"]) ? candidate["data"] : null;
  const obj = data && isRecord(data["object"]) ? data["object"] : null;

  const topMeta = obj && isRecord(obj["metadata"]) ? obj["metadata"] : null;
  const subDetails =
    obj && isRecord(obj["subscription_details"]) ? obj["subscription_details"] : null;
  const subMeta =
    subDetails && isRecord(subDetails["metadata"]) ? subDetails["metadata"] : null;

  const workspaceId =
    readTrimmedString(topMeta?.["workspace_id"]) ??
    readTrimmedString(subMeta?.["workspace_id"]) ??
    readTrimmedString(obj?.["client_reference_id"]);

  const metadataPlanId =
    readTrimmedString(topMeta?.["plan_id"]) ?? readTrimmedString(subMeta?.["plan_id"]);

  const priceId =
    readFirstPriceId(obj?.["items"]) ?? readFirstPriceId(obj?.["lines"]);

  const customerId = readTrimmedString(obj?.["customer"]);
  const subscriptionStatus = readTrimmedString(obj?.["status"]);

  const subscriptionId =
    type === "customer.subscription.created" ||
    type === "customer.subscription.updated" ||
    type === "customer.subscription.deleted"
      ? readTrimmedString(obj?.["id"])
      : readTrimmedString(obj?.["subscription"]);

  return {
    ok: true,
    event: {
      id,
      type,
      created,
      workspaceId,
      customerId,
      subscriptionId,
      subscriptionStatus,
      priceId,
      metadataPlanId,
    },
  };
}

export function isCancelTransitionEvent(
  eventType: string,
  subscriptionStatus: string | null,
): boolean {
  if (eventType === "customer.subscription.deleted") return true;
  if (
    eventType === "customer.subscription.updated" &&
    subscriptionStatus !== null &&
    CANCELED_SUBSCRIPTION_STATUSES.has(subscriptionStatus)
  ) {
    return true;
  }
  return false;
}

interface MutableWorkspaceRow {
  workspaceId: string;
  planId: string;
  creditBalance: number;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastStripeEventCreated: number;
  lastStripeEventId: string | null;
  canceledSubscriptionIds: string[];
  updatedAt: string;
}

export interface InMemoryPgBillingStoreOptions {
  /**
   * Optional async yield hook injected inside the row-locked critical section
   * to exercise concurrent interleaving tests against the workspace row lock.
   */
  readonly simulateRowLockYield?: boolean;
  readonly nowIso?: () => string;
}

/**
 * In-memory simulator mirroring `sql/001_monotonic_billing_guards.sql` semantics:
 * per-workspace `FOR UPDATE` async row locks, processed event deduplication,
 * subscription tombstones, monotonic watermarks, and append-only credit ledger.
 */
export class InMemoryPgBillingStore implements BillingStore {
  private readonly workspaces = new Map<string, MutableWorkspaceRow>();
  private readonly processedEvents = new Map<string, ProcessedStripeEventRecord>();
  private readonly tombstones = new Map<string, Map<string, SubscriptionTombstoneRecord>>();
  private readonly ledgerByWorkspace = new Map<string, CreditLedgerEntry[]>();
  private readonly ledgerKeyIndex = new Map<string, Map<string, CreditLedgerEntry>>();
  private readonly rowLocks = new Map<string, Promise<void>>();
  private readonly simulateRowLockYield: boolean;
  private readonly nowIso: () => string;
  private nextLedgerSeq = 1;

  constructor(opts: InMemoryPgBillingStoreOptions = {}) {
    this.simulateRowLockYield = opts.simulateRowLockYield ?? false;
    this.nowIso = opts.nowIso ?? (() => new Date().toISOString());
  }

  private async withWorkspaceRowLock<T>(
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.rowLocks.get(workspaceId) ?? Promise.resolve();
    let releaseLock!: () => void;
    const next = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const chained = previous.then(() => next);
    this.rowLocks.set(workspaceId, chained);

    await previous;
    try {
      return await fn();
    } finally {
      releaseLock();
      if (this.rowLocks.get(workspaceId) === chained) {
        this.rowLocks.delete(workspaceId);
      }
    }
  }

  private async maybeYield(): Promise<void> {
    if (this.simulateRowLockYield) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  private snapshotWorkspace(row: MutableWorkspaceRow): WorkspaceBillingRecord {
    return Object.freeze({
      workspaceId: row.workspaceId,
      planId: row.planId,
      creditBalance: row.creditBalance,
      stripeCustomerId: row.stripeCustomerId,
      stripeSubscriptionId: row.stripeSubscriptionId,
      lastStripeEventCreated: row.lastStripeEventCreated,
      lastStripeEventId: row.lastStripeEventId,
      canceledSubscriptionIds: Object.freeze([...row.canceledSubscriptionIds]),
      updatedAt: row.updatedAt,
    });
  }

  private appendLedgerEntry(params: {
    readonly workspaceId: string;
    readonly idempotencyKey: string;
    readonly entryType: LedgerEntryType;
    readonly delta: number;
    readonly balanceAfter: number;
    readonly requestedAmount: number;
    readonly creditMode: "add" | "replace" | "deduct";
    readonly reason: string;
    readonly stripeEventId: string | null;
    readonly originalUsageRef: string | null;
    readonly metadata: Readonly<Record<string, unknown>>;
  }): CreditLedgerEntry {
    const entry: CreditLedgerEntry = Object.freeze({
      seq: this.nextLedgerSeq,
      workspaceId: params.workspaceId,
      idempotencyKey: params.idempotencyKey,
      entryType: params.entryType,
      delta: params.delta,
      balanceAfter: params.balanceAfter,
      requestedAmount: params.requestedAmount,
      creditMode: params.creditMode,
      reason: params.reason,
      stripeEventId: params.stripeEventId,
      originalUsageRef: params.originalUsageRef,
      metadata: Object.freeze({ ...params.metadata }),
      createdAt: this.nowIso(),
    });
    this.nextLedgerSeq += 1;

    let list = this.ledgerByWorkspace.get(params.workspaceId);
    if (!list) {
      list = [];
      this.ledgerByWorkspace.set(params.workspaceId, list);
    }
    list.push(entry);

    let keyIndex = this.ledgerKeyIndex.get(params.workspaceId);
    if (!keyIndex) {
      keyIndex = new Map<string, CreditLedgerEntry>();
      this.ledgerKeyIndex.set(params.workspaceId, keyIndex);
    }
    keyIndex.set(params.idempotencyKey, entry);

    return entry;
  }

  private recordProcessedEvent(params: {
    readonly eventId: string;
    readonly workspaceId: string;
    readonly eventType: string;
    readonly eventCreated: number;
    readonly outcome: StripeEventOutcome;
  }): void {
    this.processedEvents.set(
      params.eventId,
      Object.freeze({
        eventId: params.eventId,
        workspaceId: params.workspaceId,
        eventType: params.eventType,
        eventCreated: params.eventCreated,
        outcome: params.outcome,
        processedAt: this.nowIso(),
      }),
    );
  }

  private hasTombstone(ws: MutableWorkspaceRow, subscriptionId: string): boolean {
    if (ws.canceledSubscriptionIds.includes(subscriptionId)) {
      return true;
    }
    return this.tombstones.get(ws.workspaceId)?.has(subscriptionId) ?? false;
  }

  private addTombstone(
    ws: MutableWorkspaceRow,
    subscriptionId: string,
    eventId: string,
    eventCreated: number,
    reason: string,
  ): void {
    let wsTombstones = this.tombstones.get(ws.workspaceId);
    if (!wsTombstones) {
      wsTombstones = new Map<string, SubscriptionTombstoneRecord>();
      this.tombstones.set(ws.workspaceId, wsTombstones);
    }
    if (!wsTombstones.has(subscriptionId)) {
      wsTombstones.set(
        subscriptionId,
        Object.freeze({
          workspaceId: ws.workspaceId,
          subscriptionId,
          canceledEventId: eventId,
          canceledEventCreated: eventCreated,
          reason,
          tombstonedAt: this.nowIso(),
        }),
      );
    }
    if (!ws.canceledSubscriptionIds.includes(subscriptionId)) {
      ws.canceledSubscriptionIds.push(subscriptionId);
    }
  }

  async provisionWorkspace(
    input: ProvisionWorkspaceInput,
  ): Promise<WorkspaceBillingRecord> {
    const workspaceId = input.workspaceId.trim();
    if (!workspaceId) {
      throw new Error("workspaceId must be non-empty");
    }
    const planId = (input.planId ?? "free").trim();
    if (!planId) {
      throw new Error("planId must be non-empty");
    }
    const initialCredits = input.initialCredits ?? 0;
    if (!isNonNegativeSafeInt(initialCredits)) {
      throw new Error("initialCredits must be a non-negative safe integer");
    }

    return this.withWorkspaceRowLock(workspaceId, async () => {
      let ws = this.workspaces.get(workspaceId);
      if (!ws) {
        ws = {
          workspaceId,
          planId,
          creditBalance: 0,
          stripeCustomerId: null,
          stripeSubscriptionId: null,
          lastStripeEventCreated: 0,
          lastStripeEventId: null,
          canceledSubscriptionIds: [],
          updatedAt: this.nowIso(),
        };
        this.workspaces.set(workspaceId, ws);
      }

      const provisionKey = `provision:${workspaceId}`;
      const existingProvision = this.ledgerKeyIndex.get(workspaceId)?.get(provisionKey);
      if (initialCredits > 0 && !existingProvision) {
        ws.creditBalance += initialCredits;
        ws.updatedAt = this.nowIso();
        this.appendLedgerEntry({
          workspaceId,
          idempotencyKey: provisionKey,
          entryType: "grant",
          delta: initialCredits,
          balanceAfter: ws.creditBalance,
          requestedAmount: initialCredits,
          creditMode: "add",
          reason: "initial_provision",
          stripeEventId: null,
          originalUsageRef: null,
          metadata: {},
        });
      }

      return this.snapshotWorkspace(ws);
    });
  }

  async getWorkspace(workspaceId: string): Promise<WorkspaceBillingRecord | null> {
    const ws = this.workspaces.get(workspaceId.trim());
    return ws ? this.snapshotWorkspace(ws) : null;
  }

  async getLedger(workspaceId: string): Promise<readonly CreditLedgerEntry[]> {
    const entries = this.ledgerByWorkspace.get(workspaceId.trim()) ?? [];
    return Object.freeze([...entries]);
  }

  async getTombstones(workspaceId: string): Promise<readonly SubscriptionTombstoneRecord[]> {
    const map = this.tombstones.get(workspaceId.trim());
    return Object.freeze(map ? Array.from(map.values()) : []);
  }

  async getProcessedEvent(eventId: string): Promise<ProcessedStripeEventRecord | null> {
    return this.processedEvents.get(eventId.trim()) ?? null;
  }

  async applySubscriptionEvent(
    input: StoreApplyEventInput,
  ): Promise<ApplyStripeEventResult> {
    const workspaceId = input.workspaceId.trim();
    const eventId = input.eventId.trim();
    const eventType = input.eventType.trim();

    return this.withWorkspaceRowLock(workspaceId, async () => {
      const ws = this.workspaces.get(workspaceId);
      if (!ws) {
        return {
          status: "workspace_not_found",
          applied: false,
          workspaceId,
          eventId,
        };
      }

      await this.maybeYield();

      const existing = this.processedEvents.get(eventId);
      if (existing) {
        return {
          status: "duplicate_event",
          applied: false,
          workspaceId,
          eventId,
          originalOutcome: existing.outcome,
        };
      }

      const subId = input.subscriptionId?.trim() || null;
      const customerId = input.customerId?.trim() || null;
      const planId = input.planId?.trim() || null;
      const freePlanId = input.freePlanId.trim() || "free";

      if (isCancelTransitionEvent(eventType, input.subscriptionStatus)) {
        if (subId !== null) {
          this.addTombstone(
            ws,
            subId,
            eventId,
            input.eventCreated,
            input.subscriptionStatus ?? eventType,
          );
        }

        const ownsActive =
          subId === null ||
          ws.stripeSubscriptionId === null ||
          ws.stripeSubscriptionId === subId;

        if (!ownsActive && subId !== null) {
          ws.updatedAt = this.nowIso();
          this.recordProcessedEvent({
            eventId,
            workspaceId,
            eventType,
            eventCreated: input.eventCreated,
            outcome: "tombstoned_unrelated",
          });
          return {
            status: "tombstoned_unrelated",
            applied: true,
            workspaceId,
            eventId,
            tombstonedSubscriptionId: subId,
            activeSubscriptionId: ws.stripeSubscriptionId,
            planId: ws.planId,
            creditBalance: ws.creditBalance,
          };
        }

        const previousPlanId = ws.planId;
        let delta = 0;
        let nextBalance = ws.creditBalance;
        if (input.creditMode === "replace") {
          nextBalance = input.creditAmount;
          delta = nextBalance - ws.creditBalance;
        }

        const nextWatermark = Math.max(ws.lastStripeEventCreated, input.eventCreated);
        ws.planId = freePlanId;
        ws.stripeSubscriptionId = null;
        ws.creditBalance = nextBalance;
        ws.lastStripeEventCreated = nextWatermark;
        ws.lastStripeEventId = eventId;
        ws.updatedAt = this.nowIso();

        if (input.creditMode === "replace") {
          this.appendLedgerEntry({
            workspaceId,
            idempotencyKey: `stripe:${eventId}`,
            entryType: "subscription_adjustment",
            delta,
            balanceAfter: nextBalance,
            requestedAmount: input.creditAmount,
            creditMode: "replace",
            reason: eventType,
            stripeEventId: eventId,
            originalUsageRef: null,
            metadata: {},
          });
        }

        this.recordProcessedEvent({
          eventId,
          workspaceId,
          eventType,
          eventCreated: input.eventCreated,
          outcome: "applied",
        });

        return {
          status: "applied",
          applied: true,
          workspaceId,
          eventId,
          planId: freePlanId,
          previousPlanId,
          creditBalance: nextBalance,
          creditDelta: delta,
          subscriptionId: null,
          watermark: nextWatermark,
        };
      }

      if (ACTIVE_LIFECYCLE_EVENTS.has(eventType)) {
        if (planId === null) {
          this.recordProcessedEvent({
            eventId,
            workspaceId,
            eventType,
            eventCreated: input.eventCreated,
            outcome: "unmapped_plan",
          });
          return {
            status: "unmapped_plan",
            applied: false,
            workspaceId,
            eventId,
          };
        }

        if (subId !== null && this.hasTombstone(ws, subId)) {
          this.recordProcessedEvent({
            eventId,
            workspaceId,
            eventType,
            eventCreated: input.eventCreated,
            outcome: "tombstoned_subscription",
          });
          return {
            status: "tombstoned_subscription",
            applied: false,
            workspaceId,
            eventId,
            subscriptionId: subId,
          };
        }

        if (
          input.eventCreated > 0 &&
          ws.lastStripeEventCreated > 0 &&
          input.eventCreated < ws.lastStripeEventCreated
        ) {
          this.recordProcessedEvent({
            eventId,
            workspaceId,
            eventType,
            eventCreated: input.eventCreated,
            outcome: "stale_event",
          });
          return {
            status: "stale_event",
            applied: false,
            workspaceId,
            eventId,
            eventCreated: input.eventCreated,
            lastEventCreated: ws.lastStripeEventCreated,
          };
        }

        const previousPlanId = ws.planId;
        const planChanged = previousPlanId !== planId;
        const shouldReplace =
          input.creditMode === "replace" ||
          (input.creditMode === "replace_on_plan_change" && planChanged);
        const shouldAdd = input.creditMode === "add" && input.creditAmount > 0;

        let nextBalance = ws.creditBalance;
        let delta = 0;

        if (shouldAdd) {
          nextBalance = ws.creditBalance + input.creditAmount;
          delta = input.creditAmount;
        } else if (shouldReplace) {
          nextBalance = input.creditAmount;
          delta = nextBalance - ws.creditBalance;
        }

        const nextWatermark = Math.max(ws.lastStripeEventCreated, input.eventCreated);
        ws.planId = planId;
        if (customerId !== null) ws.stripeCustomerId = customerId;
        if (subId !== null) ws.stripeSubscriptionId = subId;
        ws.creditBalance = nextBalance;
        ws.lastStripeEventCreated = nextWatermark;
        ws.lastStripeEventId = eventId;
        ws.updatedAt = this.nowIso();

        if (shouldAdd || shouldReplace) {
          this.appendLedgerEntry({
            workspaceId,
            idempotencyKey: `stripe:${eventId}`,
            entryType: shouldAdd ? "grant" : "period_reset",
            delta,
            balanceAfter: nextBalance,
            requestedAmount: input.creditAmount,
            creditMode: shouldAdd ? "add" : "replace",
            reason: eventType,
            stripeEventId: eventId,
            originalUsageRef: null,
            metadata: {},
          });
        }

        this.recordProcessedEvent({
          eventId,
          workspaceId,
          eventType,
          eventCreated: input.eventCreated,
          outcome: "applied",
        });

        return {
          status: "applied",
          applied: true,
          workspaceId,
          eventId,
          planId,
          previousPlanId,
          creditBalance: nextBalance,
          creditDelta: delta,
          subscriptionId: ws.stripeSubscriptionId,
          watermark: nextWatermark,
        };
      }

      this.recordProcessedEvent({
        eventId,
        workspaceId,
        eventType,
        eventCreated: input.eventCreated,
        outcome: "unhandled_event",
      });

      return {
        status: "unhandled_event",
        applied: false,
        workspaceId,
        eventId,
        eventType,
      };
    });
  }

  async deductCredits(input: DeductCreditsInput): Promise<CreditMutationResult> {
    const workspaceId = input.workspaceId.trim();
    const usageRef = input.usageRef.trim();

    if (!workspaceId || !usageRef || !isPositiveSafeInt(input.amount)) {
      return {
        status: "invalid_input",
        applied: false,
        workspaceId,
        idempotencyKey: usageRef,
        detail: "workspaceId, usageRef, and positive integer amount are required",
      };
    }

    return this.withWorkspaceRowLock(workspaceId, async () => {
      const ws = this.workspaces.get(workspaceId);
      if (!ws) {
        return {
          status: "workspace_not_found",
          applied: false,
          workspaceId,
          idempotencyKey: usageRef,
        };
      }

      const balanceSnapshot = ws.creditBalance;
      await this.maybeYield();

      const existing = this.ledgerKeyIndex.get(workspaceId)?.get(usageRef);
      if (existing) {
        if (existing.entryType === "debit" && existing.requestedAmount === input.amount) {
          return {
            status: "duplicate",
            applied: false,
            workspaceId,
            idempotencyKey: usageRef,
            delta: existing.delta,
            balanceAfter: ws.creditBalance,
            ledgerSeq: existing.seq,
          };
        }
        return {
          status: "idempotency_conflict",
          applied: false,
          workspaceId,
          idempotencyKey: usageRef,
          balanceAfter: ws.creditBalance,
          detail: `idempotency key ${usageRef} already bound to ${existing.entryType}(${existing.requestedAmount})`,
        };
      }

      if (balanceSnapshot < input.amount) {
        return {
          status: "insufficient_credits",
          applied: false,
          workspaceId,
          idempotencyKey: usageRef,
          requestedAmount: input.amount,
          balanceAvailable: balanceSnapshot,
        };
      }

      const nextBalance = balanceSnapshot - input.amount;
      ws.creditBalance = nextBalance;
      ws.updatedAt = this.nowIso();

      const entry = this.appendLedgerEntry({
        workspaceId,
        idempotencyKey: usageRef,
        entryType: "debit",
        delta: -input.amount,
        balanceAfter: nextBalance,
        requestedAmount: input.amount,
        creditMode: "deduct",
        reason: input.reason ?? "usage_debit",
        stripeEventId: null,
        originalUsageRef: null,
        metadata: input.metadata ?? {},
      });

      return {
        status: "applied",
        applied: true,
        workspaceId,
        idempotencyKey: usageRef,
        delta: -input.amount,
        balanceAfter: nextBalance,
        ledgerSeq: entry.seq,
      };
    });
  }

  async grantCredits(input: GrantCreditsInput): Promise<CreditMutationResult> {
    const workspaceId = input.workspaceId.trim();
    const grantRef = input.grantRef.trim();
    const mode: CreditGrantMode = input.mode ?? "add";

    const validAmount =
      mode === "add" ? isPositiveSafeInt(input.amount) : isNonNegativeSafeInt(input.amount);
    if (!workspaceId || !grantRef || !validAmount) {
      return {
        status: "invalid_input",
        applied: false,
        workspaceId,
        idempotencyKey: grantRef,
        detail:
          mode === "add"
            ? "workspaceId, grantRef, and positive integer amount are required for add mode"
            : "workspaceId, grantRef, and non-negative integer amount are required for replace mode",
      };
    }

    return this.withWorkspaceRowLock(workspaceId, async () => {
      const ws = this.workspaces.get(workspaceId);
      if (!ws) {
        return {
          status: "workspace_not_found",
          applied: false,
          workspaceId,
          idempotencyKey: grantRef,
        };
      }

      await this.maybeYield();

      const existing = this.ledgerKeyIndex.get(workspaceId)?.get(grantRef);
      if (existing) {
        if (existing.creditMode === mode && existing.requestedAmount === input.amount) {
          return {
            status: "duplicate",
            applied: false,
            workspaceId,
            idempotencyKey: grantRef,
            delta: existing.delta,
            balanceAfter: ws.creditBalance,
            ledgerSeq: existing.seq,
          };
        }
        return {
          status: "idempotency_conflict",
          applied: false,
          workspaceId,
          idempotencyKey: grantRef,
          balanceAfter: ws.creditBalance,
          detail: `idempotency key ${grantRef} already bound to ${existing.creditMode}(${existing.requestedAmount})`,
        };
      }

      const nextBalance =
        mode === "add" ? ws.creditBalance + input.amount : input.amount;
      const delta = nextBalance - ws.creditBalance;
      const entryType: LedgerEntryType = mode === "replace" ? "period_reset" : "grant";

      ws.creditBalance = nextBalance;
      ws.updatedAt = this.nowIso();

      const entry = this.appendLedgerEntry({
        workspaceId,
        idempotencyKey: grantRef,
        entryType,
        delta,
        balanceAfter: nextBalance,
        requestedAmount: input.amount,
        creditMode: mode,
        reason: input.reason ?? "credit_grant",
        stripeEventId: null,
        originalUsageRef: null,
        metadata: input.metadata ?? {},
      });

      return {
        status: "applied",
        applied: true,
        workspaceId,
        idempotencyKey: grantRef,
        delta,
        balanceAfter: nextBalance,
        ledgerSeq: entry.seq,
      };
    });
  }

  async refundCredits(input: RefundCreditsInput): Promise<CreditMutationResult> {
    const workspaceId = input.workspaceId.trim();
    const refundRef = input.refundRef.trim();
    const originalUsageRef = input.originalUsageRef?.trim() || null;

    if (!workspaceId || !refundRef || !isPositiveSafeInt(input.amount)) {
      return {
        status: "invalid_input",
        applied: false,
        workspaceId,
        idempotencyKey: refundRef,
        detail: "workspaceId, refundRef, and positive integer amount are required",
      };
    }

    return this.withWorkspaceRowLock(workspaceId, async () => {
      const ws = this.workspaces.get(workspaceId);
      if (!ws) {
        return {
          status: "workspace_not_found",
          applied: false,
          workspaceId,
          idempotencyKey: refundRef,
        };
      }

      await this.maybeYield();

      const existing = this.ledgerKeyIndex.get(workspaceId)?.get(refundRef);
      if (existing) {
        if (
          existing.entryType === "refund" &&
          existing.requestedAmount === input.amount &&
          existing.originalUsageRef === originalUsageRef
        ) {
          return {
            status: "duplicate",
            applied: false,
            workspaceId,
            idempotencyKey: refundRef,
            delta: existing.delta,
            balanceAfter: ws.creditBalance,
            ledgerSeq: existing.seq,
          };
        }
        return {
          status: "idempotency_conflict",
          applied: false,
          workspaceId,
          idempotencyKey: refundRef,
          balanceAfter: ws.creditBalance,
          detail: `idempotency key ${refundRef} already bound to ${existing.entryType}(${existing.requestedAmount})`,
        };
      }

      if (originalUsageRef !== null) {
        const originalDebit = this.ledgerKeyIndex.get(workspaceId)?.get(originalUsageRef);
        if (!originalDebit || originalDebit.entryType !== "debit") {
          return {
            status: "original_debit_not_found",
            applied: false,
            workspaceId,
            idempotencyKey: refundRef,
            originalUsageRef,
          };
        }

        const ledger = this.ledgerByWorkspace.get(workspaceId) ?? [];
        let alreadyRefunded = 0;
        for (const row of ledger) {
          if (row.entryType === "refund" && row.originalUsageRef === originalUsageRef) {
            alreadyRefunded += row.delta;
          }
        }

        const refundableRemaining = originalDebit.requestedAmount - alreadyRefunded;
        if (input.amount > refundableRemaining) {
          return {
            status: "refund_exceeds_debit",
            applied: false,
            workspaceId,
            idempotencyKey: refundRef,
            originalUsageRef,
            requestedAmount: input.amount,
            refundableRemaining,
          };
        }
      }

      const nextBalance = ws.creditBalance + input.amount;
      ws.creditBalance = nextBalance;
      ws.updatedAt = this.nowIso();

      const entry = this.appendLedgerEntry({
        workspaceId,
        idempotencyKey: refundRef,
        entryType: "refund",
        delta: input.amount,
        balanceAfter: nextBalance,
        requestedAmount: input.amount,
        creditMode: "add",
        reason: input.reason ?? "credit_refund",
        stripeEventId: null,
        originalUsageRef,
        metadata: input.metadata ?? {},
      });

      return {
        status: "applied",
        applied: true,
        workspaceId,
        idempotencyKey: refundRef,
        delta: input.amount,
        balanceAfter: nextBalance,
        ledgerSeq: entry.seq,
      };
    });
  }

  async verifyLedgerConservation(
    workspaceId: string,
  ): Promise<LedgerConservationReport> {
    const cleanId = workspaceId.trim();
    const ws = this.workspaces.get(cleanId);
    if (!ws) {
      return {
        workspaceId: cleanId,
        exists: false,
        balanced: false,
        creditBalance: 0,
        ledgerSum: 0,
        entryCount: 0,
        discrepancies: ["workspace_not_found"],
      };
    }

    const entries = this.ledgerByWorkspace.get(cleanId) ?? [];
    const discrepancies: string[] = [];
    let runningBalance = 0;
    let previousSeq = 0;

    for (const entry of entries) {
      if (entry.seq <= previousSeq) {
        discrepancies.push(`non-monotonic ledger seq ${entry.seq} after ${previousSeq}`);
      }
      previousSeq = entry.seq;
      runningBalance += entry.delta;
      if (runningBalance < 0) {
        discrepancies.push(`negative running balance ${runningBalance} at seq ${entry.seq}`);
      }
      if (runningBalance !== entry.balanceAfter) {
        discrepancies.push(
          `running balance ${runningBalance} does not match balanceAfter ${entry.balanceAfter} at seq ${entry.seq}`,
        );
      }
    }

    if (runningBalance !== ws.creditBalance) {
      discrepancies.push(
        `ledger sum ${runningBalance} does not match workspace creditBalance ${ws.creditBalance}`,
      );
    }

    return {
      workspaceId: cleanId,
      exists: true,
      balanced: discrepancies.length === 0,
      creditBalance: ws.creditBalance,
      ledgerSum: runningBalance,
      entryCount: entries.length,
      discrepancies,
    };
  }
}

export interface SqlQueryExecutor {
  query<Row extends Record<string, unknown>>(
    sql: string,
    params: readonly unknown[],
  ): Promise<{ readonly rows: readonly Row[] }>;
}

function readPgNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return 0;
}

function readPgStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const item of value) {
    if (typeof item === "string") items.push(item);
  }
  return items;
}

function isStripeEventOutcome(value: string): value is StripeEventOutcome {
  return (
    value === "applied" ||
    value === "tombstoned_unrelated" ||
    value === "tombstoned_subscription" ||
    value === "stale_event" ||
    value === "unmapped_plan" ||
    value === "unhandled_event"
  );
}

/**
 * Zero-dependency PostgreSQL adapter delegating mutations to the RPCs defined in
 * `sql/001_monotonic_billing_guards.sql`. Works with `pg`, `postgres`, Neon, or any
 * client implementing `SqlQueryExecutor`.
 */
export class PostgresRpcBillingStore implements BillingStore {
  constructor(private readonly db: SqlQueryExecutor) {}

  async provisionWorkspace(
    input: ProvisionWorkspaceInput,
  ): Promise<WorkspaceBillingRecord> {
    const res = await this.db.query<Record<string, unknown>>(
      "select * from public.provision_billing_workspace($1, $2, $3)",
      [input.workspaceId, input.planId ?? "free", input.initialCredits ?? 0],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("provision_billing_workspace returned no rows");
    }
    return this.mapWorkspaceRow(row);
  }

  async getWorkspace(workspaceId: string): Promise<WorkspaceBillingRecord | null> {
    const res = await this.db.query<Record<string, unknown>>(
      "select * from public.billing_workspaces where workspace_id = $1",
      [workspaceId],
    );
    const row = res.rows[0];
    return row ? this.mapWorkspaceRow(row) : null;
  }

  async getLedger(workspaceId: string): Promise<readonly CreditLedgerEntry[]> {
    const res = await this.db.query<Record<string, unknown>>(
      "select * from public.billing_credit_ledger where workspace_id = $1 order by seq asc",
      [workspaceId],
    );
    return res.rows.map((row) => ({
      seq: readPgNumber(row["seq"]),
      workspaceId: String(row["workspace_id"] ?? workspaceId),
      idempotencyKey: String(row["idempotency_key"] ?? ""),
      entryType: this.parseEntryType(String(row["entry_type"] ?? "grant")),
      delta: readPgNumber(row["delta"]),
      balanceAfter: readPgNumber(row["balance_after"]),
      requestedAmount: readPgNumber(row["requested_amount"]),
      creditMode: this.parseCreditMode(String(row["credit_mode"] ?? "add")),
      reason: String(row["reason"] ?? ""),
      stripeEventId: readTrimmedString(row["stripe_event_id"]),
      originalUsageRef: readTrimmedString(row["original_usage_ref"]),
      metadata: isRecord(row["metadata"]) ? row["metadata"] : {},
      createdAt: String(row["created_at"] ?? ""),
    }));
  }

  async getTombstones(workspaceId: string): Promise<readonly SubscriptionTombstoneRecord[]> {
    const res = await this.db.query<Record<string, unknown>>(
      "select * from public.billing_subscription_tombstones where workspace_id = $1 order by tombstoned_at asc",
      [workspaceId],
    );
    return res.rows.map((row) => ({
      workspaceId: String(row["workspace_id"] ?? workspaceId),
      subscriptionId: String(row["subscription_id"] ?? ""),
      canceledEventId: String(row["canceled_event_id"] ?? ""),
      canceledEventCreated: readPgNumber(row["canceled_event_created"]),
      reason: String(row["reason"] ?? ""),
      tombstonedAt: String(row["tombstoned_at"] ?? ""),
    }));
  }

  async getProcessedEvent(eventId: string): Promise<ProcessedStripeEventRecord | null> {
    const res = await this.db.query<Record<string, unknown>>(
      "select * from public.billing_processed_events where event_id = $1",
      [eventId],
    );
    const row = res.rows[0];
    if (!row) return null;
    const rawOutcome = String(row["outcome"] ?? "unhandled_event");
    return {
      eventId: String(row["event_id"] ?? eventId),
      workspaceId: String(row["workspace_id"] ?? ""),
      eventType: String(row["event_type"] ?? ""),
      eventCreated: readPgNumber(row["event_created"]),
      outcome: isStripeEventOutcome(rawOutcome) ? rawOutcome : "unhandled_event",
      processedAt: String(row["processed_at"] ?? ""),
    };
  }

  async applySubscriptionEvent(
    input: StoreApplyEventInput,
  ): Promise<ApplyStripeEventResult> {
    const res = await this.db.query<Record<string, unknown>>(
      "select * from public.apply_stripe_subscription_event($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
      [
        input.workspaceId,
        input.eventId,
        input.eventType,
        input.eventCreated,
        input.planId,
        input.subscriptionId,
        input.customerId,
        input.subscriptionStatus,
        input.creditMode,
        input.creditAmount,
        input.freePlanId,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("apply_stripe_subscription_event returned no rows");
    }

    const status = String(row["status"] ?? "");
    switch (status) {
      case "applied":
        return {
          status: "applied",
          applied: true,
          workspaceId: String(row["workspace_id"] ?? input.workspaceId),
          eventId: String(row["event_id"] ?? input.eventId),
          planId: String(row["plan_id"] ?? input.freePlanId),
          previousPlanId: String(row["previous_plan_id"] ?? input.freePlanId),
          creditBalance: readPgNumber(row["credit_balance"]),
          creditDelta: readPgNumber(row["credit_delta"]),
          subscriptionId: readTrimmedString(row["subscription_id"]),
          watermark: readPgNumber(row["watermark"]),
        };
      case "tombstoned_unrelated":
        return {
          status: "tombstoned_unrelated",
          applied: true,
          workspaceId: String(row["workspace_id"] ?? input.workspaceId),
          eventId: String(row["event_id"] ?? input.eventId),
          tombstonedSubscriptionId: input.subscriptionId ?? "",
          activeSubscriptionId: readTrimmedString(row["subscription_id"]),
          planId: String(row["plan_id"] ?? input.freePlanId),
          creditBalance: readPgNumber(row["credit_balance"]),
        };
      case "duplicate_event": {
        const rawOrig = String(row["original_outcome"] ?? "applied");
        return {
          status: "duplicate_event",
          applied: false,
          workspaceId: String(row["workspace_id"] ?? input.workspaceId),
          eventId: String(row["event_id"] ?? input.eventId),
          originalOutcome: isStripeEventOutcome(rawOrig) ? rawOrig : "applied",
        };
      }
      case "tombstoned_subscription":
        return {
          status: "tombstoned_subscription",
          applied: false,
          workspaceId: String(row["workspace_id"] ?? input.workspaceId),
          eventId: String(row["event_id"] ?? input.eventId),
          subscriptionId: input.subscriptionId ?? "",
        };
      case "stale_event":
        return {
          status: "stale_event",
          applied: false,
          workspaceId: String(row["workspace_id"] ?? input.workspaceId),
          eventId: String(row["event_id"] ?? input.eventId),
          eventCreated: input.eventCreated,
          lastEventCreated: readPgNumber(row["watermark"]),
        };
      case "workspace_not_found":
        return {
          status: "workspace_not_found",
          applied: false,
          workspaceId: input.workspaceId,
          eventId: input.eventId,
        };
      case "unmapped_plan":
        return {
          status: "unmapped_plan",
          applied: false,
          workspaceId: input.workspaceId,
          eventId: input.eventId,
        };
      default:
        return {
          status: "unhandled_event",
          applied: false,
          workspaceId: input.workspaceId,
          eventId: input.eventId,
          eventType: input.eventType,
        };
    }
  }

  async deductCredits(input: DeductCreditsInput): Promise<CreditMutationResult> {
    const res = await this.db.query<Record<string, unknown>>(
      "select * from public.deduct_workspace_credits($1, $2, $3, $4, $5::jsonb)",
      [
        input.workspaceId,
        input.amount,
        input.usageRef,
        input.reason ?? "usage_debit",
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    return this.mapCreditRow(res.rows[0], input.workspaceId, input.usageRef, input.amount);
  }

  async grantCredits(input: GrantCreditsInput): Promise<CreditMutationResult> {
    const res = await this.db.query<Record<string, unknown>>(
      "select * from public.grant_workspace_credits($1, $2, $3, $4, $5, $6::jsonb)",
      [
        input.workspaceId,
        input.amount,
        input.grantRef,
        input.mode ?? "add",
        input.reason ?? "credit_grant",
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    return this.mapCreditRow(res.rows[0], input.workspaceId, input.grantRef, input.amount);
  }

  async refundCredits(input: RefundCreditsInput): Promise<CreditMutationResult> {
    const res = await this.db.query<Record<string, unknown>>(
      "select * from public.refund_workspace_credits($1, $2, $3, $4, $5, $6::jsonb)",
      [
        input.workspaceId,
        input.amount,
        input.refundRef,
        input.originalUsageRef ?? null,
        input.reason ?? "credit_refund",
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    return this.mapCreditRow(
      res.rows[0],
      input.workspaceId,
      input.refundRef,
      input.amount,
      input.originalUsageRef,
    );
  }

  async verifyLedgerConservation(
    workspaceId: string,
  ): Promise<LedgerConservationReport> {
    const ws = await this.getWorkspace(workspaceId);
    if (!ws) {
      return {
        workspaceId,
        exists: false,
        balanced: false,
        creditBalance: 0,
        ledgerSum: 0,
        entryCount: 0,
        discrepancies: ["workspace_not_found"],
      };
    }
    const ledger = await this.getLedger(workspaceId);
    let running = 0;
    const discrepancies: string[] = [];
    for (const entry of ledger) {
      running += entry.delta;
      if (running !== entry.balanceAfter) {
        discrepancies.push(`seq ${entry.seq}: running ${running} != balanceAfter ${entry.balanceAfter}`);
      }
    }
    if (running !== ws.creditBalance) {
      discrepancies.push(`ledgerSum ${running} != creditBalance ${ws.creditBalance}`);
    }
    return {
      workspaceId,
      exists: true,
      balanced: discrepancies.length === 0,
      creditBalance: ws.creditBalance,
      ledgerSum: running,
      entryCount: ledger.length,
      discrepancies,
    };
  }

  private mapWorkspaceRow(row: Record<string, unknown>): WorkspaceBillingRecord {
    return {
      workspaceId: String(row["workspace_id"] ?? ""),
      planId: String(row["plan_id"] ?? "free"),
      creditBalance: readPgNumber(row["credit_balance"]),
      stripeCustomerId: readTrimmedString(row["stripe_customer_id"]),
      stripeSubscriptionId: readTrimmedString(row["stripe_subscription_id"]),
      lastStripeEventCreated: readPgNumber(row["last_stripe_event_created"]),
      lastStripeEventId: readTrimmedString(row["last_stripe_event_id"]),
      canceledSubscriptionIds: readPgStringArray(row["canceled_subscription_ids"]),
      updatedAt: String(row["updated_at"] ?? ""),
    };
  }

  private parseEntryType(raw: string): LedgerEntryType {
    switch (raw) {
      case "grant":
      case "period_reset":
      case "debit":
      case "refund":
      case "subscription_adjustment":
        return raw;
      default:
        return "grant";
    }
  }

  private parseCreditMode(raw: string): "add" | "replace" | "deduct" {
    switch (raw) {
      case "add":
      case "replace":
      case "deduct":
        return raw;
      default:
        return "add";
    }
  }

  private mapCreditRow(
    row: Record<string, unknown> | undefined,
    workspaceId: string,
    idempotencyKey: string,
    requestedAmount: number,
    originalUsageRef?: string,
  ): CreditMutationResult {
    if (!row) {
      throw new Error("Credit RPC returned no rows");
    }
    const status = String(row["status"] ?? "");
    const balanceAfter = readPgNumber(row["balance_after"]);
    const delta = readPgNumber(row["delta"]);
    const ledgerSeq = readPgNumber(row["ledger_seq"]);

    switch (status) {
      case "applied":
        return {
          status: "applied",
          applied: true,
          workspaceId,
          idempotencyKey,
          delta,
          balanceAfter,
          ledgerSeq,
        };
      case "duplicate":
        return {
          status: "duplicate",
          applied: false,
          workspaceId,
          idempotencyKey,
          delta,
          balanceAfter,
          ledgerSeq,
        };
      case "idempotency_conflict":
        return {
          status: "idempotency_conflict",
          applied: false,
          workspaceId,
          idempotencyKey,
          balanceAfter,
          detail: "idempotency key reused with conflicting parameters",
        };
      case "insufficient_credits":
        return {
          status: "insufficient_credits",
          applied: false,
          workspaceId,
          idempotencyKey,
          requestedAmount,
          balanceAvailable: balanceAfter,
        };
      case "refund_exceeds_debit":
        return {
          status: "refund_exceeds_debit",
          applied: false,
          workspaceId,
          idempotencyKey,
          originalUsageRef: originalUsageRef ?? "",
          requestedAmount,
          refundableRemaining: 0,
        };
      case "original_debit_not_found":
        return {
          status: "original_debit_not_found",
          applied: false,
          workspaceId,
          idempotencyKey,
          originalUsageRef: originalUsageRef ?? "",
        };
      case "workspace_not_found":
        return {
          status: "workspace_not_found",
          applied: false,
          workspaceId,
          idempotencyKey,
        };
      default:
        return {
          status: "invalid_input",
          applied: false,
          workspaceId,
          idempotencyKey,
          detail: "invalid arguments passed to credit RPC",
        };
    }
  }
}

export interface BillingGuardEngineConfig {
  readonly store: BillingStore;
  readonly plans: Readonly<Record<string, PlanSpec>>;
  readonly priceToPlan?: Readonly<Record<string, string>>;
  readonly freePlanId?: string;
  readonly webhookSecret?: string | readonly string[];
  readonly signatureToleranceSec?: number;
}

/**
 * Coordinates Stripe HMAC verification, boundary event normalization, price-first
 * plan resolution, monotonic subscription transitions, and atomic credit ledger RPCs.
 */
export class BillingGuardEngine {
  private readonly store: BillingStore;
  private readonly plans: Readonly<Record<string, PlanSpec>>;
  private readonly priceToPlan: Readonly<Record<string, string>>;
  private readonly freePlanId: string;
  private readonly webhookSecret: string | readonly string[] | undefined;
  private readonly signatureToleranceSec: number | undefined;

  constructor(config: BillingGuardEngineConfig) {
    this.store = config.store;
    this.plans = config.plans;
    this.priceToPlan = config.priceToPlan ?? {};
    this.freePlanId = config.freePlanId ?? "free";
    this.webhookSecret = config.webhookSecret;
    this.signatureToleranceSec = config.signatureToleranceSec;
  }

  private resolvePlan(event: NormalizedStripeEvent): PlanSpec | null {
    // Resolve authoritative Stripe price ID before checkout metadata to prevent stale metadata drift.
    if (event.priceId !== null) {
      const mappedPlanId = this.priceToPlan[event.priceId];
      if (mappedPlanId !== undefined) {
        const spec = this.plans[mappedPlanId];
        if (spec) return spec;
      }
    }
    if (event.metadataPlanId !== null && event.metadataPlanId !== this.freePlanId) {
      const spec = this.plans[event.metadataPlanId];
      if (spec) return spec;
    }
    return null;
  }

  async provisionWorkspace(
    input: ProvisionWorkspaceInput,
  ): Promise<WorkspaceBillingRecord> {
    const planId = input.planId ?? this.freePlanId;
    const plan = this.plans[planId];
    const initialCredits = input.initialCredits ?? plan?.includedCredits ?? 0;
    return this.store.provisionWorkspace({
      workspaceId: input.workspaceId,
      planId,
      initialCredits,
    });
  }

  async handleVerifiedWebhook(opts: {
    readonly rawBody: string;
    readonly signatureHeader: string | null | undefined;
    readonly nowSec?: number;
    readonly webhookSecret?: string | readonly string[];
    readonly toleranceSec?: number;
  }): Promise<ProcessWebhookResult> {
    const secret = opts.webhookSecret ?? this.webhookSecret;
    if (!secret) {
      return {
        status: "invalid_signature",
        applied: false,
        reason: "missing_secret",
      };
    }

    const verifyOpts = {
      rawBody: opts.rawBody,
      signatureHeader: opts.signatureHeader,
      webhookSecret: secret,
      ...(opts.toleranceSec !== undefined
        ? { toleranceSec: opts.toleranceSec }
        : this.signatureToleranceSec !== undefined
          ? { toleranceSec: this.signatureToleranceSec }
          : {}),
      ...(opts.nowSec !== undefined ? { nowSec: opts.nowSec } : {}),
    };

    const sig = verifyStripeWebhookSignature(verifyOpts);
    if (!sig.ok) {
      return {
        status: "invalid_signature",
        applied: false,
        reason: sig.reason,
      };
    }

    return this.processStripeEvent(opts.rawBody);
  }

  async processStripeEvent(rawEvent: unknown): Promise<ProcessWebhookResult> {
    const parsed = parseStripeWebhookEvent(rawEvent);
    if (!parsed.ok) {
      return {
        status: "invalid_payload",
        applied: false,
        error: parsed.error,
        detail: parsed.detail,
      };
    }

    const event = parsed.event;
    if (event.workspaceId === null) {
      return {
        status: "missing_workspace",
        applied: false,
        eventId: event.id,
      };
    }

    const freePlan = this.plans[this.freePlanId];
    const freeCredits = freePlan?.includedCredits ?? 0;

    if (isCancelTransitionEvent(event.type, event.subscriptionStatus)) {
      return this.store.applySubscriptionEvent({
        workspaceId: event.workspaceId,
        eventId: event.id,
        eventType: event.type,
        eventCreated: event.created,
        planId: this.freePlanId,
        subscriptionId: event.subscriptionId,
        customerId: event.customerId,
        subscriptionStatus: event.subscriptionStatus,
        creditMode: "replace",
        creditAmount: freeCredits,
        freePlanId: this.freePlanId,
      });
    }

    if (ACTIVE_LIFECYCLE_EVENTS.has(event.type)) {
      const resolvedPlan = this.resolvePlan(event);
      if (resolvedPlan === null) {
        return this.store.applySubscriptionEvent({
          workspaceId: event.workspaceId,
          eventId: event.id,
          eventType: event.type,
          eventCreated: event.created,
          planId: null,
          subscriptionId: event.subscriptionId,
          customerId: event.customerId,
          subscriptionStatus: event.subscriptionStatus,
          creditMode: "none",
          creditAmount: 0,
          freePlanId: this.freePlanId,
        });
      }

      const creditMode: SubscriptionCreditMode =
        event.type === "invoice.paid" || event.type === "checkout.session.completed"
          ? "replace"
          : "replace_on_plan_change";

      return this.store.applySubscriptionEvent({
        workspaceId: event.workspaceId,
        eventId: event.id,
        eventType: event.type,
        eventCreated: event.created,
        planId: resolvedPlan.id,
        subscriptionId: event.subscriptionId,
        customerId: event.customerId,
        subscriptionStatus: event.subscriptionStatus,
        creditMode,
        creditAmount: resolvedPlan.includedCredits,
        freePlanId: this.freePlanId,
      });
    }

    return this.store.applySubscriptionEvent({
      workspaceId: event.workspaceId,
      eventId: event.id,
      eventType: event.type,
      eventCreated: event.created,
      planId: null,
      subscriptionId: event.subscriptionId,
      customerId: event.customerId,
      subscriptionStatus: event.subscriptionStatus,
      creditMode: "none",
      creditAmount: 0,
      freePlanId: this.freePlanId,
    });
  }

  deductCredits(input: DeductCreditsInput): Promise<CreditMutationResult> {
    return this.store.deductCredits(input);
  }

  grantCredits(input: GrantCreditsInput): Promise<CreditMutationResult> {
    return this.store.grantCredits(input);
  }

  refundCredits(input: RefundCreditsInput): Promise<CreditMutationResult> {
    return this.store.refundCredits(input);
  }

  getWorkspace(workspaceId: string): Promise<WorkspaceBillingRecord | null> {
    return this.store.getWorkspace(workspaceId);
  }

  getLedger(workspaceId: string): Promise<readonly CreditLedgerEntry[]> {
    return this.store.getLedger(workspaceId);
  }

  getTombstones(workspaceId: string): Promise<readonly SubscriptionTombstoneRecord[]> {
    return this.store.getTombstones(workspaceId);
  }

  reconcileWorkspace(workspaceId: string): Promise<LedgerConservationReport> {
    return this.store.verifyLedgerConservation(workspaceId);
  }
}
