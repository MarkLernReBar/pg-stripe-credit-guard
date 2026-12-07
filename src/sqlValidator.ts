import { readFileSync } from "node:fs";

export interface SqlInvariantCheckResult {
  readonly id: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface SqlValidationReport {
  readonly ok: boolean;
  readonly checks: readonly SqlInvariantCheckResult[];
  readonly failedChecks: readonly SqlInvariantCheckResult[];
}

interface ParsedSqlFunction {
  readonly name: string;
  readonly header: string;
  readonly body: string;
  readonly fullText: string;
}

function stripSqlComments(sql: string): string {
  const withoutLineComments = sql.replace(/--[^\n]*/g, "");
  return withoutLineComments.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractSqlFunctions(cleanSql: string): readonly ParsedSqlFunction[] {
  const functions: ParsedSqlFunction[] = [];
  const fnRegex =
    /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\(([\s\S]*?)\)\s*returns[\s\S]*?as\s+\$\$([\s\S]*?)\$\$\s*;/gi;

  let match = fnRegex.exec(cleanSql);
  while (match !== null) {
    const fullText = match[0];
    const name = (match[1] ?? "").toLowerCase();
    const body = match[3] ?? "";
    const asIndex = fullText.search(/\bas\s+\$\$/i);
    const header = asIndex >= 0 ? fullText.slice(0, asIndex) : fullText;
    functions.push({ name, header, body, fullText });
    match = fnRegex.exec(cleanSql);
  }
  return functions;
}

function findFunction(
  functions: readonly ParsedSqlFunction[],
  name: string,
): ParsedSqlFunction | undefined {
  return functions.find((fn) => fn.name === name);
}

/**
 * Statically verifies that a PostgreSQL billing migration enforces row-level locks,
 * `SECURITY DEFINER` search_path pinning, subscription tombstones, monotonic watermarks,
 * event and credit idempotency keys, non-negative balance checks, append-only ledger
 * immutability, and public execute revocation.
 */
export function validateMigrationSql(sql: string): SqlValidationReport {
  const cleanSql = stripSqlComments(sql);
  const functions = extractSqlFunctions(cleanSql);
  const checks: SqlInvariantCheckResult[] = [];

  const requiredTables = [
    "billing_workspaces",
    "billing_subscription_tombstones",
    "billing_processed_events",
    "billing_credit_ledger",
  ] as const;

  const missingTables = requiredTables.filter(
    (table) => !new RegExp(`create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:public\\.)?${table}\\b`, "i").test(cleanSql),
  );
  checks.push({
    id: "required_tables",
    passed: missingTables.length === 0,
    detail:
      missingTables.length === 0
        ? "All 4 billing tables declared"
        : `Missing required tables: ${missingTables.join(", ")}`,
  });

  const requiredWorkspaceColumns = [
    "last_stripe_event_created",
    "last_stripe_event_id",
    "canceled_subscription_ids",
    "credit_balance",
  ] as const;
  const missingWorkspaceCols = requiredWorkspaceColumns.filter(
    (col) => !new RegExp(`\\b${col}\\b`, "i").test(cleanSql),
  );
  checks.push({
    id: "workspace_watermark_and_tombstone_columns",
    passed: missingWorkspaceCols.length === 0,
    detail:
      missingWorkspaceCols.length === 0
        ? "billing_workspaces defines watermark, tombstone, and balance columns"
        : `Missing workspace columns: ${missingWorkspaceCols.join(", ")}`,
  });

  const hasNonNegativeBalanceCheck =
    /credit_balance\s+bigint[^,\n]*check\s*\(\s*credit_balance\s*>=\s*0\s*\)/i.test(
      cleanSql,
    );
  checks.push({
    id: "non_negative_balance_constraint",
    passed: hasNonNegativeBalanceCheck,
    detail: hasNonNegativeBalanceCheck
      ? "credit_balance enforces CHECK (credit_balance >= 0)"
      : "Missing CHECK (credit_balance >= 0) constraint on credit_balance",
  });

  const hasLedgerIdempotencyUnique =
    /unique\s*\(\s*workspace_id\s*,\s*idempotency_key\s*\)/i.test(cleanSql);
  checks.push({
    id: "ledger_idempotency_unique_constraint",
    passed: hasLedgerIdempotencyUnique,
    detail: hasLedgerIdempotencyUnique
      ? "billing_credit_ledger enforces UNIQUE (workspace_id, idempotency_key)"
      : "Missing UNIQUE (workspace_id, idempotency_key) constraint on billing_credit_ledger",
  });

  const hasImmutableLedgerTrigger =
    /create\s+trigger\s+\w+\s+before\s+update\s+or\s+delete\s+on\s+(?:public\.)?billing_credit_ledger\b/i.test(
      cleanSql,
    );
  checks.push({
    id: "ledger_append_only_trigger",
    passed: hasImmutableLedgerTrigger,
    detail: hasImmutableLedgerTrigger
      ? "Append-only trigger blocks UPDATE and DELETE on billing_credit_ledger"
      : "Missing BEFORE UPDATE OR DELETE immutability trigger on billing_credit_ledger",
  });

  const requiredRpcs = [
    "apply_stripe_subscription_event",
    "deduct_workspace_credits",
    "grant_workspace_credits",
    "refund_workspace_credits",
  ] as const;
  const missingRpcs = requiredRpcs.filter((name) => !findFunction(functions, name));
  checks.push({
    id: "required_rpc_functions",
    passed: missingRpcs.length === 0,
    detail:
      missingRpcs.length === 0
        ? "All 4 billing RPC functions defined"
        : `Missing RPC functions: ${missingRpcs.join(", ")}`,
  });

  const securityDefinerFns = functions.filter((fn) =>
    /\bsecurity\s+definer\b/i.test(fn.header),
  );
  const missingSearchPath = securityDefinerFns
    .filter(
      (fn) => !/\bset\s+search_path\s*=\s*pg_catalog\s*,\s*public\b/i.test(fn.header),
    )
    .map((fn) => fn.name);
  checks.push({
    id: "security_definer_search_path",
    passed: securityDefinerFns.length >= requiredRpcs.length && missingSearchPath.length === 0,
    detail:
      securityDefinerFns.length >= requiredRpcs.length && missingSearchPath.length === 0
        ? `All ${securityDefinerFns.length} SECURITY DEFINER functions pin SET search_path = pg_catalog, public`
        : missingSearchPath.length > 0
          ? `SECURITY DEFINER functions missing SET search_path = pg_catalog, public: ${missingSearchPath.join(", ")}`
          : "Expected SECURITY DEFINER on all billing RPC functions",
  });

  const missingRowLock = requiredRpcs.filter((name) => {
    const fn = findFunction(functions, name);
    return !fn || !/\bfor\s+update\b/i.test(fn.body);
  });
  checks.push({
    id: "row_level_for_update_locks",
    passed: missingRowLock.length === 0,
    detail:
      missingRowLock.length === 0
        ? "All mutating RPCs acquire SELECT ... FOR UPDATE row locks"
        : `RPCs missing FOR UPDATE row lock: ${missingRowLock.join(", ")}`,
  });

  const applyFn = findFunction(functions, "apply_stripe_subscription_event");
  const hasEventDedupe =
    applyFn !== undefined &&
    /\bbilling_processed_events\b/i.test(applyFn.body) &&
    /duplicate_event/i.test(applyFn.body);
  checks.push({
    id: "stripe_event_idempotency_guard",
    passed: hasEventDedupe,
    detail: hasEventDedupe
      ? "apply_stripe_subscription_event deduplicates deliveries via billing_processed_events"
      : "apply_stripe_subscription_event missing billing_processed_events deduplication",
  });

  const hasTombstoneGuard =
    applyFn !== undefined &&
    /\bbilling_subscription_tombstones\b/i.test(applyFn.body) &&
    /tombstoned_subscription/i.test(applyFn.body);
  checks.push({
    id: "subscription_tombstone_guard",
    passed: hasTombstoneGuard,
    detail: hasTombstoneGuard
      ? "apply_stripe_subscription_event enforces subscription tombstones"
      : "apply_stripe_subscription_event missing billing_subscription_tombstones guard",
  });

  const hasWatermarkGuard =
    applyFn !== undefined &&
    /p_event_created\s*<\s*v_ws\.last_stripe_event_created/i.test(applyFn.body) &&
    /stale_event/i.test(applyFn.body);
  checks.push({
    id: "monotonic_watermark_guard",
    passed: hasWatermarkGuard,
    detail: hasWatermarkGuard
      ? "apply_stripe_subscription_event rejects stale events where event_created < last_stripe_event_created"
      : "apply_stripe_subscription_event missing monotonic watermark guard",
  });

  const deductFn = findFunction(functions, "deduct_workspace_credits");
  const hasDeductGuard =
    deductFn !== undefined &&
    /idempotency_key/i.test(deductFn.body) &&
    /insufficient_credits/i.test(deductFn.body) &&
    /insert\s+into\s+(?:public\.)?billing_credit_ledger/i.test(deductFn.body);
  checks.push({
    id: "atomic_deduct_idempotency_and_overdraw_guard",
    passed: hasDeductGuard,
    detail: hasDeductGuard
      ? "deduct_workspace_credits checks idempotency_key, refuses insufficient_credits, and writes ledger atomically"
      : "deduct_workspace_credits missing idempotency, insufficient_credits refusal, or ledger insert",
  });

  const grantFn = findFunction(functions, "grant_workspace_credits");
  const hasGrantGuard =
    grantFn !== undefined &&
    /idempotency_key/i.test(grantFn.body) &&
    /insert\s+into\s+(?:public\.)?billing_credit_ledger/i.test(grantFn.body);
  checks.push({
    id: "atomic_grant_idempotency_guard",
    passed: hasGrantGuard,
    detail: hasGrantGuard
      ? "grant_workspace_credits enforces idempotency_key and writes immutable ledger row"
      : "grant_workspace_credits missing idempotency_key check or ledger insert",
  });

  const unrevokedFns = securityDefinerFns
    .filter(
      (fn) =>
        !new RegExp(
          `revoke\\s+all\\s+on\\s+function\\s+(?:public\\.)?${fn.name}\\s*\\([^)]*\\)\\s+from\\s+public\\b`,
          "i",
        ).test(cleanSql),
    )
    .map((fn) => fn.name);
  checks.push({
    id: "public_execute_revoked",
    passed: securityDefinerFns.length > 0 && unrevokedFns.length === 0,
    detail:
      securityDefinerFns.length > 0 && unrevokedFns.length === 0
        ? "All SECURITY DEFINER functions revoke EXECUTE from PUBLIC"
        : `Functions missing REVOKE ALL FROM PUBLIC: ${unrevokedFns.join(", ")}`,
  });

  const failedChecks = checks.filter((c) => !c.passed);
  return {
    ok: failedChecks.length === 0,
    checks,
    failedChecks,
  };
}

/**
 * Reads a PostgreSQL migration SQL file from disk and validates all billing invariants.
 */
export function validateMigrationFile(filePath: string): SqlValidationReport {
  const sql = readFileSync(filePath, "utf8");
  return validateMigrationSql(sql);
}
