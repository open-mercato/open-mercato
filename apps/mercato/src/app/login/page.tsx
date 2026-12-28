import { Suspense } from 'react'
import { cookies, headers } from 'next/headers'
import LoginPage from '@open-mercato/core/modules/auth/frontend/login'
import { isDemoInstance } from '@open-mercato/core/modules/auth/lib/demoAccounts'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { resolveTenantBranding, type TenantBranding } from '@open-mercato/shared/lib/branding/tenantBranding'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ENTERPRISE_GDPR_NOTICE_ACK_COOKIE } from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import { resolveEnterpriseGdprWarningState } from '@open-mercato/shared/lib/enterprise/gdpr-warning-server'
import { TenantBrandStyle } from '@open-mercato/ui/theme/TenantBrandStyle'
import { EnterpriseGdprNotice } from '@/components/EnterpriseGdprNotice'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOGIN_TENANT_COOKIE = 'om_login_tenant'

function parseUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return UUID_REGEX.test(trimmed) ? trimmed : null
}

type LoginRoutePageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}

export default async function LoginRoutePage({ searchParams }: LoginRoutePageProps = {}) {
  const [resolvedParams, cookieStore, headerStore] = await Promise.all([
    searchParams ? searchParams.catch(() => ({} as Record<string, string | string[] | undefined>)) : Promise.resolve({} as Record<string, string | string[] | undefined>),
    cookies(),
    headers(),
  ])

  const queryTenant = Array.isArray(resolvedParams.tenant)
    ? resolvedParams.tenant[0]
    : resolvedParams.tenant
  const tenantId = parseUuid(queryTenant) ?? parseUuid(cookieStore.get(LOGIN_TENANT_COOKIE)?.value)
  const nonce = headerStore.get('x-nonce') ?? undefined
  const host = headerStore.get('host') ?? null

  let branding: TenantBranding | null = null
  if (tenantId) {
    try {
      branding = await runInOwnedRequestScope(async () => {
        const container = await createRequestContainer()
        return resolveTenantBranding(container, {
          tenantId,
          organizationId: null,
          surface: 'auth',
          host,
        })
      })
    } catch (error) {
      try {
        getTelemetryRuntime()?.reportError(error, {
          module: 'branding',
          code: 'branding.login_resolve_failed',
        })
      } catch {
        // Non-fatal telemetry failure
      }
      branding = null
    }
  }

  const demoMode = isDemoInstance()
  const enterpriseGdprWarningState = resolveEnterpriseGdprWarningState({ env: process.env })
  const enterpriseGdprNoticeAcknowledged = Boolean(cookieStore.get(ENTERPRISE_GDPR_NOTICE_ACK_COOKIE)?.value)
  const showEnterpriseGdprNotice = enterpriseGdprWarningState.shouldWarn && !enterpriseGdprNoticeAcknowledged

  return (
    <>
      <TenantBrandStyle branding={branding} nonce={nonce} />
      <Suspense fallback={null}>
        <LoginPage branding={branding} demoMode={demoMode} />
      </Suspense>
      {showEnterpriseGdprNotice ? <EnterpriseGdprNotice /> : null}
    </>
  )
}

export const dynamic = 'force-dynamic'
