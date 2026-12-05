/** @jest-environment node */

import {
  CHANNEL_ID,
  IMPORT_ID,
  JOB_ID,
  ORG,
  OTHER_ORG,
  TENANT,
  USER,
  createContainer,
  createEm,
  createRbac,
  deniedAccess,
  grantedAccess,
  importRow,
  readJson,
  routeContext,
} from './harness'

const resolveContactsAccessMock = jest.fn()
const resolveContactsImportEnabledMock = jest.fn()
const findLatestContactImportForUserMock = jest.fn()
const reportErrorMock = jest.fn()
let container = createContainer({})
let scope: Record<string, unknown> = { selectedId: ORG, filterIds: [ORG], allowedIds: [ORG], tenantId: TENANT }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => scope),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))
jest.mock('../../lib/contacts-access', () => ({
  ...jest.requireActual('../../lib/contacts-access'),
  resolveContactsAccess: (...args: unknown[]) => resolveContactsAccessMock(...args),
  resolveContactsImportEnabled: (...args: unknown[]) => resolveContactsImportEnabledMock(...args),
}))
jest.mock('../../lib/contact-import-store', () => ({
  ...jest.requireActual('../../lib/contact-import-store'),
  findLatestContactImportForUser: (...args: unknown[]) => findLatestContactImportForUserMock(...args),
}))

import { GET, metadata } from '../contacts/status/route'

const ALL_FEATURES = [
  'channel_ms365.contacts.import',
  'customers.people.view',
  'customers.people.manage',
  'customers.companies.view',
  'customers.companies.manage',
  'progress.view',
  'channel_ms365.configure',
]

function setup(options: { features?: string[]; matchService?: boolean; progressService?: unknown } = {}) {
  const services: Record<string, unknown> = {
    em: createEm(),
    rbacService: createRbac(options.features ?? ALL_FEATURES),
  }
  if (options.matchService !== false) services.customerContactMatchService = { matchContacts: jest.fn() }
  if (options.progressService !== undefined) services.progressService = options.progressService
  container = createContainer(services)
  return services
}

function request(query = ''): Request {
  return new Request(`http://localhost/api/channel_ms365/contacts/status${query}`)
}

