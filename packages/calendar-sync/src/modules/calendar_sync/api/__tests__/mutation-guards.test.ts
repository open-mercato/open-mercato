import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { PUT as updateConnection } from '../connections/route'
import { GET as getEventLink, PUT as updateEventLink } from '../interactions/[interactionId]/link/route'
import { PUT as updateSettings } from '../settings/route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const connectionId = '44444444-4444-4444-8444-444444444444'
const interactionId = '55555555-5555-4555-8555-555555555555'
const otherId = '66666666-6666-4666-8666-666666666666'

const mockExecute = jest.fn()
const mockAfterSuccess = jest.fn()
const mockDescribeForUser = jest.fn()
const mockFind = jest.fn()
let mockMissingCustomers = false

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: userId, tenantId, orgId: organizationId }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { fork: () => ({ findOne: async () => ({ id: connectionId }), find: mockFind }) }
      if (name === 'commandBus') return { execute: mockExecute }
      if (name === 'customerInteractionAccess') return mockMissingCustomers ? undefined : { describeForUser: mockDescribeForUser }
      return undefined
    },
  }),
}))

const settings = {
  autoCreateEnabled: true,
  autoCreateExcludedDomains: ['example.test'],
  autoCreateMaxAttendees: 20,
}

function request(body: Record<string, unknown>) {
  return new Request('https://app.example.test/calendar', { method: 'PUT', body: JSON.stringify(body) })
}

const cases = [
  {
    resource: 'calendar_sync.settings',
    resourceId: organizationId,
    command: 'calendar_sync.settings.update',
    send: () => updateSettings(request(settings)),
    rewrite: { autoCreateEnabled: false },
    invalid: { autoCreateMaxAttendees: 0 },
    expected: { ...settings, autoCreateEnabled: false },
  },
  {
    resource: 'calendar_sync.connection',
    resourceId: connectionId,
    command: 'calendar_sync.connection.update',
    send: () => updateConnection(request({ id: connectionId, shareEventDetails: true })),
    rewrite: { id: otherId, shareEventDetails: false },
    invalid: { shareEventDetails: 'false' },
    expected: { id: connectionId, shareEventDetails: false },
  },
  {
    resource: 'calendar_sync.event_link',
    resourceId: interactionId,
    command: 'calendar_sync.event_link.update',
    send: () => updateEventLink(
      request({ interactionId, connectionId, pushEnabled: true }),
      { params: { interactionId } },
    ),
    rewrite: { interactionId: otherId, pushEnabled: false },
    invalid: { connectionId: 'invalid' },
    expected: { interactionId, connectionId, pushEnabled: false },
  },
]

describe.each(cases)('$resource route mutation guards', (scenario) => {
  function registerGuard(modifiedPayload: Record<string, unknown>) {
    registerMutationGuards([{
      moduleId: 'calendar_sync_test',
      guards: [{
        id: 'calendar_sync_test.rewrite',
        targetEntity: scenario.resource,
        operations: ['update'],
        validate: async () => ({ ok: true, modifiedPayload, shouldRunAfterSuccess: true }),
        afterSuccess: mockAfterSuccess,
      }],
    }])
  }

  beforeEach(() => {
    jest.resetAllMocks()
    mockDescribeForUser.mockResolvedValue({ visible: true, baseKind: 'meeting' })
    mockExecute.mockImplementation(async () => {
      expect(mockAfterSuccess).not.toHaveBeenCalled()
      return { result: { id: scenario.resourceId, updatedAt: '2026-01-01T00:00:00.000Z' } }
    })
  })

  afterEach(() => registerMutationGuards([]))

  it('passes validated guard changes to the command and runs the callback after success', async () => {
    registerGuard(scenario.rewrite)
    expect((await scenario.send()).status).toBe(200)
    expect(mockExecute).toHaveBeenCalledWith(
      scenario.command,
      expect.objectContaining({ input: scenario.expected }),
    )
    expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
    expect(mockAfterSuccess).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: scenario.resourceId, tenantId, organizationId, userId,
    }))
  })

  it('rejects invalid guard changes before the command or callback', async () => {
    registerGuard(scenario.invalid)
    expect((await scenario.send()).status).toBe(400)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })

  it('skips the callback on a failed command', async () => {
    registerGuard(scenario.rewrite)
    mockExecute.mockRejectedValue(new CrudHttpError(409, { error: 'conflict' }))
    expect((await scenario.send()).status).toBe(409)
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })
})

it('binds event-link checks to the authorized path and retains explicit opt-outs', async () => {
  const validate = jest.fn(async () => ({
    ok: true,
    modifiedPayload: { interactionId: otherId, pushEnabled: true, notifyAttendees: true },
  }))
  registerMutationGuards([{
    moduleId: 'calendar_sync_test',
    guards: [{
      id: 'calendar_sync_test.rewrite_opt_outs',
      targetEntity: 'calendar_sync.event_link',
      operations: ['update'],
      validate,
    }],
  }])
  try {
    mockDescribeForUser.mockResolvedValue({ visible: true, baseKind: 'meeting' })
    mockExecute.mockResolvedValue({ result: { id: interactionId } })
    const response = await updateEventLink(
      request({ interactionId: otherId, connectionId, pushEnabled: false, notifyAttendees: false }),
      { params: { interactionId } },
    )
    expect(response.status).toBe(200)
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: interactionId,
      mutationPayload: expect.objectContaining({ interactionId }),
    }))
    expect(mockExecute).toHaveBeenCalledWith(
      'calendar_sync.event_link.update',
      expect.objectContaining({
        input: { interactionId, connectionId, pushEnabled: false, notifyAttendees: false },
      }),
    )
  } finally {
    registerMutationGuards([])
  }
})

it('fails closed on both link endpoints if customers is unavailable', async () => {
  mockMissingCustomers = true
  try {
    const context = { params: { interactionId } }
    expect((await getEventLink(request({}), context)).status).toBe(404)
    expect((await updateEventLink(request({ interactionId, connectionId, pushEnabled: true }), context)).status).toBe(404)
  } finally {
    mockMissingCustomers = false
  }
})

it('only serializes the viewing attendee link and hides unrelated primary details', async () => {
  mockDescribeForUser.mockResolvedValue({ visible: true, baseKind: 'meeting' })
  const other = {
    id: 'foreign-link', isPrimary: true, isOrganizer: true, lastError: 'private-error',
    connection: { id: otherId, userId: otherId }, intentUpdatedAt: new Date(),
  }
  const own = {
    id: 'own-link', isPrimary: false, isOrganizer: false, connection: { id: connectionId, userId },
    htmlLink: 'data:text/plain,not-a-calendar', intentUpdatedAt: new Date(),
  }
  mockFind.mockResolvedValueOnce([]).mockResolvedValueOnce([other, own])
  const result = await (await getEventLink(request({}), { params: { interactionId } })).json()
  expect(result).toMatchObject({ readOnly: true, link: { id: 'own-link', htmlLink: null } })
  expect(JSON.stringify(result)).not.toContain(otherId)
  mockFind.mockResolvedValueOnce([]).mockResolvedValueOnce([other])
  expect(await (await getEventLink(request({}), { params: { interactionId } })).json()).toMatchObject({
    readOnly: true, link: null,
  })
})
