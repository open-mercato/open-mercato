import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('messages').child({ component: 'outbound-policy' })

export type OutboundPolicyRecipientRole = 'to' | 'cc' | 'bcc' | 'target'

export type OutboundPolicyRecipient = {
  destination: string
  role: OutboundPolicyRecipientRole
  inputIndex?: number
  personId?: string | null
}

export type OutboundPolicyReasonCode =
  | 'SUPPRESSED_GLOBAL'
  | 'SUPPRESSED_CHANNEL'
  | 'POLICY_UNAVAILABLE'
  | 'RECIPIENT_UNRESOLVED'
  | 'ALLOWED'

export type OutboundPolicyDecisionRef = {
  policyId: string
  resourceKind: string
  resourceId: string
  updatedAt: string | null
}

export type OutboundPolicyRecipientDecision = {
  role: OutboundPolicyRecipientRole
  inputIndex: number
  reasonCode: Exclude<OutboundPolicyReasonCode, 'ALLOWED'>
}

export type OutboundPolicyObjectRef = {
  entityModule: string
  entityType: string
  entityId: string
}

export type OutboundPolicyContext = {
  version: 1
  channel?: string
  personId?: string | null
  personIds?: string[]
  objects?: OutboundPolicyObjectRef[]
  recipients?: Array<{
    role: OutboundPolicyRecipientRole
    inputIndex: number
    personId?: string | null
    destinationSnapshot?: string | null
  }>
}

export type OutboundPolicyContainerLike = {
  resolve: <T = unknown>(name: string) => T
}

export type OutboundPolicyEvaluateInput = {
  tenantId: string
  organizationId: string | null
  messageId?: string | null
  channel?: string
  recipients: OutboundPolicyRecipient[]
  requiredPolicyIds?: string[]
  policyContext?: OutboundPolicyContext | null
  container?: OutboundPolicyContainerLike
}

export type OutboundPolicyDecision = {
  allowed: boolean
  reasonCode: OutboundPolicyReasonCode
  evaluatedAt: string
  decisionRefs: OutboundPolicyDecisionRef[]
  deniedRecipients?: OutboundPolicyRecipientDecision[]
  errorMessage?: string
}

export type OutboundPolicyDefinition = {
  id: string
  evaluate: (input: OutboundPolicyEvaluateInput) => Promise<OutboundPolicyDecision>
}

export const OUTBOUND_POLICY_DENIED_CODE = 'CRM_OUTREACH_DENIED'

const OUTBOUND_POLICY_REGISTRY_SYMBOL = Symbol.for('open-mercato.messages.outbound-policy-registry')

type GlobalWithPolicyRegistry = typeof globalThis & {
  [OUTBOUND_POLICY_REGISTRY_SYMBOL]?: Map<string, OutboundPolicyDefinition>
}

function getRegistry(): Map<string, OutboundPolicyDefinition> {
  const globalObj = globalThis as GlobalWithPolicyRegistry
  if (!globalObj[OUTBOUND_POLICY_REGISTRY_SYMBOL]) {
    globalObj[OUTBOUND_POLICY_REGISTRY_SYMBOL] = new Map<string, OutboundPolicyDefinition>()
  }
  return globalObj[OUTBOUND_POLICY_REGISTRY_SYMBOL]!
}

export function registerOutboundPolicy(policy: OutboundPolicyDefinition): void {
  if (!policy.id || typeof policy.evaluate !== 'function') {
    throw new Error('[internal] Outbound policy registration requires an id and evaluate function')
  }
  getRegistry().set(policy.id, policy)
}

export function unregisterOutboundPolicy(id: string): void {
  getRegistry().delete(id)
}

export function getOutboundPolicy(id: string): OutboundPolicyDefinition | undefined {
  return getRegistry().get(id)
}

export function listOutboundPolicies(): OutboundPolicyDefinition[] {
  return Array.from(getRegistry().values()).sort((a, b) => a.id.localeCompare(b.id))
}

