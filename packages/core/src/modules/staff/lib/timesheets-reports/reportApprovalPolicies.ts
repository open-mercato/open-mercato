/**
 * EP-41 — the report approval / lock policy provider.
 *
 * The policy layer sits ON TOP of the ACL check, it does not replace it. The
 * close and unlock routes still require `staff.timesheets.lock` and
 * `staff.timesheets.reports.unlock` respectively, unconditionally and before
 * anything here runs; a policy can only add a reason to refuse. That is enforced
 * structurally: `canClose` / `canUnlock` return a refusal or nothing, never a
 * grant, so there is no shape in which a policy can open a door the ACL closed.
 *
 * The built-in `staff.time_tracking.report_approval.acl_only` refuses nothing,
 * which is exactly the ACL-only gate the module shipped with.
 */

import { extensionPoints } from '@open-mercato/core/modules/staff/extension-points'
import { createStrategyRegistry, BUILT_IN_STRATEGY_PRIORITY } from '../time-tracking/registries/registry'
import { runStrategy } from '../time-tracking/registries/invoke'
import { hasResolverScope, type ScopedResolverContext } from '../time-tracking/registries/scope'

export type ReportApprovalContext = ScopedResolverContext & {
  reportId: string
  actorUserId: string | null
  /** The features the ACL gate already resolved for the actor. */
  actorFeatures: readonly string[]
  status: string
  reason?: string | null
}

export type ReportApprovalRefusal = {
  /** Machine-readable, surfaced in the response body as `code`. */
  code: string
  /** i18n key the route translates; never a user-facing literal. */
  messageKey: string
}

/** `null` — and `undefined` — mean "no objection", never "allowed". */
export type ReportApprovalVerdict = ReportApprovalRefusal | null | undefined

export type ReportApprovalPolicy = {
  id: string
  priority?: number
  canClose?(ctx: ReportApprovalContext): ReportApprovalVerdict | Promise<ReportApprovalVerdict>
  canUnlock?(ctx: ReportApprovalContext): ReportApprovalVerdict | Promise<ReportApprovalVerdict>
  onClosed?(ctx: ReportApprovalContext): void | Promise<void>
}

export const REPORT_APPROVAL_POLICY_REGISTRY_ID = extensionPoints.hosts.reportApprovalPolicyRegistry.spotId

export const BUILT_IN_REPORT_APPROVAL_POLICY_ID = 'staff.time_tracking.report_approval.acl_only'

const registry = createStrategyRegistry<ReportApprovalPolicy>(REPORT_APPROVAL_POLICY_REGISTRY_ID)

export function registerReportApprovalPolicy(policy: ReportApprovalPolicy): () => void {
  return registry.register(policy)
}

export function listReportApprovalPolicies(): ReportApprovalPolicy[] {
  return registry.list()
}

export function getReportApprovalPolicy(id: string | null | undefined): ReportApprovalPolicy | null {
  return registry.get(id)
}

registry.registerBuiltIn({
  id: BUILT_IN_REPORT_APPROVAL_POLICY_ID,
  priority: BUILT_IN_STRATEGY_PRIORITY,
})

function applicablePolicies(ctx: ReportApprovalContext): ReportApprovalPolicy[] {
  const scoped = hasResolverScope(ctx)
  return registry
    .list()
    .filter((policy) => scoped || policy.id === BUILT_IN_REPORT_APPROVAL_POLICY_ID)
}

/**
 * These two are the only registry call sites that do NOT fall back to the built-in
 * when a policy throws, and the asymmetry is deliberate: they are gates, and the
 * built-in grants (it declares no `canClose`/`canUnlock` at all, because the ACL
 * check in the routes runs first and unconditionally). Falling back would turn a
 * broken policy into permission. A thrower refuses instead, which is the same answer
 * the policy would have given if it could not satisfy itself.
 */
function refusalOnFailure(): ReportApprovalRefusal {
  return { code: 'approval_policy_unavailable', messageKey: 'staff.errors.forbidden' }
}

function evaluatePolicyVerdict(
  ctx: ReportApprovalContext,
  read: (policy: ReportApprovalPolicy) => ReportApprovalVerdict | Promise<ReportApprovalVerdict>,
): ReportApprovalRefusal | null {
  for (const policy of applicablePolicies(ctx)) {
    const verdict = runStrategy(
      REPORT_APPROVAL_POLICY_REGISTRY_ID,
      policy.id,
      () => read(policy),
      () => refusalOnFailure(),
    )
    if (verdict && 'then' in verdict) {
      // Synchronous callers cannot wait for a decision.
      void verdict.catch(() => undefined)
      return refusalOnFailure()
    }
    if (verdict) return verdict
  }
  return null
}

/** The first refusal wins; every policy must agree before a close proceeds. */
export function evaluateReportClosePolicies(ctx: ReportApprovalContext): ReportApprovalRefusal | null {
  return evaluatePolicyVerdict(ctx, (policy) => policy.canClose?.(ctx))
}

export function evaluateReportUnlockPolicies(ctx: ReportApprovalContext): ReportApprovalRefusal | null {
  return evaluatePolicyVerdict(ctx, (policy) => policy.canUnlock?.(ctx))
}

/** Command-side gate evaluated against the current, locked report. */
export async function evaluateReportTransition(
  ctx: ReportApprovalContext,
  action: 'close' | 'unlock',
): Promise<ReportApprovalRefusal | null> {
  for (const policy of applicablePolicies(ctx)) {
    const verdict = await Promise.resolve(runStrategy(
      REPORT_APPROVAL_POLICY_REGISTRY_ID,
      policy.id,
      () => action === 'close' ? policy.canClose?.(ctx) : policy.canUnlock?.(ctx),
      refusalOnFailure,
    )).catch(refusalOnFailure)
    if (verdict) return verdict
  }
  return null
}

export type ReportApprovalNotificationFailure = {
  policyId: string
  error: unknown
}

/**
 * Fired after a close has committed. A throwing hook cannot unwind a freeze that
 * already happened, so failures are collected and handed back for the caller to
 * log — the same trade the export route makes with its audit row.
 */
export async function notifyReportClosed(
  ctx: ReportApprovalContext,
): Promise<ReportApprovalNotificationFailure[]> {
  const failures: ReportApprovalNotificationFailure[] = []
  for (const policy of applicablePolicies(ctx)) {
    if (!policy.onClosed) continue
    try {
      await policy.onClosed(ctx)
    } catch (error) {
      failures.push({ policyId: policy.id, error })
    }
  }
  return failures
}
