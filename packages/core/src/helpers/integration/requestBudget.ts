import { expect, type APIResponse } from '@playwright/test';
import {
  REQUEST_COST_HEADER,
  REQUEST_COST_TABLES_HEADER,
  parseRequestCost,
  sortRequestCostTables,
  type RequestCost,
} from '@open-mercato/shared/lib/db/requestCostFormat';

export type { RequestCost } from '@open-mercato/shared/lib/db/requestCostFormat';

/**
 * Reads of `encryption_maps`, the encryption-policy lookups. They are budgeted apart from every
 * other statement because their count varies by one between identical requests: each flush in
 * a request clears the request's policy memo, so how often a policy is re-read depends on timing.
 */
export const ENCRYPTION_POLICY_TABLE = 'encryption_maps';

export type RequestBudget = {
  /** Every statement except encryption-policy reads; exact, so one added query fails the budget. */
  statements: number;
  /** Encryption-policy reads; the highest count observed, since it varies by one between runs. */
  encryptionPolicyReads: number;
  containers: number;
  /** `information_schema` / `pg_catalog` statements; 0 unless a known probe is still being removed. */
  schemaProbes?: number;
};

export type MeasuredRequestCost = {
  /** Every statement except encryption-policy reads. */
  statements: number;
  encryptionPolicyReads: number;
  containers: number;
  schemaProbes: number;
  /** Statements by table of the cheapest run. */
  byTable: Record<string, number>;
};

/**
 * Thrown when the server did not report a request cost: it was not started with
 * `OM_INTEGRATION_TEST`, so a budget cannot be checked. Specs skip on it instead of failing.
 */
export class RequestCostUnavailableError extends Error {
  constructor(label: string) {
    super(`[internal] ${label}: the response carries no ${REQUEST_COST_HEADER} header (server not in integration mode)`);
  }
}

export function readRequestCost(response: APIResponse): RequestCost | null {
  const headers = response.headers();
  return parseRequestCost(headers[REQUEST_COST_HEADER], headers[REQUEST_COST_TABLES_HEADER]);
}

function splitPolicyReads(cost: RequestCost) {
  const encryptionPolicyReads = cost.byTable[ENCRYPTION_POLICY_TABLE] ?? 0;
  return { statements: cost.statements - encryptionPolicyReads, encryptionPolicyReads };
}

/**
 * Send a request once to warm caches, then `runs` more times, and keep the cheapest value of each
 * measure. A real regression costs the same on every run, while a cache that happens to expire
 * mid-test costs extra on only one, so the minimum keeps the budget stable without hiding regressions.
 */
export async function measureRequest(
  label: string,
  send: () => Promise<APIResponse>,
  options: { runs?: number } = {},
): Promise<MeasuredRequestCost> {
  const runs = options.runs ?? 3;
  let cheapest: MeasuredRequestCost | null = null;
  for (let attempt = 0; attempt <= runs; attempt += 1) {
    const response = await send();
    expect(response.ok(), `${label}: HTTP ${response.status()}`).toBeTruthy();
    const cost = readRequestCost(response);
    if (!cost) throw new RequestCostUnavailableError(label);
    if (attempt === 0) continue;
    const split = splitPolicyReads(cost);
    if (!cheapest) {
      cheapest = { ...split, containers: cost.containers, schemaProbes: cost.schemaProbes, byTable: cost.byTable };
      continue;
    }
    if (split.statements < cheapest.statements) {
      cheapest.statements = split.statements;
      cheapest.byTable = cost.byTable;
    }
    cheapest.encryptionPolicyReads = Math.min(cheapest.encryptionPolicyReads, split.encryptionPolicyReads);
    cheapest.containers = Math.min(cheapest.containers, cost.containers);
    cheapest.schemaProbes = Math.min(cheapest.schemaProbes, cost.schemaProbes);
  }
  return cheapest as MeasuredRequestCost;
}

function describeTables(cost: MeasuredRequestCost, limit = 15): string {
  return sortRequestCostTables(cost.byTable)
    .slice(0, limit)
    .map(([table, count]) => `    ${String(count).padStart(3)} × ${table}`)
    .join('\n');
}

/** Fail with the measured cost and its busiest tables when a request goes over its budget. */
export function expectWithinBudget(label: string, cost: MeasuredRequestCost, budget: RequestBudget): void {
  const schemaProbeBudget = budget.schemaProbes ?? 0;
  const summary = [
    `${label}: ${cost.statements} statements (budget ${budget.statements}) + ${cost.encryptionPolicyReads} encryption-policy reads (budget ${budget.encryptionPolicyReads}), ${cost.containers} containers (budget ${budget.containers}), ${cost.schemaProbes} schema probes (budget ${schemaProbeBudget})`,
    '  Statements by table:',
    describeTables(cost),
    '  Lower the budget when an improvement lands; raise it only on purpose, in a reviewed diff.',
  ].join('\n');
  expect(cost.statements, summary).toBeLessThanOrEqual(budget.statements);
  expect(cost.encryptionPolicyReads, summary).toBeLessThanOrEqual(budget.encryptionPolicyReads);
  expect(cost.containers, summary).toBeLessThanOrEqual(budget.containers);
  expect(cost.schemaProbes, summary).toBeLessThanOrEqual(schemaProbeBudget);
}
