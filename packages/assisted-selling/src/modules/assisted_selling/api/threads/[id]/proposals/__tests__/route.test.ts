/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RECORD_ORG_ID = '88888888-8888-4888-8888-888888888888'
const RECORD_ID = '44444444-4444-4444-8444-444444444444'
const STAFF_ID = '55555555-5555-4555-8555-555555555555'
const PRODUCT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

type FakeRow = Record<string, unknown>

const PATH_PREFIX = '/api/assisted_selling/threads/'
const PATH_SUFFIX = '/proposals'
const RECORD_STATUS = 'open'
const INVALID_ID_CODE = 'invalid_thread_id'
const NOT_FOUND_CODE = 'thread_not_found'
const GUARD_RESOURCE_KIND = 'assisted_selling.thread'
const GUARD_OPERATION = 'create'
const COMMAND_ID = 'assisted_selling.proposal.author'
const SUCCESS_STATUS = 201
const LINES = [{ productId: PRODUCT_ID, quantity: '2' }]
const VALID_BODY: FakeRow = { lines: LINES, note: '  Four more get the tier  ', idempotencyKey: 'key-12345678' }
const MODIFIED_PAYLOAD: FakeRow = { note: 'transformed note' }
const SNAPSHOT = {
  proposalId: '66666666-6666-4666-8666-666666666666',
  proposalCartId: '77777777-7777-4777-8777-777777777777',
  messageId: '99999999-9999-4999-8999-999999999999',
  expiresAt: '2026-12-30T10:00:00.000Z',
  rejectedLines: [],
}
const COMMAND_RESULT_VALUE = { ...SNAPSHOT, replayed: false }
const EXPECTED_RESULT = SNAPSHOT
const EXPECTED_INPUT: FakeRow = { threadId: RECORD_ID, lines: LINES, note: 'Four more get the tier', idempotencyKey: 'key-12345678' }
const INVALID_BODIES: unknown[] = [
  { lines: [], idempotencyKey: 'key-12345678' },
  { lines: LINES },
  { lines: LINES, idempotencyKey: 'short' },
  { lines: [{ productId: PRODUCT_ID, quantity: '0' }], idempotencyKey: 'key-12345678' },
  { lines: LINES, idempotencyKey: 'key-12345678', assortmentScope: { mode: 'all' } },
  { lines: LINES, idempotencyKey: 'key-12345678', buyerContext: {} },
  { lines: LINES, idempotencyKey: 'key-12345678', authoredByActorId: STAFF_ID },
]

let seededRecords: FakeRow[] = []
let guards: MutationGuard[] = []
let services: Record<string, unknown> = {}
let bodyPayload: unknown = {}

const mockFindOne = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
  const organizationFilter = where.organizationId as { $in: string[] } | undefined
  return (
    seededRecords.find(
      (row) =>
        row.id === where.id &&
        row.tenantId === where.tenantId &&
        !row.deletedAt &&
        (!organizationFilter || organizationFilter.$in.includes(row.organizationId as string)),
    ) ?? null
  )
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...(args as [unknown, unknown, Record<string, unknown>])),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: jest.fn(() => guards),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/route-mutation-guard')
  return { ...actual, runRouteMutationGuards: jest.fn(actual.runRouteMutationGuards) }
})

const fakeEm: FakeRow = {}
fakeEm.fork = jest.fn(() => fakeEm)

const container = {
  resolve: jest.fn((name: string) => {
    if (name in services) return services[name]
    throw Object.assign(new Error(`Could not resolve '${name}'.`), { name: 'AwilixResolutionError' })
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/http/readJsonSafe', () => ({
  readJsonSafe: jest.fn(async () => bodyPayload),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

const mockDictionary: Record<string, string> = {
  'assisted_selling.errors.thread_not_found': 'Selling conversation not found.',
  'assisted_selling.errors.proposal_not_found': 'Proposal not found.',
  'assisted_selling.errors.invalid_proposal_id': 'Invalid proposal id',
  'assisted_selling.errors.proposal_empty': 'None of the proposed products can be offered to this buyer.',
  'assisted_selling.errors.cart_locked': 'The basket is being checked out. Try again after checkout.',
  'assisted_selling.errors.unexpected': 'Something went wrong. Try again.',
  'assisted_selling.errors.message_too_long': 'Message cannot exceed {max} characters.',
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string, params?: Record<string, string | number>) => {
      const template = mockDictionary[key] ?? fallback ?? key
      if (!params) return template
      return template.replace(/\{(\w+)\}/g, (match, token: string) =>
        params[token] !== undefined ? String(params[token]) : match,
      )
    },
  })),
}))

import { POST, metadata, openApi } from '../route'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'

const resolveScopeMock = resolveOrganizationScopeForRequest as jest.MockedFunction<typeof resolveOrganizationScopeForRequest>
const runGuardsMock = runRouteMutationGuards as jest.MockedFunction<typeof runRouteMutationGuards>

