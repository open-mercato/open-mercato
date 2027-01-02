import { z } from 'zod'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitOnboardingEvent } from '../events'

export const ONBOARDING_JURISDICTION_RULES_ENV = 'OM_ONBOARDING_JURISDICTION_RULES'

export const DEFAULT_JURISDICTION_BLOCKED_KEY = 'onboarding.errors.jurisdictionBlocked'
export const DEFAULT_JURISDICTION_BLOCKED_MESSAGE = 'We are unable to provide services for this signup.'

export const DEFAULT_JURISDICTION_UNAVAILABLE_KEY = 'onboarding.errors.jurisdictionScreeningUnavailable'
export const DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE =
  'Self-service signup is temporarily unavailable. Please try again later.'

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const CONTROL_CHAR_PATTERN = /[\r\n\0]/

const logger = createLogger('onboarding').child({ component: 'jurisdiction-screening' })

export type JurisdictionScreeningPhase = 'signup' | 'verify'
export type JurisdictionRuleKind = 'domain' | 'tld'
export type JurisdictionDenialReason = 'rule_matched' | 'invalid_configuration' | 'evaluation_error'

export type NormalizedJurisdictionRule = {
  id: string
  kind: JurisdictionRuleKind
  value: string
  message?: string
}

export type ParseJurisdictionRulesResult =
  | { ok: true; rules: NormalizedJurisdictionRule[] }
  | { ok: false; internalCode: string }

export type JurisdictionEvaluationResult =
  | { allowed: true }
  | {
      allowed: false
      status: 403
      reason: 'rule_matched'
      ruleId: string
      matchedDomain: string
      customMessage?: string
    }
  | {
      allowed: false
      status: 503
      reason: 'invalid_configuration' | 'evaluation_error'
      ruleId: null
      matchedDomain: null
      internalCode: string
    }

export type JurisdictionScreeningOutcome =
  | { allowed: true }
  | {
      allowed: false
      status: 403 | 503
      message: string
      headers: Record<string, string>
      reason: JurisdictionDenialReason
      ruleId: string | null
    }

const jurisdictionRuleSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), 'invalid_id'),
  kind: z.enum(['domain', 'tld']),
  value: z.string().trim().min(1).max(253),
  message: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), 'invalid_message')
    .optional(),
}).strict()

function isValidDnsTld(label: string): boolean {
  return label.length >= 2 && DNS_LABEL_PATTERN.test(label) && !/^\d+$/.test(label)
}

function isValidDnsDomain(domain: string): boolean {
  if (domain.length < 3 || domain.length > 253) return false
  if (domain.startsWith('.') || domain.endsWith('.')) return false
  const labels = domain.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (!DNS_LABEL_PATTERN.test(label)) return false
  }
  const tld = labels[labels.length - 1]
  return Boolean(tld && isValidDnsTld(tld))
}

export function extractNormalizedEmailDomain(email: string): string | null {
  if (typeof email !== 'string') return null
  const trimmed = email.trim()
  const atIndex = trimmed.indexOf('@')
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@') || atIndex >= trimmed.length - 1) {
    return null
  }
  const domain = trimmed.slice(atIndex + 1).toLowerCase()
  return isValidDnsDomain(domain) ? domain : null
}

export function parseJurisdictionRules(raw: string | undefined): ParseJurisdictionRulesResult {
  if (raw === undefined || raw.trim() === '') {
    return { ok: true, rules: [] }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, internalCode: 'onboarding.jurisdiction_rules_invalid_json' }
  }

  if (!Array.isArray(parsed)) {
    return { ok: false, internalCode: 'onboarding.jurisdiction_rules_not_array' }
  }

  const normalized: NormalizedJurisdictionRule[] = []
  const seenIds = new Set<string>()

  for (const entry of parsed) {
    const result = jurisdictionRuleSchema.safeParse(entry)
    if (!result.success) {
      return { ok: false, internalCode: 'onboarding.jurisdiction_rules_invalid_rule' }
    }

    const idKey = result.data.id.toLowerCase()
    if (seenIds.has(idKey)) {
      return { ok: false, internalCode: 'onboarding.jurisdiction_rules_duplicate_id' }
    }
    seenIds.add(idKey)

    const normalizedValue = result.data.value.toLowerCase()
    const valueValid =
      result.data.kind === 'domain'
        ? isValidDnsDomain(normalizedValue)
        : !normalizedValue.includes('.') && isValidDnsTld(normalizedValue)
    if (!valueValid) {
      return { ok: false, internalCode: 'onboarding.jurisdiction_rules_invalid_value' }
    }

    normalized.push({
      id: result.data.id,
      kind: result.data.kind,
      value: normalizedValue,
      ...(result.data.message !== undefined ? { message: result.data.message } : {}),
    })
  }

  return { ok: true, rules: normalized }
}

