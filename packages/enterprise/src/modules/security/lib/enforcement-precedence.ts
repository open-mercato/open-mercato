import { EnforcementScope } from '../data/constants'

export type EnforcementPolicyLayer = {
  scope: EnforcementScope
  isEnforced: boolean
  allowedMethods?: string[] | null
  enforcementDeadline?: Date | null
}

export type EffectiveEnforcement<T extends EnforcementPolicyLayer> = {
  enforced: boolean
  policy: T | null
  allowedMethods: string[] | null
  enforcementDeadline: Date | null
}

const BROAD_TO_NARROW: readonly EnforcementScope[] = [
  EnforcementScope.PLATFORM,
  EnforcementScope.TENANT,
  EnforcementScope.ORGANISATION,
]

function scopeRank(scope: EnforcementScope): number {
  const rank = BROAD_TO_NARROW.indexOf(scope)
  return rank === -1 ? BROAD_TO_NARROW.length : rank
}

function normalizeMethods(methods?: string[] | null): string[] | null {
  if (!Array.isArray(methods) || methods.length === 0) return null
  return Array.from(new Set(methods))
}

function isValidDate(value?: Date | null): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime())
}

/**
 * Combines the MFA enforcement policies that apply to one account (at most one
 * per scope) so a narrower scope can only tighten a broader mandate:
 * - enforcement applies when any applicable scope enforces it;
 * - allowed methods narrow from the broadest enforced list, ignoring a narrower
 *   list that shares no method with the broader one;
 * - the strictest deadline wins, where a missing deadline means "enforce now".
 * When nothing is enforced, the most specific policy is still reported.
 */
export function resolveEffectiveEnforcement<T extends EnforcementPolicyLayer>(
  policies: ReadonlyArray<T | null | undefined>,
): EffectiveEnforcement<T> {
  const ordered = policies
    .filter((policy): policy is T => Boolean(policy))
    .sort((left, right) => scopeRank(left.scope) - scopeRank(right.scope))
  const enforcedLayers = ordered.filter((policy) => policy.isEnforced)
  if (enforcedLayers.length === 0) {
    return {
      enforced: false,
      policy: ordered[ordered.length - 1] ?? null,
      allowedMethods: null,
      enforcementDeadline: null,
    }
  }

  let allowedMethods: string[] | null = null
  for (const layer of enforcedLayers) {
    const layerMethods = normalizeMethods(layer.allowedMethods)
    if (!layerMethods) continue
    if (!allowedMethods) {
      allowedMethods = layerMethods
      continue
    }
    const narrowed: string[] = allowedMethods.filter((method) => layerMethods.includes(method))
    if (narrowed.length > 0) allowedMethods = narrowed
  }

  let enforcementDeadline: Date | null = null
  let immediate = false
  for (const layer of enforcedLayers) {
    if (!isValidDate(layer.enforcementDeadline)) {
      immediate = true
      break
    }
    if (!enforcementDeadline || layer.enforcementDeadline.getTime() < enforcementDeadline.getTime()) {
      enforcementDeadline = layer.enforcementDeadline
    }
  }

  return {
    enforced: true,
    policy: enforcedLayers[enforcedLayers.length - 1],
    allowedMethods,
    enforcementDeadline: immediate ? null : enforcementDeadline,
  }
}
