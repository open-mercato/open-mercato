/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const THREAD_ORG_ID = '88888888-8888-4888-8888-888888888888'
const THREAD_ID = '44444444-4444-4444-8444-444444444444'
const STAFF_ID = '55555555-5555-4555-8555-555555555555'

type FakeRow = Record<string, unknown>

const FEATURES = ['assisted_selling.messages.post']
const COMMAND_ID = 'assisted_selling.message.post'
const SUCCESS_STATUS = 201
const VALID_BODY: FakeRow = { body: '  Four more units get the tier price  ' }
const INVALID_BODY: FakeRow = { body: 'Hi', bodyFormat: 'markdown' }
const MODIFIED_PAYLOAD: FakeRow = { body: 'transformed note' }
const MODIFIED_INPUT: FakeRow = { body: 'transformed note' }
const COMMAND_RESULT_VALUE = { threadId: THREAD_ID, messageId: '77777777-7777-4777-8777-777777777777', participantId: '66666666-6666-4666-8666-666666666666', joined: true }

let seededThreads: FakeRow[] = []
let guards: MutationGuard[] = []
let services: Record<string, unknown> = {}
let bodyPayload: unknown = {}

const mockFindOne = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
  const organizationFilter = where.organizationId as { $in: string[] } | undefined
  return (
    seededThreads.find(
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
  'assisted_selling.errors.thread_closed': 'This conversation is closed.',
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

function threadRow(overrides: FakeRow = {}): FakeRow {
  return { id: THREAD_ID, tenantId: TENANT_ID, organizationId: THREAD_ORG_ID, status: 'open', deletedAt: null, ...overrides }
}

function callPost(options: { auth?: FakeRow | null; id?: string; headers?: Record<string, string> } = {}) {
  const id = options.id ?? THREAD_ID
  return POST(
    new Request(`http://localhost/api/assisted_selling/threads/${id}/messages`, { method: 'POST', headers: options.headers }),
    { auth: options.auth === undefined ? staffAuth : options.auth, params: Promise.resolve({ id }) } as never,
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  seededThreads = [threadRow()]
  guards = []
  bodyPayload = VALID_BODY
  mockCommandBusExecute.mockResolvedValue({ result: COMMAND_RESULT_VALUE })
  services = { em: fakeEm, commandBus: { execute: mockCommandBusExecute } }
  resolveScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID, THREAD_ORG_ID], allowedIds: [ORG_ID, THREAD_ORG_ID] } as never)
})

