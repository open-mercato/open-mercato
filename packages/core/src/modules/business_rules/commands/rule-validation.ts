import { badRequest, forbidden } from '@open-mercato/shared/lib/crud/errors'
import type { RbacService } from '../../auth/services/rbacService'
import type { BusinessRule } from '../data/entities'
import { isEffectiveDateRangeInverted, type UpdateBusinessRuleInput } from '../data/validators'
import { validateOpenMercatoCallActions, type OpenMercatoCallValidationOptions } from '../lib/openmercato-call-options'
import type { WriteContext } from './shared'

function hasOpenMercatoCallAction(actions: unknown): boolean {
  return Array.isArray(actions)
    && actions.some((action) => action && typeof action === 'object' && (action as { type?: unknown }).type === 'CALL_OPEN_MERCATO')
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    return Object.fromEntries(
      Object.entries(entry as Record<string, unknown>)
        .filter(([, nested]) => nested !== undefined)
        .sort(([left], [right]) => left.localeCompare(right)),
    )
  })
}

function matchesStoredValue(next: unknown, stored: unknown): boolean {
  if (stored instanceof Date) {
    const nextTime = next instanceof Date ? next.getTime() : typeof next === 'string' ? Date.parse(next) : Number.NaN
    return nextTime === stored.getTime()
  }
  return canonicalJson(next) === canonicalJson(stored)
}

function isDisableOnlyUpdate(data: Record<string, unknown>, rule: BusinessRule): boolean {
  if (data.enabled !== false) return false
  const stored = rule as unknown as Record<string, unknown>
  return Object.entries(data).every(([key, value]) =>
    key === 'id' || key === 'enabled' || value === undefined || matchesStoredValue(value, stored[key]))
}

export async function validateRule(
  state: WriteContext,
  data: Omit<UpdateBusinessRuleInput, 'id'>,
  rule?: BusinessRule,
) {
  const { ctx, em, actor, scope, t } = state
  const rbacService = ctx.container.resolve<RbacService>('rbacService')
  const touchesCall = [data.successActions, data.failureActions, rule?.successActions, rule?.failureActions]
    .some(hasOpenMercatoCallAction)
  if (touchesCall && !await rbacService?.userHasAllFeatures(actor, ['api_keys.create'], scope)) {
    const error = forbidden(t('business_rules.errors.forbidden'))
    error.body.requiredFeatures = ['api_keys.create']
    throw error
  }
  if (rule && (data.effectiveFrom !== undefined || data.effectiveTo !== undefined) && isEffectiveDateRangeInverted(
    data.effectiveFrom !== undefined ? data.effectiveFrom : rule.effectiveFrom,
    data.effectiveTo !== undefined ? data.effectiveTo : rule.effectiveTo,
  )) {
    const details = `effectiveTo: ${t('business_rules.rules.form.errors.effectiveToBeforeFrom')}`
    throw badRequest(t('business_rules.errors.validationFailedWithDetails', { details }))
  }
  if (rule && isDisableOnlyUpdate(data, rule)) return
  const options: OpenMercatoCallValidationOptions = {
    grant: { rbacService, actorId: actor },
    t: (key, fallback, params) => t(key, fallback, params),
  }
  const errors: string[] = []
  for (const key of ['successActions', 'failureActions'] as const) {
    const stored = rule && data[key] === undefined
    errors.push(...await validateOpenMercatoCallActions(
      em, stored ? rule[key] : data[key], scope, undefined, stored ? { ...options, grantCeilingOnly: true } : options,
    ))
  }
  if (errors.length) throw badRequest(t('business_rules.errors.validationFailedWithDetails', { details: errors.join(', ') }))
}
