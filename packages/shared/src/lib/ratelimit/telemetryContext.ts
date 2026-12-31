import { getRequestScopeSlot } from '../di/request-scope'

const RATE_LIMIT_REQUEST_CONTEXT_SLOT = Symbol.for('@open-mercato/shared.rateLimitRequestTelemetryContext')

export type RateLimitRequestTelemetryContext = {
  method: string
  route: string
  moduleId?: string
  tenantId?: string | null
  organizationId?: string | null
  skipApm: boolean
  rateLimitObserved: boolean
  rateLimitUnavailableObserved?: boolean
}

type RateLimitRequestTelemetryContextBox = {
  value: RateLimitRequestTelemetryContext | null
}

function createDefaultContext(): RateLimitRequestTelemetryContext {
  return {
    method: 'UNKNOWN',
    route: '<unscoped>',
    skipApm: false,
    rateLimitObserved: false,
    rateLimitUnavailableObserved: false,
  }
}

function getContextBox(): RateLimitRequestTelemetryContextBox | null {
  return getRequestScopeSlot<RateLimitRequestTelemetryContextBox>(
    RATE_LIMIT_REQUEST_CONTEXT_SLOT,
    () => ({ value: null }),
  )
}

export function setRateLimitRequestTelemetryContext(
  patch: Partial<RateLimitRequestTelemetryContext>,
): RateLimitRequestTelemetryContext | null {
  const box = getContextBox()
  if (!box) return null
  const current = box.value ?? createDefaultContext()
  if (patch.method !== undefined) current.method = patch.method
  if (patch.route !== undefined) current.route = patch.route
  if ('moduleId' in patch) current.moduleId = patch.moduleId
  if ('tenantId' in patch) current.tenantId = patch.tenantId
  if ('organizationId' in patch) current.organizationId = patch.organizationId
  if (patch.skipApm !== undefined) current.skipApm = patch.skipApm
  if (patch.rateLimitObserved !== undefined) current.rateLimitObserved = patch.rateLimitObserved
  if (patch.rateLimitUnavailableObserved !== undefined) {
    current.rateLimitUnavailableObserved = patch.rateLimitUnavailableObserved
  }
  box.value = current
  return current
}

export function getRateLimitRequestTelemetryContext(): RateLimitRequestTelemetryContext | null {
  return getContextBox()?.value ?? null
}

export function markRateLimitRequestObserved(): void {
  const box = getContextBox()
  if (!box) return
  if (!box.value) {
    box.value = {
      ...createDefaultContext(),
      rateLimitObserved: true,
    }
    return
  }
  box.value.rateLimitObserved = true
}

export function markRateLimitUnavailableObserved(): void {
  const box = getContextBox()
  if (!box) return
  if (!box.value) {
    box.value = {
      ...createDefaultContext(),
      rateLimitUnavailableObserved: true,
    }
    return
  }
  box.value.rateLimitUnavailableObserved = true
}