const mockCommandBusExecute = jest.fn(async (..._args: unknown[]): Promise<{ result: unknown }> => ({ result: COMMAND_RESULT_VALUE }))
const staffAuth = { sub: STAFF_ID, tenantId: TENANT_ID, orgId: ORG_ID }

function recordRow(overrides: FakeRow = {}): FakeRow {
  return { id: RECORD_ID, tenantId: TENANT_ID, organizationId: RECORD_ORG_ID, status: RECORD_STATUS, deletedAt: null, ...overrides }
}

function callPost(options: { auth?: FakeRow | null; id?: string } = {}) {
  const id = options.id ?? RECORD_ID
  return POST(new Request(`http://localhost${PATH_PREFIX}${id}${PATH_SUFFIX}`, { method: 'POST' }), {
    auth: options.auth === undefined ? staffAuth : options.auth,
    params: Promise.resolve({ id }),
  } as never)
}

beforeEach(() => {
  jest.clearAllMocks()
  seededRecords = [recordRow()]
  guards = []
  bodyPayload = VALID_BODY
  mockCommandBusExecute.mockResolvedValue({ result: COMMAND_RESULT_VALUE })
  services = { em: fakeEm, commandBus: { execute: mockCommandBusExecute } }
  resolveScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID, RECORD_ORG_ID], allowedIds: [ORG_ID, RECORD_ORG_ID] } as never)
})

