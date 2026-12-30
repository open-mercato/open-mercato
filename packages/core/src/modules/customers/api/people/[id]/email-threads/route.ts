import { NextResponse } from 'next/server'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveSessionReadUserId } from '@open-mercato/shared/lib/ai/session-user'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import { CustomerEntity } from '../../../../data/entities'
import { buildPersonEmailThreads } from '../../../../lib/personEmailThreads'
import { listGrantsForViewerOnPerson, listSharedChannelIds } from '../../../../lib/conversationShares'

const PRIVATE_RESPONSE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie, Authorization, X-Api-Key',
}

export const metadata = {
  path: '/customers/people/[id]/email-threads',
  GET: {
    requireAuth: true,
    requireFeatures: ['customers.people.view', 'customers.interactions.view'],
  },
}

type RouteContext = {
  params: Promise<{ id: string }> | { id: string }
}

export async function GET(req: Request, context: RouteContext): Promise<Response> {
  const { id: personId } = await context.params
  if (!z.string().uuid().safeParse(personId).success) {
    return NextResponse.json({ error: 'Invalid person id' }, { status: 400 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const em = (container.resolve('em') as EntityManager).fork()

  // Verify the Person exists in the caller's tenant, then fail-closed on the
  // record's own organization — same pattern as the [id] detail route. Loading
  // by tenant + id (not a hand-rolled selected org) keeps this working under the
  // "All organizations" scope, where no concrete org is carried.
  const person = await findOneWithDecryption(
    em,
    CustomerEntity,
    {
      id: personId,
      kind: 'person',
      tenantId: auth.tenantId,
      deletedAt: null,
    } as never,
    undefined,
    { tenantId: auth.tenantId as string, organizationId: resolveSingleOrganizationIdOrDeny(scope, auth) ?? null },
  )
  if (!person) {
    return NextResponse.json({ error: 'Person not found' }, { status: 404 })
  }
  const organizationId = (person as { organizationId?: string | null }).organizationId ?? null
  if (!isOrganizationReadAccessAllowed({ scope, auth, organizationId })) {
    return NextResponse.json({ error: 'Person not found' }, { status: 404 })
  }
  const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
  if (!(await recordAccess.canRead(E.customers.customer_entity, personId))) {
    return NextResponse.json({ error: 'Person not found' }, { status: 404 })
  }

  const rbac = container.resolve<RbacService>('rbacService')
  if (
    !rbac ||
    !(await rbac.userHasAllFeatures(
      auth.sub,
      ['customers.people.view', 'customers.interactions.view'],
      { tenantId: auth.tenantId as string, organizationId },
    ))
  ) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const viewerUserId = resolveSessionReadUserId(auth)

  // Conversation shares this viewer benefits from, scoped to THIS Person, so the
  // Emails tab shows a handed-over history. Person-scoped, so it can never hit
  // the SHARE_ARM_MAX cap.
  const shareScope = { tenantId: auth.tenantId as string, organizationId }
  const [sharedConversations, sharedChannelIds] = await Promise.all([
    listGrantsForViewerOnPerson(em, shareScope, viewerUserId, personId),
    listSharedChannelIds(em, shareScope, viewerUserId),
  ])

  const threads = await buildPersonEmailThreads(em, {
    personId,
    tenantId: auth.tenantId as string,
    organizationId,
    viewerUserId,
    // The v1 visibility filter is owner-only and ignores `userFeatures`; match
    // the sibling read routes (people/[id], interactions) by passing `undefined`
    // rather than paying an RBAC round-trip the filter discards.
    userFeatures: undefined,
    sharedConversations,
    sharedChannelIds,
  })

  return NextResponse.json({ threads }, { headers: PRIVATE_RESPONSE_HEADERS })
}

export const openApi = {
  tags: ['Customers', 'Email'],
  methods: {
    GET: {
      summary: 'List a Person\'s email threads (Gmail-style conversation grouping)',
      tags: ['Customers', 'Email'],
      responses: [
        { status: 200, description: 'Email threads for the person, grouped by conversation' },
        { status: 400, description: 'Invalid person id' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Missing customers.people.view or customers.interactions.view feature' },
        { status: 404, description: 'Person not found' },
      ],
    },
  },
}

export default GET