export function hasOutboundPoliciesToEvaluate(requiredPolicyIds?: readonly string[]): boolean {
  return getRegistry().size > 0 || Boolean(requiredPolicyIds?.some((id) => typeof id === 'string' && id.trim().length > 0))
}

const DENY_REASON_PRIORITY: Record<Exclude<OutboundPolicyReasonCode, 'ALLOWED'>, number> = {
  SUPPRESSED_GLOBAL: 4,
  SUPPRESSED_CHANNEL: 3,
  RECIPIENT_UNRESOLVED: 2,
  POLICY_UNAVAILABLE: 1,
}

function pickHigherPriorityReason(
  current: Exclude<OutboundPolicyReasonCode, 'ALLOWED'> | null,
  candidate: Exclude<OutboundPolicyReasonCode, 'ALLOWED'>,
): Exclude<OutboundPolicyReasonCode, 'ALLOWED'> {
  if (!current) return candidate
  return DENY_REASON_PRIORITY[candidate] > DENY_REASON_PRIORITY[current] ? candidate : current
}

export function defaultOutboundDenialMessage(reasonCode: Exclude<OutboundPolicyReasonCode, 'ALLOWED'>): string {
  switch (reasonCode) {
    case 'SUPPRESSED_GLOBAL':
      return 'Recipient is marked Do Not Contact; outbound outreach is suppressed.'
    case 'SUPPRESSED_CHANNEL':
      return 'Recipient is marked Do Not Email; email outreach is suppressed.'
    case 'RECIPIENT_UNRESOLVED':
      return 'Outbound outreach recipient scope could not be resolved.'
    case 'POLICY_UNAVAILABLE':
      return 'Outbound outreach suppression policy is unavailable; delivery blocked.'
  }
}

export function normalizeOutboundRecipients(params: {
  to?: readonly string[] | null
  cc?: readonly string[] | null
  bcc?: readonly string[] | null
}): OutboundPolicyRecipient[] {
  const recipients: OutboundPolicyRecipient[] = []
  const append = (role: 'to' | 'cc' | 'bcc', list: readonly string[] | null | undefined) => {
    if (!Array.isArray(list)) return
    list.forEach((raw, inputIndex) => {
      if (typeof raw !== 'string') return
      const destination = raw.trim().toLowerCase()
      if (!destination) return
      recipients.push({ destination, role, inputIndex })
    })
  }
  append('to', params.to)
  append('cc', params.cc)
  append('bcc', params.bcc)
  return recipients
}

