import fs from 'node:fs'
import {
  registerCrossProcessEventListener,
  registerGlobalEventTap,
} from '@open-mercato/events/bus'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { DELETE, GET } from '../route'

jest.mock('node:fs', () => ({
  existsSync: jest.fn(),
  readFileSync: jest.fn(),
  mkdirSync: jest.fn(),
  appendFileSync: jest.fn(),
  writeFileSync: jest.fn(),
}))
jest.mock('@open-mercato/events/bus', () => ({
  CROSS_PROCESS_EVENT_INSTANCE_ID: 'local',
  registerCrossProcessEventListener: jest.fn(),
  registerGlobalEventTap: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: jest.fn() })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
  resolveAuthorizedOrganizationIdForRequest: jest.fn(),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

const auth = { sub: 'viewer', tenantId: 'test-tenant', orgId: 'test-org' }
const selectedOrg = 'selected-org'
const getRequest = new Request('http://localhost/api/example/qa-events', { method: 'GET' })
const deleteRequest = new Request('http://localhost/api/example/qa-events', { method: 'DELETE' })

function expectNoCaptureSideEffects() {
  expect(registerGlobalEventTap).not.toHaveBeenCalled()
  expect(registerCrossProcessEventListener).not.toHaveBeenCalled()
  expect(fs.existsSync).not.toHaveBeenCalled()
  expect(fs.readFileSync).not.toHaveBeenCalled()
  expect(fs.mkdirSync).not.toHaveBeenCalled()
  expect(fs.appendFileSync).not.toHaveBeenCalled()
  expect(fs.writeFileSync).not.toHaveBeenCalled()
}

describe('QA events route', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.replaceProperty(process, 'env', { ...process.env })
    delete process.env.OM_INTEGRATION_TEST
    Reflect.deleteProperty(globalThis, '__exampleCapturedQaEvents__')
    Reflect.deleteProperty(globalThis, '__exampleCapturedQaEventsTap__')
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: auth.orgId,
      filterIds: [auth.orgId],
      allowedIds: [auth.orgId],
      tenantId: auth.tenantId,
    })
    jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockResolvedValue(auth.orgId)
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(false)
    jest.mocked(resolveTranslations).mockResolvedValue({
      translate: (_key: string, fallback?: string) => fallback ?? _key,
    } as Awaited<ReturnType<typeof resolveTranslations>>)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    Reflect.deleteProperty(globalThis, '__exampleCapturedQaEvents__')
    Reflect.deleteProperty(globalThis, '__exampleCapturedQaEventsTap__')
  })

  describe.each([
    ['GET', GET, getRequest],
    ['DELETE', DELETE, deleteRequest],
  ] as const)('%s', (method, handler, req) => {
    it.each([undefined, 'false', 'invalid'])('returns 404 with integration flag %s', async (flag) => {
      if (flag !== undefined) process.env.OM_INTEGRATION_TEST = flag
      jest.mocked(getAuthFromRequest).mockResolvedValue(auth)

      expect((await handler(req)).status).toBe(404)
      expect(getAuthFromRequest).not.toHaveBeenCalled()
      expectNoCaptureSideEffects()
    })

    it.each([null, { ...auth, sub: '' }, { ...auth, tenantId: null }])(
      'requires scoped authentication before initializing capture (%j)',
      async (authContext) => {
        process.env.OM_INTEGRATION_TEST = 'true'
        jest.mocked(getAuthFromRequest).mockResolvedValue(authContext as typeof auth | null)

        expect((await handler(req)).status).toBe(401)
        expectNoCaptureSideEffects()
      },
    )

    it('fails closed with 403 before initializing capture when organization scope is empty', async () => {
      process.env.OM_INTEGRATION_TEST = 'true'
      jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId: auth.tenantId,
      })

      expect((await handler(req)).status).toBe(403)
      expectNoCaptureSideEffects()
    })

    it('fails closed with 422 before initializing capture when organization selection is rejected', async () => {
      process.env.OM_INTEGRATION_TEST = 'true'
      jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
        selectedId: null,
        filterIds: [],
        allowedIds: [selectedOrg],
        tenantId: auth.tenantId,
        selectionRejected: true,
      })

      const response = await handler(req)
      expect(response.status).toBe(422)
      await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      if (method === 'GET') {
        expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
      } else {
        expect(response.headers.get('set-cookie')).toBeNull()
      }
      expectNoCaptureSideEffects()
    })
  })

  it('keeps scoped reads and cleanup available in integration mode', async () => {
    process.env.OM_INTEGRATION_TEST = 'true'
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
    const scoped = {
      event: 'example.fixture.updated',
      payload: { tenantId: auth.tenantId, organizationId: auth.orgId },
      capturedAt: '2026-01-01T00:00:00.000Z',
    }
    const otherScope = { ...scoped, payload: { ...scoped.payload, organizationId: 'other-org' } }
    jest.mocked(fs.existsSync).mockReturnValue(true)
    jest.mocked(fs.readFileSync).mockReturnValue(`${JSON.stringify(scoped)}\n${JSON.stringify(otherScope)}\n`)

    const list = await GET(getRequest)
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual({ items: [scoped] })

    const clear = await DELETE(deleteRequest)
    expect(clear.status).toBe(200)
    expect(await clear.json()).toEqual({ ok: true })
    expect(fs.writeFileSync).toHaveBeenCalledWith(expect.any(String), `${JSON.stringify(otherScope)}\n`, 'utf8')
    expect(registerGlobalEventTap).toHaveBeenCalledTimes(1)
    expect(registerCrossProcessEventListener).toHaveBeenCalledTimes(1)
  })

  it('scopes reads and cleanup to the authorized selected organization rather than home auth.orgId', async () => {
    process.env.OM_INTEGRATION_TEST = 'true'
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: selectedOrg,
      filterIds: [selectedOrg],
      allowedIds: [selectedOrg],
      tenantId: auth.tenantId,
    })
    jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockResolvedValue(selectedOrg)

    const homeOrgEvent = {
      event: 'example.fixture.updated',
      payload: { tenantId: auth.tenantId, organizationId: auth.orgId },
      capturedAt: '2026-01-01T00:00:00.000Z',
    }
    const selectedOrgEvent = {
      ...homeOrgEvent,
      payload: { tenantId: auth.tenantId, organizationId: selectedOrg },
    }
    jest.mocked(fs.existsSync).mockReturnValue(true)
    jest.mocked(fs.readFileSync).mockReturnValue(`${JSON.stringify(homeOrgEvent)}\n${JSON.stringify(selectedOrgEvent)}\n`)

    const list = await GET(getRequest)
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual({ items: [selectedOrgEvent] })

    const clear = await DELETE(deleteRequest)
    expect(clear.status).toBe(200)
    expect(fs.writeFileSync).toHaveBeenCalledWith(expect.any(String), `${JSON.stringify(homeOrgEvent)}\n`, 'utf8')
  })

  it('stops persisting events when an installed tap runs outside integration mode', async () => {
    process.env.OM_INTEGRATION_TEST = 'true'
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
    await GET(getRequest)

    const [[captureLocalEvent]] = jest.mocked(registerGlobalEventTap).mock.calls
    const [[captureRelayedEvent]] = jest.mocked(registerCrossProcessEventListener).mock.calls
    const fixture = {
      event: 'example.fixture.updated',
      payload: { tenantId: auth.tenantId, organizationId: auth.orgId },
      originPid: 100,
      originInstanceId: 'fixture-worker',
    }
    await captureLocalEvent(fixture.event, fixture.payload)
    await captureRelayedEvent(fixture)
    expect(fs.appendFileSync).toHaveBeenCalledTimes(2)

    delete process.env.OM_INTEGRATION_TEST
    await captureLocalEvent(fixture.event, fixture.payload)
    await captureRelayedEvent(fixture)
    expect(fs.appendFileSync).toHaveBeenCalledTimes(2)
  })
})
