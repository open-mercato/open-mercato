jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/crud/mutation-guard-service', () => ({
  resolveCrudMutationGuardService: () => null,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: 'org-1' })),
}))
jest.mock('../../../../../events', () => ({
  ...jest.requireActual('../../../../../events'),
  emitCustomersEvent: jest.fn(),
}))
jest.mock('../../../../../lib/interactionRequestContext', () => ({
  resolveAuthActorId: (auth: { sub?: string }) => auth?.sub ?? 'actor',
}))

import { PATCH } from '../route'
import { projectClientEventPayload } from '@open-mercato/events/client-event-payload'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { emitCustomersEvent, eventsConfig } from '../../../../../events'

const mockAuth = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const mockContainer = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>
const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const INTERACTION_ID = '550e8400-e29b-41d4-a716-446655440099'
const TENANT_ID = '550e8400-e29b-41d4-a716-446655440020'

function mockRequest(body: unknown) {
  return {
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Headers(),
    method: 'PATCH',
  } as unknown as Request
}

function routeCtx() {
  return { params: Promise.resolve({ id: INTERACTION_ID }) } as never
}

const em = { fork: () => em, flush: jest.fn(async () => {}) } as never
const commandBus = { execute: jest.fn(async () => ({ result: { interactionId: INTERACTION_ID } })) }

function setupContainer(grantedFeatures: string[]) {
  mockContainer.mockResolvedValue({
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') return { getGrantedFeatures: async () => grantedFeatures }
      if (name === 'commandBus') return commandBus
      throw new Error(`unexpected resolve: ${name}`)
    },
  } as never)
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('PATCH visibility — authorization', () => {
  it.each([
    { previous: 'private', next: 'shared', organizationId: 'org-1', expectNoRecipient: false },
    { previous: 'shared', next: 'private', organizationId: 'org-1', expectNoRecipient: false },
    { previous: 'shared', next: 'private', organizationId: null, expectNoRecipient: true },
    { previous: 'shared', next: 'private', organizationId: '   ', expectNoRecipient: true },
  ])('emits the audit record and limits the browser refresh for $previous → $next in $organizationId', async ({
    previous, next, organizationId, expectNoRecipient,
  }) => {
    mockAuth.mockResolvedValue({ sub: 'user-A', tenantId: TENANT_ID, orgId: 'org-1' } as never)
    setupContainer([])
    mockFindOne.mockResolvedValue({
      id: INTERACTION_ID, organizationId, authorUserId: 'user-A', visibility: previous,
    } as never)

    const response = await PATCH(mockRequest({ visibility: next }), routeCtx())

    expect(response.status).toBe(200)
    const [[eventId, audit]] = jest.mocked(emitCustomersEvent).mock.calls
    expect(eventId).toBe('customers.email.visibility_changed')
    expect(audit).toEqual({
      interactionId: INTERACTION_ID,
      previousVisibility: previous,
      nextVisibility: next,
      authorUserId: 'user-A',
      actorUserId: 'user-A',
      adminBypass: false,
      tenantId: TENANT_ID,
      organizationId,
      refreshId: expect.any(String),
      ...(expectNoRecipient ? { recipientUserId: '00000000-0000-0000-0000-000000000000' } : {}),
    })
    const event = eventsConfig.events.find((definition) => definition.id === eventId)
    expect(event?.clientBroadcast).toBe(true)
    expect(projectClientEventPayload(audit, event?.clientPayloadFields ?? [])).toEqual({
      tenantId: TENANT_ID, organizationId, refreshId: audit.refreshId,
    })
  })

  it('non-author without view_private gets 404 (existence not leaked)', async () => {
    mockAuth.mockResolvedValue({ sub: 'user-B', tenantId: TENANT_ID, orgId: 'org-1' } as never)
    setupContainer([]) // no admin bypass
    mockFindOne.mockResolvedValue({ id: INTERACTION_ID, authorUserId: 'user-A', visibility: 'private' } as never)

    const res = await PATCH(mockRequest({ visibility: 'shared' }), routeCtx())
    expect(res.status).toBe(404)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('author can flip their own email visibility', async () => {
    mockAuth.mockResolvedValue({ sub: 'user-A', tenantId: TENANT_ID, orgId: 'org-1' } as never)
    setupContainer([])
    mockFindOne.mockResolvedValue({ id: INTERACTION_ID, authorUserId: 'user-A', visibility: 'private' } as never)

    const res = await PATCH(mockRequest({ visibility: 'shared' }), routeCtx())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, changed: true })
    // The write is delegated to the interactions update command (query-index
    // refresh + audit/undo), not a raw em.flush().
    expect(commandBus.execute).toHaveBeenCalledWith(
      'customers.interactions.update',
      expect.objectContaining({ input: { id: INTERACTION_ID, visibility: 'shared' } }),
    )
  })

  it('admin with customers.email.view_private is STILL denied a non-authored email (v1: no bypass)', async () => {
    // Personal mailbox privacy v1 — only the author may flip their own email's
    // visibility; admin grants no longer bypass this gate. 404 (not 403) so the
    // row's existence is never leaked.
    mockAuth.mockResolvedValue({ sub: 'user-B', tenantId: TENANT_ID, orgId: 'org-1' } as never)
    setupContainer(['customers.email.view_private'])
    mockFindOne.mockResolvedValue({ id: INTERACTION_ID, authorUserId: 'user-A', visibility: 'private' } as never)

    const res = await PATCH(mockRequest({ visibility: 'shared' }), routeCtx())
    expect(res.status).toBe(404)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('cross-tenant interaction id returns 404 (tenant-scoped lookup misses)', async () => {
    mockAuth.mockResolvedValue({ sub: 'user-A', tenantId: TENANT_ID, orgId: 'org-1' } as never)
    setupContainer(['customers.email.view_private'])
    mockFindOne.mockResolvedValue(null) // tenant-scoped lookup finds nothing

    const res = await PATCH(mockRequest({ visibility: 'shared' }), routeCtx())
    expect(res.status).toBe(404)
  })

  it('under "All organizations" loads by tenant+id (no org filter) and attributes the write to the record\'s org', async () => {
    mockAuth.mockResolvedValue({ sub: 'user-A', tenantId: TENANT_ID, orgId: null, isSuperAdmin: true } as never)
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValueOnce({ selectedId: null, filterIds: null })
    setupContainer([])
    mockFindOne.mockResolvedValue({ id: INTERACTION_ID, organizationId: 'org-9', authorUserId: 'user-A', visibility: 'private' } as never)

    const res = await PATCH(mockRequest({ visibility: 'shared' }), routeCtx())

    expect(res.status).toBe(200)
    // Lookup is tenant-scoped, not filtered by a (null) selected org.
    const where = mockFindOne.mock.calls[0][2] as Record<string, unknown>
    expect(where).not.toHaveProperty('organizationId')
    // The command is scoped to the interaction's real org, not the null selection.
    expect(commandBus.execute).toHaveBeenCalledWith(
      'customers.interactions.update',
      expect.objectContaining({ ctx: expect.objectContaining({ selectedOrganizationId: 'org-9' }) }),
    )
  })
})