describe(`POST ${PATH_PREFIX}:id${PATH_SUFFIX}`, () => {
  it('declares both authoring features in route metadata', () => {
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['assisted_selling.proposals.author', 'cart.proposals.author'] })
  })

  it('answers 401 without a principal or a tenant', async () => {
    expect((await callPost({ auth: null })).status).toBe(401)
    expect((await callPost({ auth: { sub: STAFF_ID } })).status).toBe(401)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('answers 400 for a non-uuid id', async () => {
    const response = await callPost({ id: 'not-a-uuid' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: INVALID_ID_CODE })
  })

  it('answers 503 organization_scope_unavailable when the scope cannot be resolved', async () => {
    resolveScopeMock.mockRejectedValueOnce(new Error('directory down'))
    const response = await callPost()
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_unavailable' })
  })

  it.each([
    ['an unknown record', () => { seededRecords = [] }],
    ['an erased record', () => { seededRecords = [recordRow({ deletedAt: new Date() })] }],
    ['a record of another organization', () => { seededRecords = [recordRow({ organizationId: '99999999-9999-4999-8999-999999999999' })] }],
  ])('answers 404 before the guards for %s', async (_label, arrange) => {
    arrange()
    const guardValidate = jest.fn(async () => ({ ok: true as const }))
    guards = [{ id: 'test.spy', targetEntity: '*', operations: ['create', 'update'], validate: guardValidate }]

    const response = await callPost()

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: NOT_FOUND_CODE })
    expect(guardValidate).not.toHaveBeenCalled()
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('fails closed with 403 for an empty organization scope and 422 for a rejected selection before the guards', async () => {
    const guardValidate = jest.fn(async () => ({ ok: true as const }))
    guards = [{ id: 'test.spy', targetEntity: '*', operations: ['create', 'update'], validate: guardValidate }]

    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] } as never)
    const emptyResponse = await callPost()
    expect(emptyResponse.status).toBe(403)
    expect(await emptyResponse.json()).toMatchObject({ code: 'forbidden' })

    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [RECORD_ORG_ID], allowedIds: [RECORD_ORG_ID], selectionRejected: true } as never)
    const rejectedResponse = await callPost()
    expect(rejectedResponse.status).toBe(422)
    expect(await rejectedResponse.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(rejectedResponse.headers.get('set-cookie')).toBeNull()
    expect(guardValidate).not.toHaveBeenCalled()
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('reads the record within the tenant and the caller organizations', async () => {
    await callPost()
    expect(mockFindOne.mock.calls[0][2]).toEqual({ id: RECORD_ID, tenantId: TENANT_ID, deletedAt: null, organizationId: { $in: [ORG_ID, RECORD_ORG_ID] } })
  })

  it('runs the guards in the record organization, without userFeatures', async () => {
    const seen: FakeRow[] = []
    guards = [
      {
        id: 'test.record',
        targetEntity: GUARD_RESOURCE_KIND,
        operations: [GUARD_OPERATION],
        async validate(input) {
          seen.push(input as unknown as FakeRow)
          return { ok: true }
        },
      },
    ]

    await callPost()

    expect(seen).toEqual([
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: RECORD_ORG_ID, userId: STAFF_ID, resourceKind: GUARD_RESOURCE_KIND, resourceId: RECORD_ID, operation: GUARD_OPERATION }),
    ])
    const guardAuth = runGuardsMock.mock.calls[0][0].auth as FakeRow
    expect(guardAuth).toEqual({ userId: STAFF_ID, tenantId: TENANT_ID, organizationId: RECORD_ORG_ID })
    expect('userFeatures' in guardAuth).toBe(false)
  })

  it('answers with the guard status and body when a guard denies, never dispatching the command', async () => {
    guards = [
      {
        id: 'test.deny',
        targetEntity: GUARD_RESOURCE_KIND,
        operations: [GUARD_OPERATION],
        async validate() {
          return { ok: false, status: 422, body: { error: 'blocked by test guard', code: 'test_guard_blocked' } }
        },
      },
    ]
    const response = await callPost()
    expect(response.status).toBe(422)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('dispatches the command in the record organization', async () => {
    const response = await callPost()

    expect(response.status).toBe(SUCCESS_STATUS)
    expect(await response.json()).toEqual({ ok: true, result: EXPECTED_RESULT })
    const [commandId, options] = mockCommandBusExecute.mock.calls[0] as [string, { input: FakeRow; ctx: FakeRow }]
    expect(commandId).toBe(COMMAND_ID)
    expect(options.input).toEqual({ tenantId: TENANT_ID, organizationIds: [ORG_ID, RECORD_ORG_ID], ...EXPECTED_INPUT })
    expect(options.ctx).toMatchObject({ selectedOrganizationId: RECORD_ORG_ID, organizationScope: null, organizationIds: [ORG_ID, RECORD_ORG_ID] })
  })

  it('applies a guard modifiedPayload and runs afterSuccess', async () => {
    const afterSuccess = jest.fn(async () => undefined)
    guards = [
      {
        id: 'test.transform',
        targetEntity: GUARD_RESOURCE_KIND,
        operations: [GUARD_OPERATION],
        async validate() {
          return { ok: true, modifiedPayload: MODIFIED_PAYLOAD, shouldRunAfterSuccess: true }
        },
        afterSuccess,
      },
    ]

    const response = await callPost()

    expect(response.status).toBe(SUCCESS_STATUS)
    const [, options] = mockCommandBusExecute.mock.calls[0] as [string, { input: FakeRow }]
    expect(options.input).toMatchObject(MODIFIED_PAYLOAD)
    expect(afterSuccess).toHaveBeenCalledTimes(1)
  })

  it('re-parses a guard modifiedPayload and refuses an invalid one', async () => {
    guards = [
      {
        id: 'test.invalid',
        targetEntity: GUARD_RESOURCE_KIND,
        operations: [GUARD_OPERATION],
        async validate() {
          return { ok: true, modifiedPayload: { injected: true } }
        },
      },
    ]
    expect((await callPost()).status).toBe(400)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('keeps a command interceptor rejection status and body', async () => {
    mockCommandBusExecute.mockRejectedValueOnce(
      new CommandInterceptorError('blocked', { status: 423, body: { error: 'locked by interceptor', code: 'interceptor_locked' } }),
    )
    const response = await callPost()
    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: 'locked by interceptor', code: 'interceptor_locked' })
  })

  it('translates a mapped cart error and keeps its fields', async () => {
    mockCommandBusExecute.mockRejectedValueOnce(
      new CrudHttpError(423, { error: 'assisted_selling.errors.cart_locked', code: 'cart_locked', checkoutSessionId: 'session-1' }),
    )
    const response = await callPost()
    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: 'The basket is being checked out. Try again after checkout.', code: 'cart_locked', checkoutSessionId: 'session-1' })
  })

  it('answers 500 with the translated fallback for an unexpected error', async () => {
    mockCommandBusExecute.mockRejectedValueOnce(new Error('[internal] unexpected cart proposal error (409 other)'))
    const response = await callPost()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Something went wrong. Try again.' })
  })

  it.each(INVALID_BODIES)('answers 400 for %p without dispatching', async (payload) => {
    bodyPayload = payload
    expect((await callPost()).status).toBe(400)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('documents the route in openApi', () => {
    expect(openApi.methods.POST).toBeDefined()
    expect(openApi.methods.POST?.errors?.length).toBeGreaterThan(0)
  })

  it('answers 200 with the same body for a replay, without the replayed flag', async () => {
    mockCommandBusExecute.mockResolvedValueOnce({ result: { ...SNAPSHOT, replayed: true } })
    const response = await callPost()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, result: SNAPSHOT })
  })

  it('keeps rejectedLines on 422 proposal_empty', async () => {
    const rejectedLines = [{ productId: PRODUCT_ID, variantId: null, reason: 'variant_required' }]
    mockCommandBusExecute.mockRejectedValueOnce(new CrudHttpError(422, { error: 'assisted_selling.errors.proposal_empty', code: 'proposal_empty', rejectedLines }))
    const response = await callPost()
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'None of the proposed products can be offered to this buyer.', code: 'proposal_empty', rejectedLines })
  })

  it('answers 400 with the localized limit for a note over 2000 characters', async () => {
    bodyPayload = { ...VALID_BODY, note: 'x'.repeat(2001) }
    const response = await callPost()
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('Message cannot exceed 2000 characters.')
  })
})
