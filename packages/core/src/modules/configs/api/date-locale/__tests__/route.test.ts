const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '99999999-9999-4999-8999-999999999999'
const organizationId = '22222222-2222-4222-8222-222222222222'
const secondaryOrganizationId = '77777777-7777-4777-8777-777777777777'
const tertiaryOrganizationId = '88888888-8888-4888-8888-888888888888'
const userId = '33333333-3333-4333-8333-333333333333'

const getRecordMock = jest.fn()
const setValueMock = jest.fn()
const mutateScopedRecordMock = jest.fn()
const userTimeZoneLookupMock = jest.fn()

const commandBusExecuteMock = jest.fn()
const getGrantedFeaturesMock = jest.fn()
const resolveFeatureOrganizationAccessMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()
const reportErrorMock = jest.fn()

const container = {
  hasRegistration: jest.fn((name: string) => name === 'userTimeZoneLookup'),
  resolve: jest.fn((name: string) => {
    if (name === 'commandBus') return { execute: (...args: unknown[]) => commandBusExecuteMock(...args) }
    if (name === 'moduleConfigService') {
      return {
        getRecord: (...args: unknown[]) => getRecordMock(...args),
        setValue: (...args: unknown[]) => setValueMock(...args),
        mutateScopedRecord: mutateScopedRecordMock.getMockImplementation() ? mutateScopedRecordMock : undefined,
      }
    }
    if (name === 'userTimeZoneLookup') return (...args: unknown[]) => userTimeZoneLookupMock(...args)
    if (name === 'rbacService') {
      return {
        getGrantedFeatures: (...args: unknown[]) => getGrantedFeaturesMock(...args),
        resolveFeatureOrganizationAccess: (...args: unknown[]) => resolveFeatureOrganizationAccessMock(...args),
      }
    }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

let validationLocale: 'en' | 'pl' | undefined

let authValue: AuthContext = { tenantId, sub: userId, orgId: organizationId }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => null),
  getAuthFromCookies: jest.fn(async () => authValue),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: validationLocale
      ? createFallbackTranslator(validationLocale === 'pl' ? polishMessages : englishMessages)
      : (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportErrorMock(...args) }),
}))

import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import englishMessages from '../../../i18n/en.json'
import polishMessages from '../../../i18n/pl.json'
import { GET, PUT } from '../route'

const get = (request: Request) => GET(request, { auth: authValue })
const put = (request: Request) => PUT(request, { auth: authValue })

const guardValidateMock = jest.fn()
const guardAfterSuccessMock = jest.fn()

const registryGuard: MutationGuard = {
  id: 'test.date-locale-guard',
  targetEntity: 'configs.date_locale',
  operations: ['update'],
  validate: (input) => guardValidateMock(input),
  afterSuccess: (input) => guardAfterSuccessMock(input),
}

const storedRecord = (value: unknown, updatedAt = '2026-11-01T10:00:00.000Z') => ({
  moduleId: 'configs',
  name: 'date_locale',
  value,
  tenantId,
  organizationId,
  source: 'tenant',
  createdAt: updatedAt,
  updatedAt,
})

const makePut = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/configs/date-locale', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

