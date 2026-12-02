/** @jest-environment node */

import { createFakeEm, normalizeSql, type FakeEm } from '../../lib/__tests__/fake-kysely-em'
import {
  CHANNEL_ID,
  IMPORT_ID,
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

import { POST, metadata } from '../test-seed/route'

const SEED_ENV = 'OM_ENABLE_TEST_CHANNEL_SEEDING'
const CREDENTIALS_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

function setup(responder?: Parameters<typeof createFakeEm>[0]): { fake: FakeEm; save: jest.Mock } {
  const fake = createFakeEm(responder)
  const save = jest.fn(async () => undefined)
  container = createContainer({
    em: fake.em,
    rbacService: createRbac(['channel_ms365.contacts.import']),
    integrationCredentialsService: { resolve: jest.fn(), save },
  })
  return { fake, save }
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
    createConnectedChannelRowMock.mockResolvedValue({ id: CHANNEL_ID })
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
    const { save } = setup()
    const response = await POST(request({ action: 'connect-contacts-channel', email: 'alice@contoso.com' }), routeContext())
    expect(response.status).toBe(404)
    expect(await readJson(response)).toEqual({ error: 'Not found' })
    expect(save).not.toHaveBeenCalled()
  })

  it('connects a network-free channel in the selected organization', async () => {
    selectedOrg = OTHER_ORG
    const { save, fake } = setup()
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
    expect(save).toHaveBeenCalledWith(
      'channel_ms365',
      expect.objectContaining({
        accessToken: expect.any(String),
        refreshToken: expect.any(String),
        scopes: ['Mail.ReadWrite'],
        email: 'alice@contoso.com',
        testContacts,
        userId: USER,
      }),
      { tenantId: TENANT, organizationId: OTHER_ORG, userId: USER },
    )
    const saved = (save.mock.calls[0] as unknown as [string, { expiresAt: string }])[1]
    expect(new Date(saved.expiresAt).getTime()).toBeGreaterThan(Date.now() + 30 * 24 * 60 * 60 * 1000)
    expect(createConnectedChannelRowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        em: fake.em,
        providerKey: 'ms365',
        externalIdentifier: 'alice@contoso.com',
        credentialsRefId: CREDENTIALS_ID,
        userId: USER,
        scope: { tenantId: TENANT, organizationId: OTHER_ORG },
        pollIntervalSeconds: null,
        adoptUnidentifiedChannel: true,
      }),
    )
  })

  it('defaults the granted scopes to include Contacts.Read', async () => {
    const { save } = setup()
    await POST(request({ action: 'connect-contacts-channel', email: 'alice@contoso.com' }), routeContext())
    const saved = (save.mock.calls[0] as unknown as [string, { scopes: string[]; testContacts: unknown[] }])[1]
    expect(saved.scopes).toContain('Contacts.Read')
    expect(saved.testContacts).toEqual([])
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
  ])('rejects an invalid body with 400 (%j)', async (body) => {
    setup()
    const response = await POST(request(body), routeContext())
    expect(response.status).toBe(400)
  })
})
