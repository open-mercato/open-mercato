import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import {
  applySecondFactorGateDecision,
  resolveCustomerSecondFactorGate,
  type CustomerAuthFlow,
} from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { findOrganizationInTenant } from '@open-mercato/core/modules/customer_accounts/lib/organizationLookup'

export type ConsultCustomerSecondFactorGateInput = {
  container: SoftResolver
  user: CustomerUser
  tenantId: string
  flow: CustomerAuthFlow
  request: Request
}

async function resolveOrgSlug(container: SoftResolver, organizationId: string | null, tenantId: string): Promise<string | null> {
  if (!organizationId) return null
  const em = container.resolve('em') as EntityManager
  const organization = await findOrganizationInTenant(em, organizationId, tenantId)
  const slug = organization?.slug?.trim()
  return slug && slug.length > 0 ? slug : null
}

async function secondFactorUnavailableResponse(error: unknown, flow: CustomerAuthFlow): Promise<NextResponse> {
  getTelemetryRuntime()?.reportError(error, {
    module: 'customer_accounts',
    code: 'customer_accounts.second_factor_gate_failed',
    attributes: { flow },
  })
  const { translate } = await resolveTranslations()
  return NextResponse.json({
    ok: false,
    error: translate('customer_accounts.errors.secondFactorUnavailable', 'Sign-in is temporarily unavailable. Please try again later.'),
  }, { status: 503 })
}

export async function consultCustomerSecondFactorGate(input: ConsultCustomerSecondFactorGateInput): Promise<NextResponse | null> {
  const { container, user, tenantId, flow, request } = input
  try {
    const gate = resolveCustomerSecondFactorGate(container)
    if (!gate) return null
    const organizationId = user.organizationId ?? null
    const orgSlug = await resolveOrgSlug(container, organizationId, tenantId)
    const decision = await gate.evaluate({ user, tenantId, organizationId, flow, orgSlug, request })
    if (decision.action !== 'intercept') return null
    return applySecondFactorGateDecision(decision, NextResponse.json(decision.body, { status: decision.status }))
  } catch (error) {
    return secondFactorUnavailableResponse(error, flow)
  }
}