describe('GET /api/channel_ms365/contacts/status', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    scope = { selectedId: ORG, filterIds: [ORG], allowedIds: [ORG], tenantId: TENANT }
    findLatestContactImportForUserMock.mockResolvedValue(null)
  })

  it('requires only the contacts import feature', () => {
    expect(metadata).toEqual({ GET: { requireAuth: true, requireFeatures: ['channel_ms365.contacts.import'] } })
  })

  it('reports a ready caller with every permission', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(grantedAccess())
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await readJson(response)).toEqual({
      channel: { id: CHANNEL_ID, email: 'alice@contoso.com', status: 'connected' },
      contactsImportEnabled: true,
      scopeGranted: true,
      crmAvailable: true,
      canViewCrm: true,
      canImport: true,
      canCreateCompanies: true,
      canViewProgress: true,
      canConfigure: true,
      latestImport: null,
      gate: null,
    })
    expect(resolveContactsAccessMock).toHaveBeenCalledWith(
      { tenantId: TENANT, organizationId: ORG, userId: USER },
      expect.objectContaining({ credentialsService: null }),
    )
    expect(findLatestContactImportForUserMock).toHaveBeenCalledWith(expect.anything(), {
      tenantId: TENANT,
      organizationId: ORG,
      userId: USER,
    })
  })

  it('reports permissions and the access gate without failing', async () => {
    setup({ features: ['channel_ms365.contacts.import', 'customers.people.view', 'customers.companies.view'] })
    resolveContactsAccessMock.mockResolvedValue(deniedAccess('contacts_import_disabled'))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(200)
    expect(await readJson(response)).toMatchObject({
      channel: { id: CHANNEL_ID },
      contactsImportEnabled: false,
      crmAvailable: true,
      canViewCrm: true,
      canImport: false,
      canCreateCompanies: false,
      canViewProgress: false,
      canConfigure: false,
      gate: { code: 'contacts_import_disabled' },
    })
  })

  it('reports crm_unavailable as the first gate, ahead of any access gate', async () => {
    setup({ matchService: false })
    resolveContactsAccessMock.mockResolvedValue(deniedAccess('channel_not_connected'))
    const body = await readJson(await GET(request(), routeContext()))
    expect(body).toMatchObject({ crmAvailable: false, gate: { code: 'crm_unavailable' }, channel: null })
  })

  it.each([
    'channel_not_connected',
    'channel_without_organization',
    'reauth_required',
    'contacts_scope_missing',
  ] as const)('reports %s as a 200 gate without an organization id', async (code) => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(deniedAccess(code))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(200)
    expect((await readJson(response)).gate).toEqual({ code })
  })

  it('reports channel_in_other_organization as a 200 gate with the mailbox organization', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(deniedAccess('channel_in_other_organization'))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(200)
    expect(await readJson(response)).toMatchObject({
      gate: { code: 'channel_in_other_organization', organizationId: OTHER_ORG },
      channel: { id: CHANNEL_ID },
    })
  })

  it('reports no channel when the mailbox is not connected', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(deniedAccess('channel_not_connected'))
    const body = await readJson(await GET(request(), routeContext()))
    expect(body.channel).toBeNull()
  })

  it('returns the newest import with its effective status and updatedAt', async () => {
    const progressService = { getJob: jest.fn(async () => ({ status: 'pending', cancelRequestedAt: null })) }
    setup({ progressService })
    resolveContactsAccessMock.mockResolvedValue(grantedAccess())
    const updatedAt = new Date()
    findLatestContactImportForUserMock.mockResolvedValue(importRow({ status: 'running', updatedAt }))
    const body = await readJson(await GET(request(), routeContext()))
    expect(body.latestImport).toEqual({
      id: IMPORT_ID,
      progressJobId: JOB_ID,
      effectiveStatus: 'running',
      updatedAt: updatedAt.toISOString(),
    })
    expect(progressService.getJob).toHaveBeenCalledWith(JOB_ID, { tenantId: TENANT, organizationId: ORG, userId: USER })
  })

  it('returns a terminal newest import so the page can show its result panel', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(grantedAccess())
    const updatedAt = new Date('2026-12-02T10:05:00.000Z')
    findLatestContactImportForUserMock.mockResolvedValue(importRow({ status: 'completed', progressJobId: null, updatedAt }))
    const body = await readJson(await GET(request(), routeContext()))
    expect(body.latestImport).toEqual({
      id: IMPORT_ID,
      progressJobId: null,
      effectiveStatus: 'completed',
      updatedAt: '2026-12-02T10:05:00.000Z',
    })
  })

  it('reports a dead running import by its effective status', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(grantedAccess())
    findLatestContactImportForUserMock.mockResolvedValue(
      importRow({ status: 'running', updatedAt: new Date(Date.now() - 6 * 60 * 1000) }),
    )
    const body = await readJson(await GET(request(), routeContext()))
    expect(body.latestImport).toMatchObject({ id: IMPORT_ID, effectiveStatus: 'failed' })
  })

  it('reports a queued import cancelled from the top bar as cancelled', async () => {
    setup({ progressService: { getJob: jest.fn(async () => ({ status: 'cancelled', cancelRequestedAt: new Date() })) } })
    resolveContactsAccessMock.mockResolvedValue(grantedAccess())
    findLatestContactImportForUserMock.mockResolvedValue(importRow({ status: 'queued', updatedAt: new Date() }))
    const body = await readJson(await GET(request(), routeContext()))
    expect(body.latestImport).toMatchObject({ effectiveStatus: 'cancelled' })
  })

  describe('summary=1', () => {
    it('returns only the flag and canConfigure, without reading the mailbox, credentials or imports', async () => {
      setup({ features: ['channel_ms365.contacts.import'] })
      resolveContactsImportEnabledMock.mockResolvedValue(true)
      const response = await GET(request('?summary=1'), routeContext())
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      expect(await readJson(response)).toEqual({ contactsImportEnabled: true, canConfigure: false })
      expect(resolveContactsImportEnabledMock).toHaveBeenCalledWith({ tenantId: TENANT, organizationId: ORG }, null)
      expect(resolveContactsAccessMock).not.toHaveBeenCalled()
      expect(findLatestContactImportForUserMock).not.toHaveBeenCalled()
    })

    it('reports canConfigure for an administrator while the flag is off', async () => {
      setup()
      resolveContactsImportEnabledMock.mockResolvedValue(false)
      expect(await readJson(await GET(request('?summary=1'), routeContext()))).toEqual({
        contactsImportEnabled: false,
        canConfigure: true,
      })
    })

    it('rejects an invalid summary value', async () => {
      setup()
      const response = await GET(request('?summary=yes'), routeContext())
      expect(response.status).toBe(400)
      expect(await readJson(response)).toMatchObject({ code: 'validation_failed' })
    })
  })

  it('answers 401 without an authenticated caller', async () => {
    setup()
    const response = await GET(request(), routeContext({ auth: null }))
    expect(response.status).toBe(401)
  })

  it('answers 400 organization_scope_required without a single organization', async () => {
    setup()
    scope = { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT }
    const response = await GET(request(), routeContext({ auth: { sub: USER, tenantId: TENANT, orgId: null } }))
    expect(response.status).toBe(400)
    expect(await readJson(response)).toMatchObject({ code: 'organization_scope_required' })
  })

  it('reports unexpected errors and answers 500', async () => {
    setup()
    resolveContactsAccessMock.mockRejectedValue(new Error('boom'))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(500)
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'channel_ms365', code: 'channel_ms365.contacts_status_failed' }),
    )
  })
})
