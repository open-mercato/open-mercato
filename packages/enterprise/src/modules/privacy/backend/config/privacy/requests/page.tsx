import type { AwilixContainer } from 'awilix'
import { cookies } from 'next/headers'
import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { DataExitSubjectActor, DataExitSubjectCapabilities } from '../../../../../../lib/data-exit-subject-contract'
import { privacyListQuerySchema } from '../../../../data/validators'
import { actorHasFeature, canActorAccessScope, resolvePrivacyInboxOrganization, resolveScopedOrganizations, type RbacLike } from '../../../../lib/access'
import type { PrivacyRequestService } from '../../../../lib/requestService'
import type { PrivacyRequestListRow } from '../../../../lib/serialize'
import { PrivacyRequestInboxClient } from './components/PrivacyRequestInboxClient'

const DEFAULT_PAGE_SIZE = 20

type InboxPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>> | Record<string, string | string[] | undefined>
}

export default async function PrivacyRequestsInboxPage(props: InboxPageProps = {}) {
  const rawSearch = props.searchParams ? await props.searchParams : {}
  const flatSearch = Object.fromEntries(
    Object.entries(rawSearch)
      .map(([k, v]) => [k, Array.isArray(v) ? v[0] : v])
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim().length > 0),
  )
  const parsedQuery = privacyListQuerySchema.safeParse({ pageSize: DEFAULT_PAGE_SIZE, ...flatSearch })
  const initialQuery = parsedQuery.success
    ? parsedQuery.data
    : { page: 1, pageSize: DEFAULT_PAGE_SIZE }
  const initialFilters = {
    receipt: initialQuery.receipt ?? initialQuery.search ?? '',
    state: initialQuery.state ?? '',
    right: initialQuery.right ?? '',
    source: initialQuery.source ?? '',
  }

  const auth = await getStaffAuthForServerRender()
  const container = auth?.sub && auth.tenantId
    ? (getRequestScopeContainer() ?? (await createRequestContainer())) as AwilixContainer
    : null
  const inboxScope = container && auth
    ? await resolvePrivacyInboxOrganization(container, auth, { cookies: await cookies() })
    : null
  let initialItems: PrivacyRequestListRow[] = []
  let initialTotal = 0
  let canIntake = false
  let capabilities: DataExitSubjectCapabilities = {
    available: false,
    actions: { export: false, anonymize: false, hard_delete: false },
    requireTwoPersonErasureApproval: false,
  }

  if (auth?.sub && auth.tenantId && container && inboxScope) {
    const tenantId = auth.tenantId
    const { organizationId } = inboxScope
    const scope = { tenantId, organizationId }
    const rbac = container.resolve('rbacService') as RbacLike
    const acl = await rbac.loadAcl(auth.sub, scope)
    const isSuperAdmin = acl.isSuperAdmin && !auth.isApiKey
    const allowedOrganizationIds = await resolveScopedOrganizations(
      container,
      rbac,
      auth.sub,
      tenantId,
      acl.organizations,
      ['privacy.requests.view'],
      isSuperAdmin,
    )
    const actor: DataExitSubjectActor = {
      userId: auth.sub,
      ...scope,
      isSuperAdmin,
      features: acl.features,
      allowedOrganizationIds,
      isApiKey: Boolean(auth.isApiKey),
    }
    if (actorHasFeature(actor, 'privacy.requests.view') && (!organizationId || canActorAccessScope(actor, scope))) {
      const intakeOrganizationId = auth.orgId ?? null
      const intakeAcl = organizationId === intakeOrganizationId
        ? acl
        : await rbac.loadAcl(auth.sub, { tenantId, organizationId: intakeOrganizationId })
      canIntake = authorizeFeatures(['privacy.requests.intake'], {
        grantedFeatures: intakeAcl.features,
        unrestricted: intakeAcl.isSuperAdmin && !auth.isApiKey,
      })
      const service = container.resolve('privacyRequestService') as PrivacyRequestService
      const [list, caps] = await Promise.all([
        service.listStaffRequests({
          actor,
          page: initialQuery.page,
          pageSize: initialQuery.pageSize,
          receipt: initialFilters.receipt || undefined,
          state: initialQuery.state,
          right: initialQuery.right,
          source: initialQuery.source,
          organizationId: organizationId ?? undefined,
        }),
        service.getDataExitCapabilities(scope),
      ])
      initialItems = list.items
      initialTotal = list.total
      capabilities = caps
    }
  }

  return (
    <PrivacyRequestInboxClient
      key={JSON.stringify([auth?.tenantId, inboxScope])}
      initialItems={initialItems}
      initialTotal={initialTotal}
      initialPage={initialQuery.page}
      initialFilters={initialFilters}
      pageSize={initialQuery.pageSize}
      canIntake={canIntake}
      capabilities={capabilities}
      scopeLabel={inboxScope?.organizationId ? 'organization' : 'tenant'}
    />
  )
}