describe('configs date-locale route', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    mutateScopedRecordMock.mockReset()
    validationLocale = undefined
    process.env = { ...originalEnv }
    delete process.env.OM_DEFAULT_TIMEZONE
    delete process.env.NEXT_PUBLIC_OM_DATE_FORMAT
    delete process.env.NEXT_PUBLIC_DATE_FORMAT
    authValue = { tenantId, sub: userId, orgId: organizationId }
    registerMutationGuards([{ moduleId: 'test', guards: [registryGuard] }])
    guardValidateMock.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true })
    guardAfterSuccessMock.mockResolvedValue(undefined)
    commandBusExecuteMock.mockImplementation(async (id: string, { input, ctx }: { input: unknown; ctx: CommandRuntimeContext }) => {
      const handler = commandRegistry.get(id)
      if (!handler) throw new Error(`Unknown command ${id}`)
      return { result: await handler.execute(input, ctx), logEntry: null }
    })
    getRecordMock.mockResolvedValue(null)
    setValueMock.mockResolvedValue(null)
    userTimeZoneLookupMock.mockResolvedValue(null)
    getGrantedFeaturesMock.mockResolvedValue([])
    resolveFeatureOrganizationAccessMock.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
      tenantId,
    })
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
  })

  afterEach(() => {
    expect(getAuthFromRequest).not.toHaveBeenCalled()
  })

  afterAll(() => {
    process.env = originalEnv
    registerMutationGuards([])
  })

  it('returns empty settings and env defaults when nothing is stored', async () => {
    process.env.OM_DEFAULT_TIMEZONE = 'UTC'
    const response = await get(new Request('http://localhost/api/configs/date-locale'))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.settings).toEqual({
      locale: null,
      dateFormat: null,
      dateTimeFormat: null,
      timeFormat: null,
      timeZone: null,
      firstDayOfWeek: null,
    })
    expect(body.envDefaults.timeZone).toBe('UTC')
    expect(body.effective.timeZone).toBe('UTC')
    expect(body.sources.timeZone).toBe('env')
    expect(body.updatedAt).toBeNull()
    expect(getRecordMock).toHaveBeenCalledWith('configs', 'date_locale', { tenantId })
  })

  it('reports the tenant setting over env and the user timezone over both', async () => {
    process.env.OM_DEFAULT_TIMEZONE = 'UTC'
    getRecordMock.mockResolvedValue(storedRecord({ timeZone: 'Europe/Warsaw', dateFormat: 'dd.MM.yyyy' }))
    userTimeZoneLookupMock.mockResolvedValue('Asia/Tokyo')

    const body = await (await get(new Request('http://localhost/api/configs/date-locale'))).json()

    expect(body.settings.timeZone).toBe('Europe/Warsaw')
    expect(body.effective.timeZone).toBe('Asia/Tokyo')
    expect(body.sources.timeZone).toBe('user')
    expect(body.effective.dateFormat).toBe('dd.MM.yyyy')
    expect(body.sources.dateFormat).toBe('tenant')
    expect(userTimeZoneLookupMock).toHaveBeenCalledWith({ userId, tenantId })
  })

  it('ignores the instance-level row so one tenant never inherits a global blob as its own', async () => {
    getRecordMock.mockResolvedValue({ ...storedRecord({ timeZone: 'Europe/Warsaw' }), source: 'instance' })
    const body = await (await get(new Request('http://localhost/api/configs/date-locale'))).json()
    expect(body.settings.timeZone).toBeNull()
  })

  it('answers 500 and reports the error when the settings cannot be read', async () => {
    const failure = new Error('database unavailable')
    getRecordMock.mockRejectedValue(failure)
    const response = await get(new Request('http://localhost/api/configs/date-locale'))
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Internal error' })
    expect(reportErrorMock).toHaveBeenCalledWith(failure, { module: 'configs', code: 'configs.date_locale.unexpected' })
  })

  it.each([
    ['en', 'Some settings are invalid.', 'Unknown settings: foo.', 'Choose a day of the week or use the locale default.', 'Enter a text value.'],
    ['pl', 'Niektóre ustawienia są nieprawidłowe.', 'Nieznane ustawienia: foo.', 'Wybierz dzień tygodnia lub użyj domyślnego dnia dla ustawień regionalnych.', 'Wpisz wartość tekstową.'],
  ] as const)('localizes date-locale field errors in %s', async (locale, error, form, firstDayOfWeek, dateFormat) => {
    validationLocale = locale
    for (const invalidWeekday of ['x', -1, 7]) {
      const response = await put(makePut({ foo: 1, firstDayOfWeek: invalidWeekday, dateFormat: false }))

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error, fieldErrors: { form, firstDayOfWeek, dateFormat } })
    }
    expect(setValueMock).not.toHaveBeenCalled()
  })

  it('does not report expected client errors', async () => {
    await put(makePut({ timeZone: 'Mars/Olympus' }))
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated requests', async () => {
    authValue = null
    const response = await get(new Request('http://localhost/api/configs/date-locale'))
    expect(response.status).toBe(401)
  })

  it('normalizes and stores tenant-scoped settings through the registry guards and the update command', async () => {
    const response = await put(makePut({ dateFormat: 'DD.MM.YYYY', timeZone: 'europe/warsaw', firstDayOfWeek: 1, locale: 'auto' }))

    expect(response.status).toBe(200)
    expect(setValueMock).toHaveBeenCalledWith(
      'configs',
      'date_locale',
      {
        locale: null,
        dateFormat: 'dd.MM.yyyy',
        dateTimeFormat: null,
        timeFormat: null,
        timeZone: 'Europe/Warsaw',
        firstDayOfWeek: 1,
      },
      { tenantId },
    )
    expect(guardValidateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'configs.date_locale',
        resourceId: tenantId,
        operation: 'update',
      }),
    )
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'configs.date_locale.update',
      expect.objectContaining({
        input: expect.objectContaining({ tenantId }),
        ctx: expect.objectContaining({ auth: authValue }),
      }),
    )
    expect(guardAfterSuccessMock).toHaveBeenCalledWith(expect.objectContaining({ resourceKind: 'configs.date_locale' }))
  })

  it('stores the payload a registry guard rewrote, after validating it again', async () => {
    guardValidateMock.mockResolvedValue({ ok: true, modifiedPayload: { timeZone: 'asia/tokyo' } })
    const response = await put(makePut({ timeZone: 'UTC' }))
    expect(response.status).toBe(200)
    expect(setValueMock).toHaveBeenCalledWith('configs', 'date_locale', expect.objectContaining({ timeZone: 'Asia/Tokyo' }), { tenantId })
  })

  it('rejects a guard rewrite that no longer validates', async () => {
    guardValidateMock.mockResolvedValue({ ok: true, modifiedPayload: { dateFormat: 'dd<MM' } })
    const response = await put(makePut({ timeZone: 'UTC' }))
    expect(response.status).toBe(400)
    expect(setValueMock).not.toHaveBeenCalled()
  })

  it('returns field errors for an invalid zone or pattern and does not write', async () => {
    const response = await put(makePut({ timeZone: 'Mars/Olympus', dateFormat: 'dd<MM' }))
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(Object.keys(body.fieldErrors)).toEqual(expect.arrayContaining(['timeZone', 'dateFormat']))
    expect(setValueMock).not.toHaveBeenCalled()
  })

  it.each([undefined, 'plain text', '{"timeZone":', 'timeZone=UTC', 'null'])(
    'rejects a non-object request body (%s) without updating settings',
    async (body) => {
      const response = await put(new Request('http://localhost/api/configs/date-locale', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body,
      }))

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual(expect.objectContaining({
        fieldErrors: { form: expect.any(String) },
      }))
      expect(guardValidateMock).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
    },
  )

  it('accepts an explicit empty object as a reset', async () => {
    const response = await put(makePut({}))

    expect(response.status).toBe(200)
    expect(setValueMock).toHaveBeenCalledWith('configs', 'date_locale', {
      locale: null,
      dateFormat: null,
      dateTimeFormat: null,
      timeFormat: null,
      timeZone: null,
      firstDayOfWeek: null,
    }, { tenantId })
  })

  it('rejects unknown fields', async () => {
    const response = await put(makePut({ currency: 'EUR' }))
    expect(response.status).toBe(400)
    expect(setValueMock).not.toHaveBeenCalled()
  })

  it('rejects a second first save even when the earlier cache lookup missed the winning insert', async () => {
    const winner = storedRecord({ timeZone: 'Europe/Warsaw' })
    mutateScopedRecordMock.mockImplementation((_module, _name, _scope, mutate) => mutate(winner))
    const response = await put(makePut({ dateFormat: 'yyyy-MM-dd' }, {
      [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    }))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      code: 'optimistic_lock_conflict', currentUpdatedAt: winner.updatedAt,
    })
    expect(setValueMock).not.toHaveBeenCalled()
    expect(guardAfterSuccessMock).not.toHaveBeenCalled()
  })

  it('returns 409 when the settings changed since they were loaded', async () => {
    getRecordMock.mockResolvedValue(storedRecord({ timeZone: 'UTC' }, '2026-11-02T09:00:00.000Z'))
    const response = await put(
      makePut({ timeZone: 'Europe/Warsaw' }, { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-11-01T10:00:00.000Z' }),
    )
    expect(response.status).toBe(409)
    expect(setValueMock).not.toHaveBeenCalled()
  })

  it('stops when a registered mutation guard blocks the write', async () => {
    guardValidateMock.mockResolvedValue({ ok: false, status: 423, body: { error: 'Locked' } })
    const response = await put(makePut({ timeZone: 'UTC' }))
    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: 'Locked' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(setValueMock).not.toHaveBeenCalled()
    expect(guardAfterSuccessMock).not.toHaveBeenCalled()
  })

  it('answers with the status a command interceptor rejected the update with', async () => {
    commandBusExecuteMock.mockRejectedValue(
      new CommandInterceptorError('Blocked', { status: 422, body: { error: 'Settings are frozen' } }),
    )
    const response = await put(makePut({ timeZone: 'UTC' }))
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'Settings are frozen' })
    expect(guardAfterSuccessMock).not.toHaveBeenCalled()
  })

  describe('API-key callers', () => {
    const keyId = '55555555-5555-4555-8555-555555555555'
    const ownerId = '66666666-6666-4666-8666-666666666666'
    const gatedGuardValidateMock = jest.fn()
    const gatedGuard: MutationGuard = {
      id: 'test.date-locale-gated-guard',
      targetEntity: 'configs.date_locale',
      operations: ['update'],
      features: ['policy.date_locale.lock'],
      validate: (input) => gatedGuardValidateMock(input),
    }

    beforeEach(() => {
      authValue = { tenantId, sub: `api_key:${keyId}`, orgId: organizationId, isApiKey: true, keyId, userId: ownerId }
      registerMutationGuards([{ moduleId: 'test', guards: [registryGuard, gatedGuard] }])
      gatedGuardValidateMock.mockResolvedValue({ ok: false, status: 423, body: { error: 'Locked by policy' } })
    })

    it('reads tenant settings without looking up the key owner’s personal time zone', async () => {
      const response = await get(new Request('http://localhost/api/configs/date-locale'))

      expect(response.status).toBe(200)
      expect(getRecordMock).toHaveBeenCalledWith('configs', 'date_locale', { tenantId })
      expect(userTimeZoneLookupMock).not.toHaveBeenCalled()
    })

    it('evaluates mutation guards as the key principal, not its owner', async () => {
      getGrantedFeaturesMock.mockImplementation(async (principal: string) =>
        principal === `api_key:${keyId}` ? ['policy.date_locale.lock'] : [],
      )
      const response = await put(makePut({ timeZone: 'UTC' }))

      expect(getGrantedFeaturesMock).toHaveBeenCalledWith(`api_key:${keyId}`, { tenantId, organizationId })
      expect(getGrantedFeaturesMock).not.toHaveBeenCalledWith(ownerId, expect.anything())
      expect(guardValidateMock).toHaveBeenCalledWith(expect.objectContaining({ userId: `api_key:${keyId}` }))
      expect(response.status).toBe(423)
      expect(await response.json()).toEqual({ error: 'Locked by policy' })
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
    })

    it('does not run a feature-gated guard the key itself was not granted', async () => {
      getGrantedFeaturesMock.mockImplementation(async (principal: string) =>
        principal === ownerId ? ['policy.date_locale.lock'] : [],
      )
      const response = await put(makePut({ timeZone: 'UTC' }))

      expect(response.status).toBe(200)
      expect(gatedGuardValidateMock).not.toHaveBeenCalled()
      expect(setValueMock).toHaveBeenCalled()
    })
  })

  describe('authorized organization scope enforcement', () => {
    it('fails closed with 422 and clears om_selected_org on GET when selectionRejected is true', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [secondaryOrganizationId],
        allowedIds: [secondaryOrganizationId],
        tenantId,
        selectionRejected: true,
      })

      const response = await get(new Request('http://localhost/api/configs/date-locale'))

      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
      expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(getRecordMock).not.toHaveBeenCalled()
      expect(reportErrorMock).not.toHaveBeenCalled()
    })

    it('fails closed with 422 and does not clear cookie on PUT when selectionRejected is true', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [secondaryOrganizationId],
        allowedIds: [secondaryOrganizationId],
        tenantId,
        selectionRejected: true,
      })

      const response = await put(makePut({ timeZone: 'UTC' }))

      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
      expect(response.headers.get('set-cookie')).toBeNull()
      expect(resolveFeatureOrganizationAccessMock).not.toHaveBeenCalled()
      expect(guardValidateMock).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
      expect(reportErrorMock).not.toHaveBeenCalled()
    })

    it('fails closed with 403 without clearing cookie when selection was rejected only by feature scope', async () => {
      const featureRejectedScope = {
        selectedId: null,
        filterIds: [],
        allowedIds: [secondaryOrganizationId],
        tenantId,
        selectionRejected: true,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(featureRejectedScope)
      isSelectionRejectedByFeatureScopeMock.mockImplementation((scope: unknown) => scope === featureRejectedScope)

      const getRes = await get(new Request('http://localhost/api/configs/date-locale'))
      expect(getRes.status).toBe(403)
      expect(getRes.headers.get('set-cookie')).toBeNull()
      expect(getRecordMock).not.toHaveBeenCalled()

      const putRes = await put(makePut({ timeZone: 'UTC' }))
      expect(putRes.status).toBe(403)
      expect(putRes.headers.get('set-cookie')).toBeNull()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it.each([
      ['empty allowedIds', { selectedId: null, filterIds: [organizationId], allowedIds: [], tenantId }],
      ['empty filterIds', { selectedId: null, filterIds: [], allowedIds: null, tenantId }],
      ['missing scope tenantId', { selectedId: organizationId, filterIds: [organizationId], allowedIds: [organizationId], tenantId: null }],
      ['mismatched scope tenantId', { selectedId: organizationId, filterIds: [organizationId], allowedIds: [organizationId], tenantId: otherTenantId }],
      ['derived org outside allowedIds', { selectedId: organizationId, filterIds: [organizationId], allowedIds: [secondaryOrganizationId], tenantId }],
      ['derived org outside filterIds', { selectedId: organizationId, filterIds: [secondaryOrganizationId], allowedIds: [organizationId, secondaryOrganizationId], tenantId }],
    ])('fails closed with 403 on GET and PUT for %s without falling back to raw auth.orgId', async (_label, scope) => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue(scope)

      const getRes = await get(new Request('http://localhost/api/configs/date-locale'))
      expect(getRes.status).toBe(403)
      expect(getRecordMock).not.toHaveBeenCalled()

      const putRes = await put(makePut({ timeZone: 'UTC' }))
      expect(putRes.status).toBe(403)
      expect(guardValidateMock).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
    })

    it('stamps authorized selected organization instead of raw home auth.orgId on PUT guards and command context', async () => {
      const scope = {
        selectedId: secondaryOrganizationId,
        filterIds: [secondaryOrganizationId],
        allowedIds: [secondaryOrganizationId],
        tenantId,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(scope)

      const response = await put(makePut({ timeZone: 'UTC' }))

      expect(response.status).toBe(200)
      expect(getGrantedFeaturesMock).toHaveBeenCalledWith(userId, {
        tenantId,
        organizationId: secondaryOrganizationId,
      })
      expect(guardValidateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId,
          organizationId: secondaryOrganizationId,
          userId,
        }),
      )
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        'configs.date_locale.update',
        expect.objectContaining({
          input: expect.objectContaining({ tenantId }),
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ sub: userId, tenantId, orgId: secondaryOrganizationId }),
            organizationScope: scope,
            selectedOrganizationId: secondaryOrganizationId,
            organizationIds: [secondaryOrganizationId],
          }),
        }),
      )
    })

    it('preserves superadmin / All Organizations tenant-wide behavior without leaking raw home auth.orgId', async () => {
      authValue = { tenantId, sub: userId, orgId: organizationId, isSuperAdmin: true }
      const allOrgsScope = {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(allOrgsScope)

      const getRes = await get(new Request('http://localhost/api/configs/date-locale'))
      expect(getRes.status).toBe(200)

      const putRes = await put(makePut({ timeZone: 'UTC' }))
      expect(putRes.status).toBe(200)
      expect(guardValidateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId,
          organizationId: null,
          userId,
        }),
      )
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        'configs.date_locale.update',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ sub: userId, tenantId, orgId: null, isSuperAdmin: true }),
            organizationScope: allOrgsScope,
            selectedOrganizationId: null,
            organizationIds: null,
          }),
        }),
      )
    })

    it('derives single allowed organization from filterIds when selectedId is null and never falls back to raw auth.orgId', async () => {
      const singleScope = {
        selectedId: null,
        filterIds: [secondaryOrganizationId],
        allowedIds: [secondaryOrganizationId],
        tenantId,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(singleScope)

      const putRes = await put(makePut({ timeZone: 'UTC' }))
      expect(putRes.status).toBe(200)
      expect(guardValidateMock).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: secondaryOrganizationId }),
      )
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        'configs.date_locale.update',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ orgId: secondaryOrganizationId }),
            selectedOrganizationId: secondaryOrganizationId,
            organizationIds: [secondaryOrganizationId],
          }),
        }),
      )
    })

    it('keeps organizationId null with multi-org filterIds when selectedId is null instead of falling back to home auth.orgId', async () => {
      const multiScope = {
        selectedId: null,
        filterIds: [secondaryOrganizationId, tertiaryOrganizationId],
        allowedIds: [secondaryOrganizationId, tertiaryOrganizationId],
        tenantId,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(multiScope)

      const putRes = await put(makePut({ timeZone: 'UTC' }))
      expect(putRes.status).toBe(200)
      expect(guardValidateMock).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: null }),
      )
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        'configs.date_locale.update',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ orgId: null }),
            selectedOrganizationId: null,
            organizationIds: [secondaryOrganizationId, tertiaryOrganizationId],
          }),
        }),
      )
    })

    it('still enforces requireTenantWideWriteAccess on PUT for org-restricted callers', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: secondaryOrganizationId,
        filterIds: [secondaryOrganizationId],
        allowedIds: [secondaryOrganizationId],
        tenantId,
      })
      resolveFeatureOrganizationAccessMock.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: () => [secondaryOrganizationId],
      })

      const response = await put(makePut({ timeZone: 'UTC' }))

      expect(response.status).toBe(403)
      expect(guardValidateMock).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
    })

    it('derives single allowed organization from allowedIds when selectedId and filterIds are null', async () => {
      const allowedOnlyScope = {
        selectedId: null,
        filterIds: null,
        allowedIds: [secondaryOrganizationId],
        tenantId,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(allowedOnlyScope)

      const putRes = await put(makePut({ timeZone: 'UTC' }))
      expect(putRes.status).toBe(200)
      expect(guardValidateMock).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: secondaryOrganizationId }),
      )
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        'configs.date_locale.update',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ orgId: secondaryOrganizationId }),
            selectedOrganizationId: secondaryOrganizationId,
            organizationIds: [secondaryOrganizationId],
          }),
        }),
      )
    })

    it('enforces selectionRejected and authorized selected organization for API-key callers', async () => {
      const keyId = '55555555-5555-4555-8555-555555555555'
      const ownerId = '66666666-6666-4666-8666-666666666666'
      authValue = { tenantId, sub: `api_key:${keyId}`, orgId: organizationId, isApiKey: true, keyId, userId: ownerId }

      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: null,
        filterIds: [secondaryOrganizationId],
        allowedIds: [secondaryOrganizationId],
        tenantId,
        selectionRejected: true,
      })

      const rejectedGet = await get(new Request('http://localhost/api/configs/date-locale'))
      expect(rejectedGet.status).toBe(422)
      expect(rejectedGet.headers.get('set-cookie')).toContain('om_selected_org=;')

      const rejectedPut = await put(makePut({ timeZone: 'UTC' }))
      expect(rejectedPut.status).toBe(422)
      expect(rejectedPut.headers.get('set-cookie')).toBeNull()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()

      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        selectedId: secondaryOrganizationId,
        filterIds: [secondaryOrganizationId],
        allowedIds: [secondaryOrganizationId],
        tenantId,
      })

      const allowedPut = await put(makePut({ timeZone: 'UTC' }))
      expect(allowedPut.status).toBe(200)
      expect(getGrantedFeaturesMock).toHaveBeenCalledWith(`api_key:${keyId}`, {
        tenantId,
        organizationId: secondaryOrganizationId,
      })
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        'configs.date_locale.update',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ sub: `api_key:${keyId}`, orgId: secondaryOrganizationId }),
            selectedOrganizationId: secondaryOrganizationId,
            organizationIds: [secondaryOrganizationId],
          }),
        }),
      )
    })
  })
})
