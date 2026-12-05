/** @jest-environment node */

import {
  CHANNEL_ID,
  COMPANY_ID,
  IMPORT_ID,
  JOB_ID,
  ORG,
  OTHER_COMPANY_ID,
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
const createContactImportMock = jest.fn()
const failQueuedContactImportMock = jest.fn()
const findActiveContactImportForUserMock = jest.fn()
const setContactImportProgressJobMock = jest.fn()
const reconcileContactImportsMock = jest.fn()
const enqueueContactsImportJobMock = jest.fn()
const ensureRetentionScheduleMock = jest.fn()
const runRouteMutationGuardsMock = jest.fn()
const runAfterSuccessMock = jest.fn()
const reportErrorMock = jest.fn()
let container = createContainer({})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: '22222222-2222-4222-8222-222222222222',
    filterIds: null,
    allowedIds: null,
    tenantId: '11111111-1111-4111-8111-111111111111',
  })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => (key === 'channel_ms365.contactsImport.jobName' ? 'Import kontaktów' : fallback ?? key),
  })),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))
jest.mock('../../lib/contacts-access', () => ({
  ...jest.requireActual('../../lib/contacts-access'),
  resolveContactsAccess: (...args: unknown[]) => resolveContactsAccessMock(...args),
}))
jest.mock('../../lib/contact-import-store', () => ({
  ...jest.requireActual('../../lib/contact-import-store'),
  createContactImport: (...args: unknown[]) => createContactImportMock(...args),
  failQueuedContactImport: (...args: unknown[]) => failQueuedContactImportMock(...args),
  findActiveContactImportForUser: (...args: unknown[]) => findActiveContactImportForUserMock(...args),
  setContactImportProgressJob: (...args: unknown[]) => setContactImportProgressJobMock(...args),
}))
jest.mock('../../lib/contact-import-reconciliation', () => ({
  ...jest.requireActual('../../lib/contact-import-reconciliation'),
  reconcileContactImports: (...args: unknown[]) => reconcileContactImportsMock(...args),
}))
jest.mock('../../lib/contacts-import-queue', () => ({
  ...jest.requireActual('../../lib/contacts-import-queue'),
  enqueueContactsImportJob: (...args: unknown[]) => enqueueContactsImportJobMock(...args),
}))
jest.mock('../../lib/contacts-import-retention-schedule', () => ({
  ensureContactsImportRetentionSchedule: (...args: unknown[]) => ensureRetentionScheduleMock(...args),
}))

import { POST, metadata } from '../contacts/imports/route'
import { MAX_ITEMS_PER_IMPORT } from '../../data/validators'
import { contactsImportErrorFallback } from '../../lib/contacts-import-messages'

const IMPORTER_FEATURES = [
  'channel_ms365.contacts.import',
  'customers.people.manage',
  'customers.companies.manage',
]

function createProgressService() {
  return {
    createJob: jest.fn(async () => ({ id: JOB_ID })),
    failJob: jest.fn(async () => ({})),
    markCancelled: jest.fn(async () => ({})),
  }
}

function setup(options: {
  features?: string[]
  matchService?: boolean
  liveCompanies?: string[]
  progressService?: ReturnType<typeof createProgressService> | null
  rateLimiter?: unknown
} = {}) {
  const em = createEm()
  const progressService = options.progressService === undefined ? createProgressService() : options.progressService
  const matchService = {
    matchContacts: jest.fn(),
    filterLivePersonIds: jest.fn(),
    filterLiveCompanyIds: jest.fn(async (ids: string[]) => ids.filter((id) => (options.liveCompanies ?? [COMPANY_ID]).includes(id))),
  }
  const services: Record<string, unknown> = { em, rbacService: createRbac(options.features ?? IMPORTER_FEATURES) }
  if (options.matchService !== false) services.customerContactMatchService = matchService
  if (progressService) services.progressService = progressService
  if (options.rateLimiter) services.rateLimiterService = options.rateLimiter
  container = createContainer(services)
  return { em, progressService, matchService }
}

