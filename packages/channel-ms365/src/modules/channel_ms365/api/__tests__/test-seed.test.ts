/** @jest-environment node */

import { createFakeEm, normalizeSql, type FakeEm } from '../../lib/__tests__/fake-kysely-em'
import {
  CHANNEL_ID,
  IMPORT_ID,
  JOB_ID,
  deniedAccess,
  grantedAccess,
  ORG,
  OTHER_ORG,
  TENANT,
  USER,
  createContainer,
  createRbac,
  readJson,
  routeContext,
} from './harness'

const createConnectedChannelRowMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const reportErrorMock = jest.fn()
let container = createContainer({})
let selectedOrg = '22222222-2222-4222-8222-222222222222'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: selectedOrg,
    filterIds: null,
    allowedIds: null,
    tenantId: '11111111-1111-4111-8111-111111111111',
  })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))
jest.mock('@open-mercato/core/modules/communication_channels/lib/connect-channel', () => ({
  createConnectedChannelRow: (...args: unknown[]) => createConnectedChannelRowMock(...args),
}))
const resolveContactsAccessMock = jest.fn()
jest.mock('../../lib/contacts-access', () => ({
  ...jest.requireActual('../../lib/contacts-access'),
  resolveContactsAccess: (...args: unknown[]) => resolveContactsAccessMock(...args),
}))
const reconcileContactImportsMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../lib/contact-import-reconciliation', () => ({
  ...jest.requireActual('../../lib/contact-import-reconciliation'),
  reconcileContactImports: (...args: unknown[]) => reconcileContactImportsMock(...args),
}))
const findActiveContactImportForUserMock = jest.fn()
const createContactImportMock = jest.fn()
const setContactImportProgressJobMock = jest.fn(async (..._args: unknown[]) => true)
jest.mock('../../lib/contact-import-store', () => ({
  ...jest.requireActual('../../lib/contact-import-store'),
  findActiveContactImportForUser: (...args: unknown[]) => findActiveContactImportForUserMock(...args),
  createContactImport: (...args: unknown[]) => createContactImportMock(...args),
  setContactImportProgressJob: (...args: unknown[]) => setContactImportProgressJobMock(...args),
}))
const enqueueContactsImportJobMock = jest.fn(async (..._args: unknown[]) => 'queue-job-1')
jest.mock('../../lib/contacts-import-queue', () => ({
  ...jest.requireActual('../../lib/contacts-import-queue'),
  enqueueContactsImportJob: (...args: unknown[]) => enqueueContactsImportJobMock(...args),
}))

import { POST, metadata } from '../test-seed/route'

const SEED_ENV = 'OM_ENABLE_TEST_CHANNEL_SEEDING'
const CREDENTIALS_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

type SetupResult = { fake: FakeEm; saveInstance: jest.Mock; nativeUpdate: jest.Mock; createJob: jest.Mock }
type ConnectArgs = {
  persistCredentials?: (target: { channelId: string; organizationId: string | null; em: unknown }) => Promise<string | null>
  scope: { organizationId: string | null }
}
const transactionalEm = { transactional: async <T>(work: () => Promise<T>) => work() }

function setup(responder?: Parameters<typeof createFakeEm>[0]): SetupResult {
  const fake = createFakeEm(responder)
  const nativeUpdate = jest.fn(async () => 1)
  ;(fake.em as unknown as { nativeUpdate: jest.Mock }).nativeUpdate = nativeUpdate
  const saveInstance = jest.fn(async (..._args: unknown[]) => CREDENTIALS_ID)
  const createJob = jest.fn(async () => ({ id: JOB_ID }))
  container = createContainer({
    em: fake.em,
    rbacService: createRbac(['channel_ms365.contacts.import']),
    integrationCredentialsService: { resolve: jest.fn(), saveInstance },
    progressService: { createJob },
  })
  return { fake, saveInstance, nativeUpdate, createJob }
}