export function evaluateJurisdictionScreening(
  email: string,
  rawConfig: string | undefined = process.env[ONBOARDING_JURISDICTION_RULES_ENV],
): JurisdictionEvaluationResult {
  try {
    const parsed = parseJurisdictionRules(rawConfig)
    if (!parsed.ok) {
      return {
        allowed: false,
        status: 503,
        reason: 'invalid_configuration',
        ruleId: null,
        matchedDomain: null,
        internalCode: parsed.internalCode,
      }
    }

    if (parsed.rules.length === 0) {
      return { allowed: true }
    }

    const domain = extractNormalizedEmailDomain(email)
    if (!domain) {
      return {
        allowed: false,
        status: 503,
        reason: 'evaluation_error',
        ruleId: null,
        matchedDomain: null,
        internalCode: 'onboarding.jurisdiction_screening_invalid_email_domain',
      }
    }

    const labels = domain.split('.')
    const tld = labels[labels.length - 1]

    for (const rule of parsed.rules) {
      if (rule.kind === 'domain') {
        if (domain === rule.value || domain.endsWith(`.${rule.value}`)) {
          return {
            allowed: false,
            status: 403,
            reason: 'rule_matched',
            ruleId: rule.id,
            matchedDomain: domain,
            ...(rule.message !== undefined ? { customMessage: rule.message } : {}),
          }
        }
      } else if (rule.kind === 'tld' && tld === rule.value) {
        return {
          allowed: false,
          status: 403,
          reason: 'rule_matched',
          ruleId: rule.id,
          matchedDomain: domain,
          ...(rule.message !== undefined ? { customMessage: rule.message } : {}),
        }
      }
    }

    return { allowed: true }
  } catch {
    return {
      allowed: false,
      status: 503,
      reason: 'evaluation_error',
      ruleId: null,
      matchedDomain: null,
      internalCode: 'onboarding.jurisdiction_screening_evaluation_error',
    }
  }
}

export const JURISDICTION_NOTICE_DICTIONARY_FAILED_CODE = 'onboarding.jurisdiction_notice_dictionary_failed'

async function resolveEnglishNotice(key: string, fallback: string): Promise<string> {
  try {
    const enDict = await loadDictionary('en')
    const translate = createFallbackTranslator(enDict)
    return translate(key, fallback)
  } catch (err) {
    try {
      logger.error('Failed to load English jurisdiction screening notice', {
        key,
        err,
      })
    } catch {
      // Logging failures must never prevent telemetry reporting or alter the deny decision.
    }
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'onboarding',
        code: JURISDICTION_NOTICE_DICTIONARY_FAILED_CODE,
      })
    } catch {
      // Telemetry failures must never alter the deny decision or English fallback.
    }
    return fallback
  }
}

export async function screenOnboardingJurisdiction(params: {
  email: string
  phase: JurisdictionScreeningPhase
  rawConfig?: string | undefined
}): Promise<JurisdictionScreeningOutcome> {
  const evaluation = evaluateJurisdictionScreening(
    params.email,
    params.rawConfig !== undefined ? params.rawConfig : process.env[ONBOARDING_JURISDICTION_RULES_ENV],
  )

  if (evaluation.allowed) {
    return { allowed: true }
  }

  const timestamp = new Date().toISOString()
  const message =
    evaluation.reason === 'rule_matched'
      ? evaluation.customMessage ?? (await resolveEnglishNotice(DEFAULT_JURISDICTION_BLOCKED_KEY, DEFAULT_JURISDICTION_BLOCKED_MESSAGE))
      : await resolveEnglishNotice(DEFAULT_JURISDICTION_UNAVAILABLE_KEY, DEFAULT_JURISDICTION_UNAVAILABLE_MESSAGE)

  if (evaluation.reason === 'rule_matched') {
    try {
      logger.warn('Onboarding signup blocked by jurisdiction screening', {
        timestamp,
        phase: params.phase,
        reason: evaluation.reason,
        ruleId: evaluation.ruleId,
        matchedDomain: evaluation.matchedDomain,
      })
    } catch {
      // Reporting failures must never authorize provisioning.
    }
  } else {
    try {
      logger.error('Onboarding signup blocked by jurisdiction screening failure', {
        timestamp,
        phase: params.phase,
        reason: evaluation.reason,
        ruleId: null,
        matchedDomain: null,
        code: evaluation.internalCode,
      })
    } catch {
      // Reporting failures must never authorize provisioning.
    }
    try {
      getTelemetryRuntime()?.reportError(new Error(evaluation.internalCode), {
        module: 'onboarding',
        code: evaluation.internalCode,
      })
    } catch {
      // Reporting failures must never authorize provisioning.
    }
  }

  try {
    await emitOnboardingEvent(
      'onboarding.signup.blocked',
      {
        timestamp,
        ...(evaluation.ruleId ? { ruleId: evaluation.ruleId } : {}),
        reason: evaluation.reason,
        phase: params.phase,
      },
      // Pre-tenant public signup event: no tenant or organization exists yet.
      { persistent: true, tenantId: null, organizationId: null },
    )
  } catch (err) {
    try {
      logger.error('Failed to emit onboarding.signup.blocked event', {
        timestamp,
        phase: params.phase,
        reason: evaluation.reason,
        ruleId: evaluation.ruleId,
        err,
      })
    } catch {
      // Reporting failures must never authorize provisioning.
    }
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'onboarding',
        code: 'onboarding.jurisdiction_blocked_event_failed',
      })
    } catch {
      // Reporting failures must never authorize provisioning.
    }
  }

  return {
    allowed: false,
    status: evaluation.status,
    message,
    headers: {
      'Content-Language': 'en',
      'Cache-Control': 'no-store',
    },
    reason: evaluation.reason,
    ruleId: evaluation.ruleId,
  }
}