export async function evaluateOutboundPolicies(
  input: OutboundPolicyEvaluateInput,
): Promise<OutboundPolicyDecision> {
  const evaluatedAt = new Date().toISOString()
  const registry = getRegistry()
  const requiredIds = Array.from(
    new Set(
      (input.requiredPolicyIds ?? [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0),
    ),
  )

  for (const requiredId of requiredIds) {
    if (!registry.has(requiredId)) {
      logger.warn('Required outbound policy is not registered; failing closed', {
        policyId: requiredId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        messageId: input.messageId ?? null,
      })
      return {
        allowed: false,
        reasonCode: 'POLICY_UNAVAILABLE',
        evaluatedAt,
        decisionRefs: [],
        deniedRecipients: [{ role: 'target', inputIndex: 0, reasonCode: 'POLICY_UNAVAILABLE' }],
        errorMessage: defaultOutboundDenialMessage('POLICY_UNAVAILABLE'),
      }
    }
  }

  const policyIds = Array.from(new Set([...requiredIds, ...registry.keys()])).sort((a, b) => a.localeCompare(b))
  if (policyIds.length === 0) {
    return {
      allowed: true,
      reasonCode: 'ALLOWED',
      evaluatedAt,
      decisionRefs: [],
    }
  }

  const decisionRefs: OutboundPolicyDecisionRef[] = []
  const deniedRecipients: OutboundPolicyRecipientDecision[] = []
  let denialReason: Exclude<OutboundPolicyReasonCode, 'ALLOWED'> | null = null
  let denialMessage: string | undefined

  for (const policyId of policyIds) {
    const policy = registry.get(policyId)
    if (!policy) continue
    let outcome: OutboundPolicyDecision
    try {
      outcome = await policy.evaluate(input)
    } catch (error) {
      logger.error('Outbound policy evaluation threw; failing closed', {
        err: error,
        policyId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        messageId: input.messageId ?? null,
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'messages',
        code: 'messages.outbound_policy_evaluation_failed',
        attributes: { policyId, tenantId: input.tenantId },
      })
      denialReason = pickHigherPriorityReason(denialReason, 'POLICY_UNAVAILABLE')
      denialMessage = denialMessage ?? defaultOutboundDenialMessage('POLICY_UNAVAILABLE')
      deniedRecipients.push({ role: 'target', inputIndex: 0, reasonCode: 'POLICY_UNAVAILABLE' })
      continue
    }

    if (Array.isArray(outcome.decisionRefs)) {
      decisionRefs.push(...outcome.decisionRefs)
    }
    if (!outcome.allowed) {
      const candidateReason: Exclude<OutboundPolicyReasonCode, 'ALLOWED'> =
        outcome.reasonCode === 'ALLOWED' ? 'POLICY_UNAVAILABLE' : outcome.reasonCode
      const nextReason = pickHigherPriorityReason(denialReason, candidateReason)
      if (nextReason !== denialReason || !denialMessage) {
        denialMessage = outcome.errorMessage ?? defaultOutboundDenialMessage(candidateReason)
      }
      denialReason = nextReason
      if (Array.isArray(outcome.deniedRecipients) && outcome.deniedRecipients.length > 0) {
        deniedRecipients.push(...outcome.deniedRecipients)
      } else {
        deniedRecipients.push({ role: 'target', inputIndex: 0, reasonCode: candidateReason })
      }
    }
  }

  if (denialReason) {
    return {
      allowed: false,
      reasonCode: denialReason,
      evaluatedAt,
      decisionRefs,
      deniedRecipients,
      errorMessage: denialMessage ?? defaultOutboundDenialMessage(denialReason),
    }
  }

  return {
    allowed: true,
    reasonCode: 'ALLOWED',
    evaluatedAt,
    decisionRefs,
  }
}

export class OutboundPolicyDeniedError extends CrudHttpError {
  readonly code = OUTBOUND_POLICY_DENIED_CODE
  readonly decision: OutboundPolicyDecision

  constructor(decision: OutboundPolicyDecision) {
    const reasonCode = decision.reasonCode === 'ALLOWED' ? 'POLICY_UNAVAILABLE' : decision.reasonCode
    const message = decision.errorMessage ?? defaultOutboundDenialMessage(reasonCode)
    const recipients = decision.deniedRecipients ?? []
    super(409, {
      error: message,
      code: OUTBOUND_POLICY_DENIED_CODE,
      reasonCode,
      recipients,
    })
    this.name = 'OutboundPolicyDeniedError'
    this.decision = decision
  }
}

export async function assertOutboundPoliciesAllowed(
  input: OutboundPolicyEvaluateInput,
): Promise<OutboundPolicyDecision> {
  const decision = await evaluateOutboundPolicies(input)
  if (!decision.allowed) {
    throw new OutboundPolicyDeniedError(decision)
  }
  return decision
}

export function isOutboundPolicyDeniedError(error: unknown): error is OutboundPolicyDeniedError {
  return error instanceof OutboundPolicyDeniedError
}

export function getOutboundPolicyErrorResponse(error: unknown): Response | null {
  if (!isOutboundPolicyDeniedError(error)) return null
  return Response.json(error.body, { status: error.status })
}