function request(body: unknown): Request {
  return new Request('http://localhost/api/channel_ms365/contacts/imports', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const validItems = [
  { contactId: 'c-1', company: { action: 'link', companyEntityId: COMPANY_ID } },
  { contactId: 'c-2', company: { action: 'create', name: '  Globex  ', domain: ' WWW.Globex.example. ' }, nameOverride: { firstName: ' Jan ', lastName: 'Kowalski' } },
  { contactId: 'c-3', company: { action: 'none' }, confirmNoDuplicate: true },
]

describe('POST /api/channel_ms365/contacts/imports', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolveContactsAccessMock.mockResolvedValue(grantedAccess())
    runRouteMutationGuardsMock.mockResolvedValue({ ok: true, runAfterSuccess: runAfterSuccessMock })
    reconcileContactImportsMock.mockResolvedValue({ failed: [], cancelled: [] })
    findActiveContactImportForUserMock.mockResolvedValue(null)
    createContactImportMock.mockResolvedValue({ ok: true, record: importRow() })
    setContactImportProgressJobMock.mockResolvedValue(true)
    enqueueContactsImportJobMock.mockResolvedValue('queue-job-1')
    ensureRetentionScheduleMock.mockResolvedValue('registered')
    failQueuedContactImportMock.mockResolvedValue(true)
  })

  it('requires the import feature and people management', () => {
    expect(metadata.POST.requireFeatures).toEqual(['channel_ms365.contacts.import', 'customers.people.manage'])
  })

  it('queues an import and answers 202 with the progress job', async () => {
    const { progressService, em, matchService } = setup()
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(202)
    expect(await readJson(response)).toEqual({ importId: IMPORT_ID, progressJobId: JOB_ID })

    expect(matchService.filterLiveCompanyIds).toHaveBeenCalledWith([COMPANY_ID], { tenantId: TENANT, organizationId: ORG })
    expect(runRouteMutationGuardsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({ tenantId: TENANT, organizationId: ORG, userId: USER }),
        input: expect.objectContaining({ resourceKind: 'channel_ms365.contact_import', operation: 'create' }),
      }),
    )
    expect(reconcileContactImportsMock).toHaveBeenCalledWith(em, {
      scope: { tenantId: TENANT, organizationId: ORG },
      userId: USER,
      progressService,
    })
    expect(createContactImportMock).toHaveBeenCalledWith(em, {
      tenantId: TENANT,
      organizationId: ORG,
      userId: USER,
      channelId: CHANNEL_ID,
      items: [
        { contactId: 'c-1', company: { action: 'link', companyEntityId: COMPANY_ID } },
        { contactId: 'c-2', company: { action: 'create', name: 'Globex', domain: 'globex.example' }, nameOverride: { firstName: 'Jan', lastName: 'Kowalski' } },
        { contactId: 'c-3', company: { action: 'none' }, confirmNoDuplicate: true },
      ],
    })
    expect(progressService!.createJob).toHaveBeenCalledWith(
      {
        jobType: 'channel_ms365.contacts_import',
        name: 'Import kontaktów',
        totalCount: 3,
        cancellable: true,
        meta: { phase: 'queued', importId: IMPORT_ID },
      },
      { tenantId: TENANT, organizationId: ORG, userId: USER },
    )
    expect(setContactImportProgressJobMock).toHaveBeenCalledWith(em, {
      tenantId: TENANT,
      organizationId: ORG,
      importId: IMPORT_ID,
      progressJobId: JOB_ID,
    })
    expect(enqueueContactsImportJobMock).toHaveBeenCalledWith({
      importId: IMPORT_ID,
      scope: { tenantId: TENANT, organizationId: ORG, userId: USER },
    })
    expect(runAfterSuccessMock).toHaveBeenCalledWith(IMPORT_ID)
    expect(ensureRetentionScheduleMock).toHaveBeenCalledWith(container, { tenantId: TENANT, organizationId: ORG })
  })

  it('applies a guard-modified payload', async () => {
    setup()
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      modifiedPayload: { items: [{ contactId: 'c-9', company: { action: 'none' } }] },
      runAfterSuccess: runAfterSuccessMock,
    })
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(202)
    expect(createContactImportMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      items: [{ contactId: 'c-9', company: { action: 'none' } }],
    }))
  })

  it('returns the guard rejection as is', async () => {
    setup()
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: false,
      errorStatus: 423,
      errorBody: { error: 'Locked' },
      response: Response.json({ error: 'Locked' }, { status: 423 }),
    })
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(423)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ error: 'Locked' })
    expect(createContactImportMock).not.toHaveBeenCalled()
  })

  it.each([
    ['no items', { items: [] }, 'items'],
    ['too many items', { items: Array.from({ length: MAX_ITEMS_PER_IMPORT + 1 }, (_, index) => ({ contactId: `c-${index}`, company: { action: 'none' } })) }, 'items'],
    ['duplicate contactId', { items: [{ contactId: 'c-1', company: { action: 'none' } }, { contactId: 'c-1', company: { action: 'none' } }] }, 'items.1.contactId'],
    ['tenant in body', { items: validItems, tenantId: TENANT }, 'body'],
    ['unknown item key', { items: [{ contactId: 'c-1', company: { action: 'none' }, organizationId: ORG }] }, 'items.0'],
    ['blank company name', { items: [{ contactId: 'c-1', company: { action: 'create', name: '   ', domain: 'acme.example' } }] }, 'items.0.company.name'],
    ['create without the reviewed domain', { items: [{ contactId: 'c-1', company: { action: 'create', name: 'Acme' } }] }, 'items.0.company.domain'],
    ['a reviewed domain that is not a domain', { items: [{ contactId: 'c-1', company: { action: 'create', name: 'Acme', domain: 'not a domain' } }] }, 'items.0.company.domain'],
    ['a reviewed domain over 200 characters', { items: [{ contactId: 'c-1', company: { action: 'create', name: 'Acme', domain: `${'a'.repeat(200)}.example` } }] }, 'items.0.company.domain'],
    ['non-uuid company', { items: [{ contactId: 'c-1', company: { action: 'link', companyEntityId: 'acme' } }] }, 'items.0.company.companyEntityId'],
    ['contactId too long', { items: [{ contactId: 'x'.repeat(513), company: { action: 'none' } }] }, 'items.0.contactId'],
    ['a dot-only contactId', { items: [{ contactId: '..', company: { action: 'none' } }] }, 'items.0.contactId'],
    ['name override too long', { items: [{ contactId: 'c-1', company: { action: 'none' }, nameOverride: { firstName: 'a'.repeat(121), lastName: 'b' } }] }, 'items.0.nameOverride.firstName'],
  ])('rejects %s with 400', async (_label, body, field) => {
    setup()
    const response = await POST(request(body), routeContext())
    expect(response.status).toBe(400)
    const json = await readJson(response)
    expect(json.code).toBe('validation_failed')
    expect(Object.keys(json.fieldErrors as Record<string, string>)).toContain(field)
    expect(createContactImportMock).not.toHaveBeenCalled()
  })

  it('answers 403 when company creation is requested without customers.companies.manage', async () => {
    setup({ features: ['channel_ms365.contacts.import', 'customers.people.manage'] })
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(403)
    expect(await readJson(response)).toMatchObject({ code: 'forbidden' })
    expect(createContactImportMock).not.toHaveBeenCalled()
  })

  it('accepts link and none decisions without customers.companies.manage', async () => {
    setup({ features: ['channel_ms365.contacts.import', 'customers.people.manage'] })
    const response = await POST(request({ items: [validItems[0], validItems[2]] }), routeContext())
    expect(response.status).toBe(202)
  })

  it('answers 400 company_not_found for a link to a company outside the organization', async () => {
    setup({ liveCompanies: [COMPANY_ID] })
    const items = [validItems[0], { contactId: 'c-4', company: { action: 'link', companyEntityId: OTHER_COMPANY_ID } }]
    const response = await POST(request({ items }), routeContext())
    expect(response.status).toBe(400)
    expect(await readJson(response)).toMatchObject({
      code: 'company_not_found',
      fieldErrors: { 'items.1.company': 'company_not_found' },
    })
  })

  it('answers 409 crm_unavailable without the match service, before any access gate', async () => {
    setup({ matchService: false })
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(409)
    expect(await readJson(response)).toMatchObject({ code: 'crm_unavailable' })
    expect(resolveContactsAccessMock).not.toHaveBeenCalled()
  })

  it.each(['contacts_scope_missing', 'channel_without_organization'] as const)('answers 409 with the %s access gate code', async (code) => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(deniedAccess(code))
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(409)
    expect(await readJson(response)).toEqual({ error: expect.any(String), code })
    expect(createContactImportMock).not.toHaveBeenCalled()
  })

  it('answers 409 import_in_progress when the caller still has an active import after reconciliation', async () => {
    setup()
    findActiveContactImportForUserMock.mockResolvedValue(importRow({ status: 'running' }))
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(409)
    expect(await readJson(response)).toMatchObject({ code: 'import_in_progress' })
    expect(reconcileContactImportsMock).toHaveBeenCalled()
    expect(createContactImportMock).not.toHaveBeenCalled()
  })

  it('answers 409 import_in_progress on a concurrent insert', async () => {
    const { progressService } = setup()
    createContactImportMock.mockResolvedValue({ ok: false, reason: 'import_in_progress' })
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(409)
    expect(await readJson(response)).toMatchObject({ code: 'import_in_progress' })
    expect(progressService!.createJob).not.toHaveBeenCalled()
  })

  it('fails the row with progress_unavailable when the progress job cannot be created', async () => {
    const { progressService } = setup()
    progressService!.createJob.mockRejectedValue(new Error('db down'))
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(503)
    expect(await readJson(response)).toMatchObject({ code: 'progress_unavailable' })
    expect(failQueuedContactImportMock).toHaveBeenCalledWith(expect.anything(), {
      tenantId: TENANT,
      organizationId: ORG,
      importId: IMPORT_ID,
      errorCode: 'progress_unavailable',
    })
    expect(enqueueContactsImportJobMock).not.toHaveBeenCalled()
    expect(runAfterSuccessMock).not.toHaveBeenCalled()
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'channel_ms365.contacts_progress_unavailable' }),
    )
  })

  it('fails the row with progress_unavailable when progress tracking is not registered', async () => {
    setup({ progressService: null })
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(503)
    expect(failQueuedContactImportMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ errorCode: 'progress_unavailable' }))
  })

  it('fails the row and the job with enqueue_failed when the queue rejects the job', async () => {
    const { progressService } = setup()
    enqueueContactsImportJobMock.mockRejectedValue(new Error('redis down'))
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(503)
    expect(await readJson(response)).toMatchObject({ code: 'enqueue_failed' })
    expect(failQueuedContactImportMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ errorCode: 'enqueue_failed' }))
    expect(progressService!.failJob).toHaveBeenCalledWith(
      JOB_ID,
      { errorMessage: contactsImportErrorFallback('enqueue_failed') },
      { tenantId: TENANT, organizationId: ORG, userId: USER },
    )
    expect(ensureRetentionScheduleMock).not.toHaveBeenCalled()
  })

  it('answers 202 without failing the job when the enqueue errored but a worker already took the import', async () => {
    const { progressService } = setup()
    enqueueContactsImportJobMock.mockRejectedValue(new Error('publish timed out'))
    failQueuedContactImportMock.mockResolvedValue(false)
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(202)
    expect(await readJson(response)).toMatchObject({ progressJobId: JOB_ID })
    expect(progressService!.failJob).not.toHaveBeenCalled()
    expect(ensureRetentionScheduleMock).toHaveBeenCalled()
  })

  it('closes the new progress job and skips the enqueue when the import was cancelled before the job was attached', async () => {
    const { progressService } = setup()
    setContactImportProgressJobMock.mockResolvedValue(false)
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(202)
    expect(await readJson(response)).toMatchObject({ progressJobId: JOB_ID })
    expect(progressService!.markCancelled).toHaveBeenCalledWith(JOB_ID, { tenantId: TENANT, organizationId: ORG, userId: USER })
    expect(enqueueContactsImportJobMock).not.toHaveBeenCalled()
    expect(failQueuedContactImportMock).not.toHaveBeenCalled()
  })

  it('answers 429 past the per-user import limit', async () => {
    const consume = jest.fn(async () => ({ allowed: false, remainingPoints: 0, msBeforeNext: 10_000, consumedPoints: 11 }))
    setup({ rateLimiter: { consume } })
    const response = await POST(request({ items: validItems }), routeContext())
    expect(response.status).toBe(429)
    expect(consume).toHaveBeenCalledWith(`${TENANT}:${USER}`, expect.objectContaining({ points: 10, duration: 60 }))
    expect(createContactImportMock).not.toHaveBeenCalled()
  })
})