describe('POST /api/assisted_selling/threads/:id/messages', () => {
  it('declares assisted_selling.messages.post in route metadata', () => {
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: FEATURES })
  })

  it('answers 401 without a principal or a tenant', async () => {
    expect((await callPost({ auth: null })).status).toBe(401)
    expect((await callPost({ auth: { sub: STAFF_ID } })).status).toBe(401)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('answers 400 invalid_thread_id for a non-uuid id', async () => {
    const response = await callPost({ id: 'not-a-uuid' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'invalid_thread_id' })
  })

  it('answers 503 organization_scope_unavailable when the scope cannot be resolved', async () => {
    resolveScopeMock.mockRejectedValueOnce(new Error('directory down'))
    const response = await callPost()
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_unavailable' })
  })

  it.each([
    ['an unknown thread', () => { seededThreads = [] }],
    ['an erased thread', () => { seededThreads = [threadRow({ deletedAt: new Date() })] }],
    ['a thread of another organization', () => { seededThreads = [threadRow({ organizationId: '99999999-9999-4999-8999-999999999999' })] }],
  ])('answers 404 thread_not_found before the guards for %s', async (_label, arrange) => {
    arrange()
    const guardValidate = jest.fn(async () => ({ ok: true as const }))
    guards = [{ id: 'test.spy', targetEntity: '*', operations: ['create', 'update'], validate: guardValidate }]

    const response = await callPost()

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: 'thread_not_found', error: 'Selling conversation not found.' })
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

    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [THREAD_ORG_ID], allowedIds: [THREAD_ORG_ID], selectionRejected: true } as never)
    const rejectedResponse = await callPost()
    expect(rejectedResponse.status).toBe(422)
    expect(await rejectedResponse.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(rejectedResponse.headers.get('set-cookie')).toBeNull()
    expect(guardValidate).not.toHaveBeenCalled()
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('reads the thread within the tenant and the caller organizations', async () => {
    await callPost()
    expect(mockFindOne.mock.calls[0][2]).toEqual({ id: THREAD_ID, tenantId: TENANT_ID, deletedAt: null, organizationId: { $in: [ORG_ID, THREAD_ORG_ID] } })
  })

  it('runs the guards in the thread organization, without userFeatures', async () => {
    const seen: FakeRow[] = []
    guards = [
      {
        id: 'test.record',
        targetEntity: 'assisted_selling.thread',
        operations: ['create'],
        async validate(input) {
          seen.push(input as unknown as FakeRow)
          return { ok: true }
        },
      },
    ]

    await callPost()

    expect(seen).toEqual([
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: THREAD_ORG_ID, userId: STAFF_ID, resourceKind: 'assisted_selling.thread', resourceId: THREAD_ID, operation: 'create' }),
    ])
    const guardAuth = runGuardsMock.mock.calls[0][0].auth as FakeRow
    expect(guardAuth).toEqual({ userId: STAFF_ID, tenantId: TENANT_ID, organizationId: THREAD_ORG_ID })
    expect('userFeatures' in guardAuth).toBe(false)
  })

  it('answers with the guard status and body when a guard denies, never dispatching the command', async () => {
    guards = [
      {
        id: 'test.deny',
        targetEntity: 'assisted_selling.thread',
        operations: ['create'],
        async validate() {
          return { ok: false, status: 422, body: { error: 'blocked by test guard', code: 'test_guard_blocked' } }
        },
      },
    ]
    const response = await callPost()
    expect(response.status).toBe(422)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('dispatches the command in the thread organization and answers 201', async () => {
    const response = await callPost()

    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ ok: true, result: COMMAND_RESULT_VALUE })
    const [commandId, options] = mockCommandBusExecute.mock.calls[0] as [string, { input: FakeRow; ctx: FakeRow }]
    expect(commandId).toBe(COMMAND_ID)
    expect(options.input).toMatchObject({ tenantId: TENANT_ID, organizationIds: [ORG_ID, THREAD_ORG_ID], threadId: THREAD_ID })
    expect(options.ctx).toMatchObject({ selectedOrganizationId: THREAD_ORG_ID, organizationIds: [ORG_ID, THREAD_ORG_ID] })
  })

  it('applies a guard modifiedPayload and runs afterSuccess', async () => {
    const afterSuccess = jest.fn(async () => undefined)
    guards = [
      {
        id: 'test.transform',
        targetEntity: 'assisted_selling.thread',
        operations: ['create'],
        async validate() {
          return { ok: true, modifiedPayload: MODIFIED_PAYLOAD, shouldRunAfterSuccess: true }
        },
        afterSuccess,
      },
    ]

    const response = await callPost()

    expect(response.status).toBe(201)
    const [, options] = mockCommandBusExecute.mock.calls[0] as [string, { input: FakeRow }]
    expect(options.input).toMatchObject(MODIFIED_INPUT)
    expect(afterSuccess).toHaveBeenCalledTimes(1)
  })

  it('keeps a command interceptor rejection status and body', async () => {
    mockCommandBusExecute.mockRejectedValueOnce(
      new CommandInterceptorError('blocked', { status: 423, body: { error: 'locked by interceptor', code: 'interceptor_locked' } }),
    )
    const response = await callPost()
    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: 'locked by interceptor', code: 'interceptor_locked' })
  })

  it('translates a command CrudHttpError body', async () => {
    mockCommandBusExecute.mockRejectedValueOnce(
      new CrudHttpError(409, { error: 'assisted_selling.errors.thread_closed', code: 'thread_closed' }),
    )
    const response = await callPost()
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'This conversation is closed.', code: 'thread_closed' })
  })

  it('answers 500 with the translated fallback for an unexpected error', async () => {
    mockCommandBusExecute.mockRejectedValueOnce(new Error('boom'))
    const response = await callPost()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Something went wrong. Try again.' })
  })

  it('answers 400 for an invalid body without dispatching', async () => {
    bodyPayload = INVALID_BODY
    const response = await callPost()
    expect(response.status).toBe(400)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('documents the route in openApi', () => {
    expect(openApi.methods.POST).toBeDefined()
  })

  it('passes the trimmed body to the command', async () => {
    await callPost()
    expect((mockCommandBusExecute.mock.calls[0] as [string, { input: FakeRow }])[1].input.body).toBe('Four more units get the tier price')
  })

  it('answers 400 with a localized 2000-character limit error and preserves the zod too_big issue for a body over 2000 characters', async () => {
    bodyPayload = { body: 'x'.repeat(2001) }
    const response = await callPost()
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Message cannot exceed 2000 characters.')
    expect(body.issues[0]).toMatchObject({ code: 'too_big', origin: 'string', maximum: 2000, path: ['body'] })
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it.each([{ body: '   ' }, { body: 'Hi', bodyFormat: 'markdown' }, { body: 'Hi', participantId: THREAD_ID }])('answers 400 for %p', async (payload) => {
    bodyPayload = payload
    expect((await callPost()).status).toBe(400)
  })
})