function request(body: unknown): Request {
  return new Request('http://localhost/api/channel_ms365/test-seed', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/channel_ms365/test-seed', () => {
  const previous = process.env[SEED_ENV]

  beforeEach(() => {
    jest.clearAllMocks()
    process.env[SEED_ENV] = '1'
    selectedOrg = ORG
    findOneWithDecryptionMock.mockResolvedValue({ id: CREDENTIALS_ID })
    createConnectedChannelRowMock.mockImplementation(async (args: ConnectArgs) => {
      await args.persistCredentials?.({ channelId: CHANNEL_ID, organizationId: args.scope.organizationId, em: transactionalEm })
      return { id: CHANNEL_ID }
    })
  })

  afterAll(() => {
    if (previous === undefined) delete process.env[SEED_ENV]
    else process.env[SEED_ENV] = previous
  })

  it('requires auth and the contacts import feature', () => {
    expect(metadata).toEqual({ POST: { requireAuth: true, requireFeatures: ['channel_ms365.contacts.import'] } })
  })

  it('answers 404 when test seeding is disabled', async () => {
    delete process.env[SEED_ENV]
    const { saveInstance } = setup()
    const response = await POST(request({ action: 'connect-contacts-channel', email: 'alice@contoso.com' }), routeContext())
    expect(response.status).toBe(404)
    expect(await readJson(response)).toEqual({ error: 'Not found' })
    expect(saveInstance).not.toHaveBeenCalled()
  })

  it('connects a network-free channel in the selected organization', async () => {
    selectedOrg = OTHER_ORG
    const { saveInstance, fake } = setup()
    const testContacts = [{ id: 'c-1', displayName: 'Jan Kowalski', emailAddresses: [{ address: 'jan@acme.com' }] }]
    const response = await POST(
      request({ action: 'connect-contacts-channel', email: 'Alice@Contoso.com', testContacts, scopes: ['Mail.ReadWrite'] }),
      routeContext(),
    )
    expect(response.status).toBe(200)
    expect(await readJson(response)).toEqual({
      ok: true,
      channelId: CHANNEL_ID,
      credentialsId: CREDENTIALS_ID,
      organizationId: OTHER_ORG,
    })
    expect(saveInstance).toHaveBeenCalledWith(
      'channel_ms365',
      CHANNEL_ID,
      expect.objectContaining({
        accessToken: expect.any(String),
        scopes: ['Mail.ReadWrite'],
        email: 'alice@contoso.com',
        testContacts,
        userId: USER,
      }),
      { tenantId: TENANT, organizationId: OTHER_ORG, userId: USER },
    )
    const saved = (saveInstance.mock.calls[0] as unknown as [string, string, { expiresAt: string; refreshToken?: string }])[2]
    expect(new Date(saved.expiresAt).getTime()).toBeGreaterThan(Date.now() + 30 * 24 * 60 * 60 * 1000)
    expect(saved.refreshToken).toBeUndefined()
    expect(createConnectedChannelRowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        em: fake.em,
        providerKey: 'ms365',
        externalIdentifier: 'alice@contoso.com',
        credentialsRefId: null,
        persistCredentials: expect.any(Function),
        userId: USER,
        scope: { tenantId: TENANT, organizationId: OTHER_ORG },
        pollIntervalSeconds: null,
        adoptUnidentifiedChannel: true,
      }),
    )
  })

  it('defaults the granted scopes to include Contacts.Read', async () => {
    const { saveInstance } = setup()
    await POST(request({ action: 'connect-contacts-channel', email: 'alice@contoso.com' }), routeContext())
    const saved = (saveInstance.mock.calls[0] as unknown as [string, string, { scopes: string[]; testContacts: unknown[] }])[2]
    expect(saved.scopes).toContain('Contacts.Read')
    expect(saved.testContacts).toEqual([])
  })

  it('stores testGraphStatus and testGraphDelayMs and defaults the mailbox', async () => {
    const { saveInstance } = setup()
    const response = await POST(
      request({ action: 'connect-contacts-channel', testGraphStatus: 401, testGraphDelayMs: 500 }),
      routeContext(),
    )
    expect(response.status).toBe(200)
    const saved = (saveInstance.mock.calls[0] as unknown as [string, string, Record<string, unknown>])[2]
    expect(saved).toMatchObject({ testGraphStatus: 401, testGraphDelayMs: 500, email: `mailbox-${USER}@contacts-seed.test` })
  })

  it('connects a channel without an organization, with credentials under the tenant id', async () => {
    const { saveInstance } = setup()
    const response = await POST(
      request({ action: 'connect-contacts-channel', email: 'alice@contoso.com', withoutOrganization: true }),
      routeContext(),
    )
    expect(response.status).toBe(200)
    expect(await readJson(response)).toMatchObject({ organizationId: null })
    expect(saveInstance.mock.calls[0][3]).toEqual({ tenantId: TENANT, organizationId: TENANT, userId: USER })
    expect(createConnectedChannelRowMock).toHaveBeenCalledWith(
      expect.objectContaining({ scope: { tenantId: TENANT, organizationId: null } }),
    )
  })

  it('points a channel without user credentials at the client-config row', async () => {
    const { saveInstance } = setup()
    findOneWithDecryptionMock.mockResolvedValue({ id: 'client-config-row' })
    const response = await POST(
      request({ action: 'connect-contacts-channel', email: 'alice@contoso.com', withoutUserCredentials: true }),
      routeContext(),
    )
    expect(response.status).toBe(200)
    expect(saveInstance).not.toHaveBeenCalled()
    expect(findOneWithDecryptionMock.mock.calls[0][2]).toMatchObject({ userId: null, organizationId: ORG })
    expect(createConnectedChannelRowMock).toHaveBeenCalledWith(
      expect.objectContaining({ credentialsRefId: 'client-config-row', persistCredentials: undefined }),
    )
  })

  it('fails the connect when the channel credentials cannot be stored', async () => {
    const { saveInstance } = setup()
    saveInstance.mockRejectedValueOnce(new Error('db down'))
    const response = await POST(request({ action: 'connect-contacts-channel', email: 'alice@contoso.com' }), routeContext())
    expect(response.status).toBe(500)
    expect(reportErrorMock).toHaveBeenCalled()
  })

  it('flags the connected channel requires_reauth', async () => {
    const { fake } = setup()
    const response = await POST(
      request({ action: 'connect-contacts-channel', email: 'alice@contoso.com', status: 'requires_reauth' }),
      routeContext(),
    )
    expect(response.status).toBe(200)
    const sql = normalizeSql(fake.queries[0].sql)
    expect(sql).toContain("update communication_channels set status = 'requires_reauth'")
    expect(fake.queries[0].parameters).toEqual(expect.arrayContaining([CHANNEL_ID, TENANT, USER]))
  })

  describe('create-queued-import', () => {
    const items = [{ contactId: 'c-1', company: { action: 'none' } }]

    it('creates a queued import and its pending job without enqueueing it', async () => {
      const { createJob } = setup()
      resolveContactsAccessMock.mockResolvedValue(grantedAccess())
      findActiveContactImportForUserMock.mockResolvedValue(null)
      createContactImportMock.mockResolvedValue({ ok: true, record: { id: IMPORT_ID } })
      const response = await POST(request({ action: 'create-queued-import', items }), routeContext())
      expect(response.status).toBe(200)
      expect(await readJson(response)).toEqual({ ok: true, importId: IMPORT_ID, progressJobId: JOB_ID })
      expect(createContactImportMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        tenantId: TENANT,
        organizationId: ORG,
        userId: USER,
        channelId: CHANNEL_ID,
        items,
      }))
      expect(createJob).toHaveBeenCalledWith(
        expect.objectContaining({ meta: { phase: 'queued', importId: IMPORT_ID }, totalCount: 1 }),
        { tenantId: TENANT, organizationId: ORG, userId: USER },
      )
      expect(setContactImportProgressJobMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ importId: IMPORT_ID, progressJobId: JOB_ID }))
      expect(enqueueContactsImportJobMock).not.toHaveBeenCalled()
    })

    it('answers the access gate and import_in_progress like POST imports', async () => {
      setup()
      resolveContactsAccessMock.mockResolvedValue(deniedAccess('reauth_required'))
      const gated = await POST(request({ action: 'create-queued-import', items }), routeContext())
      expect(gated.status).toBe(409)
      expect(await readJson(gated)).toMatchObject({ code: 'reauth_required' })

      resolveContactsAccessMock.mockResolvedValue(grantedAccess())
      findActiveContactImportForUserMock.mockResolvedValue({ id: IMPORT_ID })
      const busy = await POST(request({ action: 'create-queued-import', items }), routeContext())
      expect(busy.status).toBe(409)
      expect(await readJson(busy)).toMatchObject({ code: 'import_in_progress' })
      expect(createContactImportMock).not.toHaveBeenCalled()
    })
  })

  it('releases a held import onto the queue', async () => {
    setup(() => [{ id: IMPORT_ID, status: 'running', updated_at: new Date(), progress_job_id: JOB_ID }])
    const response = await POST(request({ action: 'release-import', importId: IMPORT_ID }), routeContext())
    expect(response.status).toBe(200)
    expect(enqueueContactsImportJobMock).toHaveBeenCalledWith({
      importId: IMPORT_ID,
      scope: { tenantId: TENANT, organizationId: ORG, userId: USER },
    })
  })

  it('does not release a terminal or foreign import', async () => {
    setup(() => [{ id: IMPORT_ID, status: 'completed', updated_at: new Date(), progress_job_id: JOB_ID }])
    expect((await POST(request({ action: 'release-import', importId: IMPORT_ID }), routeContext())).status).toBe(404)
    setup(() => [])
    expect((await POST(request({ action: 'release-import', importId: IMPORT_ID }), routeContext())).status).toBe(404)
    expect(enqueueContactsImportJobMock).not.toHaveBeenCalled()
  })

  it('turns a held queued import into a dead running attempt', async () => {
    const { fake } = setup(() => [{ id: IMPORT_ID, status: 'running', updated_at: '2026-12-01T00:00:00.000Z', progress_job_id: JOB_ID }])
    const response = await POST(request({ action: 'simulate-dead-attempt', importId: IMPORT_ID, ageSeconds: 100 }), routeContext())
    expect(response.status).toBe(200)
    const sql = normalizeSql(fake.queries[0].sql)
    expect(sql).toContain("set status = 'running', attempt_id = gen_random_uuid()")
    expect(sql).toContain("and status = 'queued'")
    expect(sql).not.toContain('created_at')
    expect(fake.queries[0].parameters).toEqual(expect.arrayContaining([IMPORT_ID, TENANT, ORG, USER, 100]))
  })

  it('backdates the import\'s progress job through the progress entity', async () => {
    const { nativeUpdate } = setup(() => [{ id: IMPORT_ID, status: 'queued', updated_at: new Date(), progress_job_id: JOB_ID }])
    const response = await POST(request({ action: 'stale-sweep-job', importId: IMPORT_ID }), routeContext())
    expect(response.status).toBe(200)
    const [, filter, patch] = nativeUpdate.mock.calls[0] as [unknown, Record<string, unknown>, { heartbeatAt: Date; createdAt: Date }]
    expect(filter).toEqual({ id: JOB_ID, tenantId: TENANT, organizationId: ORG })
    expect(patch.heartbeatAt.getTime()).toBeLessThan(Date.now() - 60 * 60 * 1000)
    expect(patch.createdAt).toEqual(patch.heartbeatAt)
  })

  it('counts the caller\'s links for one contact', async () => {
    const { fake } = setup(() => [{ count: '2' }])
    const response = await POST(request({ action: 'count-links', contactId: 'c-1' }), routeContext())
    expect(await readJson(response)).toEqual({ ok: true, count: 2 })
    expect(normalizeSql(fake.queries[0].sql)).toContain('and user_id = $')
    expect(fake.queries[0].parameters).toEqual([TENANT, ORG, USER, 'c-1'])
  })

  it('purges only the caller\'s import rows and links', async () => {
    const { fake } = setup((_query, index) => (index === 0 ? [{ id: 'l1' }] : [{ id: 'i1' }, { id: 'i2' }]))
    const response = await POST(request({ action: 'purge-imports' }), routeContext())
    expect(await readJson(response)).toEqual({ ok: true, imports: 2, links: 1 })
    expect(normalizeSql(fake.queries[0].sql)).toContain('delete from channel_ms365_contact_import_links')
    expect(normalizeSql(fake.queries[1].sql)).toContain('delete from channel_ms365_contact_imports')
    for (const query of fake.queries) expect(query.parameters).toEqual([TENANT, ORG, USER])
  })

  it('backdates the caller\'s own import row', async () => {
    const { fake } = setup(() => [{ id: IMPORT_ID, status: 'queued', updated_at: new Date('2026-12-01T00:00:00.000Z') }])
    const response = await POST(request({ action: 'backdate-import', importId: IMPORT_ID, ageSeconds: 3600 }), routeContext())
    expect(response.status).toBe(200)
    expect(await readJson(response)).toEqual({ ok: true, id: IMPORT_ID, status: 'queued', updatedAt: '2026-12-01T00:00:00.000Z' })
    const sql = normalizeSql(fake.queries[0].sql)
    expect(sql).toContain('update channel_ms365_contact_imports')
    expect(sql).toContain('and user_id = $')
    expect(sql).not.toContain("status = 'running'")
    expect(fake.queries[0].parameters).toEqual(expect.arrayContaining([IMPORT_ID, TENANT, ORG, USER, 3600]))
  })

  it('simulates a dead running worker with status running', async () => {
    const { fake } = setup(() => [{ id: IMPORT_ID, status: 'running', updated_at: '2026-12-01T00:00:00.000Z' }])
    const response = await POST(
      request({ action: 'backdate-import', importId: IMPORT_ID, ageSeconds: 600, status: 'running' }),
      routeContext(),
    )
    expect(response.status).toBe(200)
    const sql = normalizeSql(fake.queries[0].sql)
    expect(sql).toContain("status = 'running'")
    expect(sql).toContain('attempt_id = gen_random_uuid()')
    expect(sql).toContain("status in ('queued', 'running')")
  })

  it('answers 404 when the row is not the caller\'s', async () => {
    setup(() => [])
    const response = await POST(request({ action: 'backdate-import', importId: IMPORT_ID, ageSeconds: 60 }), routeContext())
    expect(response.status).toBe(404)
  })

  it.each([
    [{ action: 'unknown' }],
    [{ action: 'backdate-import', importId: 'x', ageSeconds: 60 }],
    [{ action: 'backdate-import', importId: IMPORT_ID, ageSeconds: 60, tenantId: TENANT }],
    [{ action: 'connect-contacts-channel', email: 'not-an-email' }],
    [{ action: 'connect-contacts-channel', testGraphStatus: 200 }],
    [{ action: 'create-queued-import', items: [] }],
    [{ action: 'simulate-dead-attempt', importId: IMPORT_ID }],
  ])('rejects an invalid body with 400 (%j)', async (body) => {
    setup()
    const response = await POST(request(body), routeContext())
    expect(response.status).toBe(400)
  })
})
