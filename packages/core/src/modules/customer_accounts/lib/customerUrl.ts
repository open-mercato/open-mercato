// Build customer-portal URLs that honor the active custom domain when present.
// All customer-facing email senders (signup welcome, magic link, password reset,
// notification digests) MUST construct links via this helper instead of
// hard-coding PLATFORM_PORTAL_BASE_URL — see customer_accounts/AGENTS.md.

import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { buildPortalRootUrl } from './portalUrl'

type DomainMappingService = {
  resolveActiveByOrg(orgId: string): Promise<{ hostname: string } | null>
}

type OrgService = {
  findById(orgId: string): Promise<{ id: string; slug: string | null } | null>
}

type EntityManagerResolver = {
  resolve(name: 'em'): EntityManager
}

function platformBaseUrl(allowRelative = false): string {
  const fromEnv = process.env.PLATFORM_PORTAL_BASE_URL?.trim()
  if (fromEnv && fromEnv.length > 0) return fromEnv.replace(/\/+$/, '')
  if (allowRelative) return ''
  // Outbound emails (welcome, magic link, password reset) embed this URL —
  // localhost in production silently sends broken links to real customers.
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'PLATFORM_PORTAL_BASE_URL is required in production. Configure it before sending customer-portal emails.',
    )
  }
  return 'http://localhost:3000'
}

function resolveContainer(container?: AppContainer): Promise<AppContainer> {
  if (container) return Promise.resolve(container)
  return createRequestContainer()
}

async function resolveOrgSlug(container: AppContainer, orgId: string): Promise<string | null> {
  try {
    const orgService = container.resolve('orgService') as OrgService | undefined
    if (orgService && typeof orgService.findById === 'function') {
      const org = await orgService.findById(orgId)
      return org?.slug ?? null
    }
  } catch {
    // orgService is optional in standalone/runtime contexts — fall through to EntityManager.
  }

  try {
    const em = (container as AppContainer & EntityManagerResolver).resolve('em')
    const org = await em.findOne(Organization, { id: orgId, deletedAt: null })
    return org?.slug ?? null
  } catch {
    return null
  }
}

export async function resolveCustomerPortalRoot(
  orgId: string,
  options?: { container?: AppContainer; allowRelative?: boolean },
): Promise<string | null> {
  const container = await resolveContainer(options?.container)

  let active: { hostname: string } | null = null
  try {
    const service = container.resolve('domainMappingService') as DomainMappingService
    if (service && typeof service.resolveActiveByOrg === 'function') {
      active = await service.resolveActiveByOrg(orgId)
    }
  } catch {
    // domainMappingService not registered yet (fresh installs, tests) — fall through to platform URL.
    active = null
  }

  if (active && active.hostname) {
    return `https://${active.hostname}`
  }

  const orgSlug = (await resolveOrgSlug(container, orgId))?.trim()
  return orgSlug ? buildPortalRootUrl(platformBaseUrl(options?.allowRelative), orgSlug) : null
}

export async function urlForCustomerOrg(
  orgId: string,
  path: string,
  options?: { container?: AppContainer },
): Promise<string> {
  const safePath = path.startsWith('/') ? path : `/${path}`
  const root = await resolveCustomerPortalRoot(orgId, { container: options?.container })
  return `${root ?? platformBaseUrl()}${safePath}`
}
