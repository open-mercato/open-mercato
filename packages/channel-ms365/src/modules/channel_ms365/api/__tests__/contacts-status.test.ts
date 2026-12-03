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
const findActiveContactImportForUserMock = jest.fn()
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
}))
jest.mock('../../lib/contact-import-store', () => ({
  ...jest.requireActual('../../lib/contact-import-store'),
  findActiveContactImportForUser: (...args: unknown[]) => findActiveContactImportForUserMock(...args),
}))

import { GET, metadata } from '../contacts/status/route'

const ALL_FEATURES = [
  'channel_ms365.contacts.import',
  'customers.people.view',
  'customers.people.manage',
  'customers.companies.view',
  'customers.companies.manage',
  'progress.view',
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

function request(): Request {
  return new Request('http://localhost/api/channel_ms365/contacts/status')
}

describe('GET /api/channel_ms365/contacts/status', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    scope = { selectedId: ORG, filterIds: [ORG], allowedIds: [ORG], tenantId: TENANT }
    findActiveContactImportForUserMock.mockResolvedValue(null)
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
      gateCode: null,
      crmAvailable: true,
      canViewCrm: true,
      canImport: true,
      canCreateCompanies: true,
      canViewProgress: true,
      activeImport: null,
    })
    expect(resolveContactsAccessMock).toHaveBeenCalledWith(
      { tenantId: TENANT, organizationId: ORG, userId: USER },
      expect.objectContaining({ credentialsService: null }),
    )
  })

  it('reports permissions and gates without failing', async () => {
    setup({ features: ['channel_ms365.contacts.import', 'customers.people.view', 'customers.companies.view'], matchService: false })
    resolveContactsAccessMock.mockResolvedValue(deniedAccess('contacts_import_disabled'))
    const body = await readJson(await GET(request(), routeContext()))
    expect(body).toMatchObject({
      channel: { id: CHANNEL_ID },
      contactsImportEnabled: false,
      crmAvailable: false,
      canViewCrm: true,
      canImport: false,
      canCreateCompanies: false,
      canViewProgress: false,
      gateCode: 'contacts_import_disabled',
    })
  })

  it('reports no channel when the mailbox is not connected', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(deniedAccess('channel_not_connected'))
    const body = await readJson(await GET(request(), routeContext()))
    expect(body.channel).toBeNull()
  })

  it('answers 409 channel_in_other_organization with the home organization', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(deniedAccess('channel_in_other_organization'))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(409)
    expect(await readJson(response)).toMatchObject({ code: 'channel_in_other_organization', organizationId: OTHER_ORG })
  })

  it('returns the active import with its effective status', async () => {
    const progressService = { getJob: jest.fn(async () => ({ status: 'pending', cancelRequestedAt: null })) }
    setup({ progressService })
    resolveContactsAccessMock.mockResolvedValue(grantedAccess())
    findActiveContactImportForUserMock.mockResolvedValue(importRow({ status: 'running', updatedAt: new Date() }))
    const body = await readJson(await GET(request(), routeContext()))
    expect(body.activeImport).toEqual({ id: IMPORT_ID, progressJobId: JOB_ID, effectiveStatus: 'running' })
    expect(progressService.getJob).toHaveBeenCalledWith(JOB_ID, { tenantId: TENANT, organizationId: ORG, userId: USER })
  })

  it('does not report a stale import as active once it is effectively terminal', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(grantedAccess())
    findActiveContactImportForUserMock.mockResolvedValue(
      importRow({ status: 'queued', updatedAt: new Date(Date.now() - 31 * 60 * 1000) }),
    )
    const body = await readJson(await GET(request(), routeContext()))
    expect(body.activeImport).toBeNull()
  })

  it('does not report a queued import cancelled from the top bar as active', async () => {
    setup({ progressService: { getJob: jest.fn(async () => ({ status: 'cancelled', cancelRequestedAt: new Date() })) } })
    resolveContactsAccessMock.mockResolvedValue(grantedAccess())
    findActiveContactImportForUserMock.mockResolvedValue(importRow({ status: 'queued', updatedAt: new Date() }))
    const body = await readJson(await GET(request(), routeContext()))
    expect(body.activeImport).toBeNull()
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
