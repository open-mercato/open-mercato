import type { EntityManager } from '@mikro-orm/postgresql'
import type { ChannelAdapter } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import type { RefreshCredentialsIfNeededInput } from '@open-mercato/core/modules/communication_channels/lib/credential-refresh'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  ContactsAccessError,
  classifyContactsGraphError,
  resolveContactsAccess,
  resolveContactsImportEnabled,
  verifyContactsImportChannel,
  type ContactsAccessDeps,
  type ContactsAccessGranted,
} from '../contacts-access'
import { GraphApiError } from '../graph-request'
import { GraphContactsScopeMissingError, type GraphContactsClient, type GraphContactsCredentials } from '../graph-contacts-client'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const TENANT = '11111111-1111-4111-8111-111111111111'
const HOME_ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'

type ChannelRow = {
  id: string
  externalIdentifier: string | null
  status: string
  isActive: boolean
  organizationId: string | null
  credentialsRef: string | null
  deletedAt: Date | null
  connectedAt: Date | null
  createdAt: Date
}

function channel(overrides: Partial<ChannelRow> = {}): ChannelRow {
  return {
    id: 'channel-1',
    externalIdentifier: 'alice@contoso.com',
    status: 'connected',
    isActive: true,
    organizationId: HOME_ORG,
    credentialsRef: 'credentials-1',
    deletedAt: null,
    connectedAt: new Date('2026-11-01T10:00:00.000Z'),
    createdAt: new Date('2026-11-01T10:00:00.000Z'),
    ...overrides,
  }
}

const grantedUserCredentials = {
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  expiresAt: '2026-12-02T12:00:00.000Z',
  email: 'alice@contoso.com',
  scopes: ['openid', 'Mail.ReadWrite', 'Contacts.Read'],
  requestedScopes: ['offline_access', 'https://graph.microsoft.com/Contacts.Read'],
}

type Setup = {
  channels?: ChannelRow[]
  clientConfig?: Record<string, unknown> | null
  userCredentials?: Record<string, unknown> | null
}

function buildDeps(setup: Setup) {
  findWithDecryptionMock.mockResolvedValue((setup.channels ?? []) as never)
  const resolveCalls: Array<{ rowId?: string; integrationId: string; scope: Record<string, unknown> }> = []
  type CredentialsScope = { tenantId: string; organizationId: string; userId?: string | null }
  const credentialsService = {
    resolve: jest.fn(async (integrationId: string, scope: CredentialsScope) => {
      resolveCalls.push({ integrationId, scope })
      if (scope.userId) return null
      return setup.clientConfig === undefined ? { clientId: 'cid', clientSecret: 'sec', contactsImportEnabled: true } : setup.clientConfig
    }),
    resolveById: jest.fn(async (rowId: string, integrationId: string, scope: CredentialsScope) => {
      resolveCalls.push({ rowId, integrationId, scope })
      return setup.userCredentials === undefined ? grantedUserCredentials : setup.userCredentials
    }),
    save: jest.fn(async () => undefined),
  }
  const refreshCalls: RefreshCredentialsIfNeededInput[] = []
  const refreshCredentials = jest.fn(async (input: RefreshCredentialsIfNeededInput) => {
    refreshCalls.push(input)
    if (input.force) {
      return { refreshed: true, credentials: { ...input.credentials, accessToken: 'access-2' } }
    }
    return { refreshed: false, credentials: input.credentials }
  })
  const clients: Array<{ credentials: GraphContactsCredentials; client: GraphContactsClient }> = []
  const createClient = jest.fn((credentials: GraphContactsCredentials) => {
    const client: GraphContactsClient = {
      listContacts: jest.fn(async () => ({ contacts: [], hasMoreFromGraph: false })),
      getContact: jest.fn(async () => null),
      listContactFolders: jest.fn(async () => []),
    }
    clients.push({ credentials, client })
    return client
  })
  const deps: ContactsAccessDeps = {
    em: {} as EntityManager,
    credentialsService,
    adapter: { providerKey: 'ms365' } as ChannelAdapter,
    refreshCredentials: refreshCredentials as unknown as ContactsAccessDeps['refreshCredentials'],
    createClient,
  }
  return { deps, credentialsService, resolveCalls, refreshCalls, refreshCredentials, clients, createClient }
}

const scope = { tenantId: TENANT, organizationId: HOME_ORG, userId: USER }

beforeEach(() => {
  findWithDecryptionMock.mockReset()
  findOneWithDecryptionMock.mockReset()
})

function userCredentialReads(resolveCalls: Array<{ scope: Record<string, unknown> }>) {
  return resolveCalls.filter((call) => call.scope.userId)
}

describe('resolveContactsAccess gates', () => {
  it('channel_not_connected when no channel is live (disconnected, inactive, deleted or without credentials_ref)', async () => {
    const { deps } = buildDeps({
      channels: [
        channel({ status: 'disconnected' }),
        channel({ id: 'c2', isActive: false }),
        channel({ id: 'c3', credentialsRef: null }),
        channel({ id: 'c4', deletedAt: new Date('2026-11-02T00:00:00.000Z') }),
      ],
    })
    const result = await resolveContactsAccess(scope, deps)
    expect(result).toMatchObject({ ok: false, code: 'channel_not_connected', channel: null, contactsImportEnabled: true, scopeGranted: false })
  })

  it('reads only the caller\'s non-deleted ms365 channels in the tenant', async () => {
    const { deps } = buildDeps({ channels: [] })
    await resolveContactsAccess(scope, deps)
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      deps.em,
      expect.anything(),
      { tenantId: TENANT, userId: USER, providerKey: 'ms365', deletedAt: null },
      undefined,
      { tenantId: TENANT, organizationId: HOME_ORG },
    )
  })

  it('evaluates the gates in the spec order, the first failing one wins', async () => {
    const flagOff = { clientId: 'cid', clientSecret: 'sec' }
    const noScope = { ...grantedUserCredentials, scopes: ['openid', 'Mail.ReadWrite'] }
    const cases: Array<{ name: string; setup: Setup; code: string }> = [
      { name: 'flag off before no channel', setup: { channels: [], clientConfig: flagOff }, code: 'contacts_import_disabled' },
      { name: 'flag off before a null-organization channel', setup: { channels: [channel({ organizationId: null })], clientConfig: flagOff }, code: 'contacts_import_disabled' },
      { name: 'flag off before a reauth channel', setup: { channels: [channel({ status: 'requires_reauth' })], clientConfig: flagOff, userCredentials: null }, code: 'contacts_import_disabled' },
      { name: 'no channel', setup: { channels: [] }, code: 'channel_not_connected' },
      { name: 'null organization before reauth', setup: { channels: [channel({ organizationId: null, status: 'requires_reauth' })], userCredentials: null }, code: 'channel_without_organization' },
      { name: 'other organization before reauth', setup: { channels: [channel({ organizationId: OTHER_ORG, status: 'requires_reauth' })], userCredentials: null }, code: 'channel_in_other_organization' },
      { name: 'reauth before scope', setup: { channels: [channel({ status: 'requires_reauth' })], userCredentials: noScope }, code: 'reauth_required' },
      { name: 'no credentials before scope', setup: { channels: [channel()], userCredentials: null }, code: 'reauth_required' },
      { name: 'scope missing', setup: { channels: [channel()], userCredentials: noScope }, code: 'contacts_scope_missing' },
    ]
    for (const testCase of cases) {
      const { deps } = buildDeps(testCase.setup)
      const result = await resolveContactsAccess(scope, deps)
      expect({ name: testCase.name, code: result.ok ? 'ok' : result.code }).toEqual({ name: testCase.name, code: testCase.code })
    }
  })

  it('reports the most recently connected mailbox when none is bound to the selected organization', async () => {
    const nullOrg = channel({ id: 'null-org', organizationId: null, connectedAt: new Date('2026-12-01T00:00:00.000Z') })
    const otherOrg = channel({ id: 'other-org', organizationId: OTHER_ORG, connectedAt: new Date('2026-11-01T00:00:00.000Z') })

    const nullFirst = buildDeps({ channels: [otherOrg, nullOrg] })
    const withoutOrganization = await resolveContactsAccess(scope, nullFirst.deps)
    expect(withoutOrganization).toMatchObject({ ok: false, code: 'channel_without_organization', channel: { id: 'null-org', organizationId: null } })
    expect(withoutOrganization).not.toHaveProperty('organizationId')
    expect(userCredentialReads(nullFirst.resolveCalls)).toHaveLength(0)

    const otherFirst = buildDeps({ channels: [nullOrg, { ...otherOrg, connectedAt: new Date('2026-12-02T00:00:00.000Z') }] })
    expect(await resolveContactsAccess(scope, otherFirst.deps)).toMatchObject({
      ok: false,
      code: 'channel_in_other_organization',
      organizationId: OTHER_ORG,
      channel: { id: 'other-org' },
    })
  })

  it('channel_in_other_organization with the organization the mailbox is bound to, before any credentials read', async () => {
    const { deps, resolveCalls } = buildDeps({ channels: [channel({ organizationId: OTHER_ORG })] })
    const result = await resolveContactsAccess(scope, deps)
    expect(result).toMatchObject({ ok: false, code: 'channel_in_other_organization', organizationId: OTHER_ORG })
    expect(result.channel).toMatchObject({ id: 'channel-1', email: 'alice@contoso.com', organizationId: OTHER_ORG })
    expect(userCredentialReads(resolveCalls)).toHaveLength(0)
  })

  it('contacts_import_disabled when the tenant flag is off or missing, as a boolean or a string, without reading user credentials', async () => {
    for (const clientConfig of [
      { clientId: 'cid', clientSecret: 'sec' },
      { clientId: 'cid', clientSecret: 'sec', contactsImportEnabled: false },
      { clientId: 'cid', clientSecret: 'sec', contactsImportEnabled: 'false' },
      null,
    ]) {
      const { deps, resolveCalls } = buildDeps({ channels: [channel()], clientConfig })
      const result = await resolveContactsAccess(scope, deps)
      expect(result).toMatchObject({ ok: false, code: 'contacts_import_disabled', contactsImportEnabled: false, channel: { id: 'channel-1' } })
      expect(userCredentialReads(resolveCalls)).toHaveLength(0)
    }
    const { deps } = buildDeps({ channels: [channel()], clientConfig: { clientId: 'cid', clientSecret: 'sec', contactsImportEnabled: 'true' } })
    expect((await resolveContactsAccess(scope, deps)).ok).toBe(true)
  })

  it('reauth_required when no per-user token is stored or the hub flagged the channel', async () => {
    const missing = buildDeps({ channels: [channel()], userCredentials: null })
    expect(await resolveContactsAccess(scope, missing.deps)).toMatchObject({ ok: false, code: 'reauth_required' })

    const tenantRowFallback = buildDeps({ channels: [channel()], userCredentials: { clientId: 'cid', clientSecret: 'sec' } })
    expect(await resolveContactsAccess(scope, tenantRowFallback.deps)).toMatchObject({ ok: false, code: 'reauth_required' })

    const flagged = buildDeps({ channels: [channel({ status: 'requires_reauth' })] })
    expect(await resolveContactsAccess(scope, flagged.deps)).toMatchObject({ ok: false, code: 'reauth_required' })
    expect(flagged.refreshCredentials).not.toHaveBeenCalled()
  })

  it('reauth_required when the channel credentials row (a legacy shared row) holds the token of another mailbox', async () => {
    const kept = channel({ id: 'kept', externalIdentifier: 'alice@contoso.com' })
    const { deps, refreshCredentials, createClient } = buildDeps({
      channels: [kept],
      userCredentials: { ...grantedUserCredentials, email: 'sales@contoso.com' },
    })
    const result = await resolveContactsAccess(scope, deps)
    expect(result).toMatchObject({ ok: false, code: 'reauth_required', channel: { id: 'kept' } })
    expect(refreshCredentials).not.toHaveBeenCalled()
    expect(createClient).not.toHaveBeenCalled()
  })

  it('contacts_scope_missing only when a stored granted-scope list lacks Contacts.Read', async () => {
    const { deps, refreshCredentials } = buildDeps({
      channels: [channel()],
      userCredentials: { ...grantedUserCredentials, scopes: ['openid', 'Mail.ReadWrite'], requestedScopes: ['https://graph.microsoft.com/Contacts.Read'] },
    })
    expect(await resolveContactsAccess(scope, deps)).toMatchObject({ ok: false, code: 'contacts_scope_missing', scopeGranted: false })
    expect(refreshCredentials).not.toHaveBeenCalled()
  })

  it('does not gate on scope when no granted-scope list is stored; the Graph call decides', async () => {
    for (const userCredentials of [
      { ...grantedUserCredentials, scopes: undefined, requestedScopes: undefined },
      { ...grantedUserCredentials, scopes: undefined, requestedScopes: ['offline_access', 'Mail.ReadWrite'] },
      { ...grantedUserCredentials, scopes: [] },
    ]) {
      const { deps } = buildDeps({ channels: [channel()], userCredentials })
      expect(await resolveContactsAccess(scope, deps)).toMatchObject({ ok: true, scopeGranted: true })
    }
  })

  it('accepts the resource-URI form of Contacts.Read in the granted list', async () => {
    const { deps } = buildDeps({
      channels: [channel()],
      userCredentials: { ...grantedUserCredentials, scopes: ['offline_access', 'https://graph.microsoft.com/contacts.read'] },
    })
    expect(await resolveContactsAccess(scope, deps)).toMatchObject({ ok: true, scopeGranted: true })
  })
})

describe('resolveContactsImportEnabled', () => {
  it('reads only the organization client config', async () => {
    const { deps, resolveCalls } = buildDeps({ clientConfig: { clientId: 'cid', clientSecret: 'sec', contactsImportEnabled: true } })
    expect(await resolveContactsImportEnabled({ tenantId: TENANT, organizationId: HOME_ORG }, deps.credentialsService)).toBe(true)
    expect(userCredentialReads(resolveCalls)).toHaveLength(0)
    expect(await resolveContactsImportEnabled({ tenantId: TENANT, organizationId: HOME_ORG }, null)).toBe(false)
  })
})

describe('resolveContactsAccess granted', () => {
  it('resolves credentials from the channel\'s own row and refreshes them into it', async () => {
    const { deps, resolveCalls, refreshCalls, clients } = buildDeps({ channels: [channel()] })
    const result = await resolveContactsAccess(scope, deps)
    expect(result.ok).toBe(true)
    const granted = result as ContactsAccessGranted
    expect(granted.channel).toEqual({ id: 'channel-1', email: 'alice@contoso.com', status: 'connected', organizationId: HOME_ORG })
    expect(granted.credentialsScope).toEqual({ tenantId: TENANT, organizationId: HOME_ORG, userId: USER })
    expect(userCredentialReads(resolveCalls)).toEqual([
      { rowId: 'credentials-1', integrationId: 'channel_ms365', scope: { tenantId: TENANT, organizationId: HOME_ORG, userId: USER } },
    ])
    expect(refreshCalls).toHaveLength(1)
    expect(refreshCalls[0]).toMatchObject({
      channelId: 'channel-1',
      credentialsRef: 'credentials-1',
      scope: { tenantId: TENANT, organizationId: HOME_ORG, userId: USER },
    })
    expect(refreshCalls[0].force).toBeUndefined()
    expect(clients[0].credentials.accessToken).toBe('access-1')
    expect(granted.mailboxEmails).toEqual(['alice@contoso.com'])
  })

  it('reads the own credentials row of the most recently connected channel in the organization', async () => {
    const older = channel({ id: 'older', externalIdentifier: 'Alice@Contoso.com', credentialsRef: 'ref-older', connectedAt: new Date('2026-01-01T00:00:00.000Z') })
    const newer = channel({ id: 'newer', externalIdentifier: 'sales@contoso.com', credentialsRef: 'ref-newer', connectedAt: new Date('2026-11-30T00:00:00.000Z') })
    const byRecency = buildDeps({ channels: [older, newer], userCredentials: { ...grantedUserCredentials, email: 'sales@contoso.com' } })
    const result = await resolveContactsAccess(scope, byRecency.deps)
    expect(result).toMatchObject({ ok: true, channel: { id: 'newer' } })
    expect(userCredentialReads(byRecency.resolveCalls).map((call) => call.rowId)).toEqual(['ref-newer'])
    expect(byRecency.refreshCalls[0]).toMatchObject({ channelId: 'newer', credentialsRef: 'ref-newer' })
    expect(result.mailboxEmails.sort()).toEqual(['alice@contoso.com', 'sales@contoso.com'])

    const withoutEmail = buildDeps({ channels: [older, newer], userCredentials: { ...grantedUserCredentials, email: undefined } })
    expect(await resolveContactsAccess(scope, withoutEmail.deps)).toMatchObject({ ok: true, channel: { id: 'newer' } })
  })

  it('prefers a channel in the selected organization over one elsewhere', async () => {
    const { deps } = buildDeps({
      channels: [channel({ id: 'elsewhere', organizationId: OTHER_ORG, connectedAt: new Date('2026-12-01T00:00:00.000Z') }), channel({ id: 'home' })],
    })
    const result = await resolveContactsAccess(scope, deps)
    expect(result).toMatchObject({ ok: true })
    expect(result.channel?.id).toBe('home')
  })

  it('forces one refresh and one retry on a Graph 401, then succeeds with the new token', async () => {
    const { deps, refreshCalls, clients } = buildDeps({ channels: [channel()] })
    const granted = (await resolveContactsAccess(scope, deps)) as ContactsAccessGranted
    let calls = 0
    const value = await granted.withClient(async (client) => {
      calls += 1
      if (calls === 1) throw new GraphApiError('unauthorized', 401, 'unauthorized')
      return client
    })
    expect(calls).toBe(2)
    expect(refreshCalls[1]).toMatchObject({ force: true, channelId: 'channel-1' })
    expect(clients[1].credentials.accessToken).toBe('access-2')
    expect(value).toBe(clients[1].client)
    expect(granted.credentials.accessToken).toBe('access-2')
  })

  it('reauth_required when the retry is still 401 or the forced refresh fails', async () => {
    const stillUnauthorized = buildDeps({ channels: [channel()] })
    const granted = (await resolveContactsAccess(scope, stillUnauthorized.deps)) as ContactsAccessGranted
    const error = await granted
      .withClient(async () => {
        throw new GraphApiError('unauthorized', 401, 'unauthorized')
      })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(ContactsAccessError)
    expect((error as ContactsAccessError).code).toBe('reauth_required')

    const refreshFails = buildDeps({ channels: [channel()] })
    refreshFails.refreshCredentials.mockImplementation(async (input: RefreshCredentialsIfNeededInput) => ({
      refreshed: false,
      credentials: input.credentials,
    }))
    const second = (await resolveContactsAccess(scope, refreshFails.deps)) as ContactsAccessGranted
    let attempts = 0
    await expect(
      second.withClient(async () => {
        attempts += 1
        throw new GraphApiError('unauthorized', 401, 'unauthorized')
      }),
    ).rejects.toMatchObject({ code: 'reauth_required' })
    expect(attempts).toBe(1)
  })

  it('maps a Graph 403 to contacts_scope_missing and throttling to provider_unavailable without a refresh', async () => {
    const { deps, refreshCalls } = buildDeps({ channels: [channel()] })
    const granted = (await resolveContactsAccess(scope, deps)) as ContactsAccessGranted
    await expect(
      granted.withClient(async () => {
        throw new GraphContactsScopeMissingError(new GraphApiError('denied', 403, 'denied', { code: 'ErrorAccessDenied' }))
      }),
    ).rejects.toMatchObject({ code: 'contacts_scope_missing' })
    await expect(
      granted.withClient(async () => {
        throw new GraphApiError('slow down', 429, 'slow down', { retryAfterMs: 5000 })
      }),
    ).rejects.toMatchObject({ code: 'provider_unavailable', retryAfterMs: 5000 })
    expect(refreshCalls).toHaveLength(1)
  })

  it('rethrows a non-Graph error unchanged', async () => {
    const { deps } = buildDeps({ channels: [channel()] })
    const granted = (await resolveContactsAccess(scope, deps)) as ContactsAccessGranted
    const bug = new TypeError('boom')
    await expect(granted.withClient(async () => Promise.reject(bug))).rejects.toBe(bug)
  })

  it('hands testContacts from the credentials row to the client factory', async () => {
    const { deps, clients } = buildDeps({ channels: [channel()], userCredentials: { ...grantedUserCredentials, testContacts: [{ id: 'c1' }] } })
    await resolveContactsAccess(scope, deps)
    expect(clients[0].credentials.testContacts).toEqual([{ id: 'c1' }])
  })

  it('hands the seeded testGraphStatus and testGraphDelayMs to the client factory', async () => {
    const { deps, clients } = buildDeps({
      channels: [channel()],
      userCredentials: { ...grantedUserCredentials, testContacts: [], testGraphStatus: 401, testGraphDelayMs: 250 },
    })
    await resolveContactsAccess(scope, deps)
    expect(clients[0].credentials).toMatchObject({ testGraphStatus: 401, testGraphDelayMs: 250 })
  })

  it('renews the credentials from a re-read row (non-forced refresh) and swaps the client', async () => {
    const { deps, refreshCalls, clients } = buildDeps({ channels: [channel()] })
    const granted = (await resolveContactsAccess(scope, deps)) as ContactsAccessGranted
    const reread = { ...grantedUserCredentials, accessToken: 'access-3' }

    expect(await granted.renewCredentials(reread)).toBe(true)
    expect(refreshCalls[1]).toMatchObject({ channelId: 'channel-1', credentials: reread })
    expect(refreshCalls[1].force).toBeUndefined()
    expect(granted.credentials.accessToken).toBe('access-3')
    expect(granted.client).toBe(clients[1].client)
    expect(clients[1].credentials.accessToken).toBe('access-3')
  })

  it('refuses a re-read row that is not a usable token and keeps the previous client', async () => {
    const { deps, clients } = buildDeps({ channels: [channel()] })
    const granted = (await resolveContactsAccess(scope, deps)) as ContactsAccessGranted

    expect(await granted.renewCredentials({ clientId: 'cid' })).toBe(false)
    expect(granted.client).toBe(clients[0].client)
    expect(granted.credentials.accessToken).toBe('access-1')
  })
})

describe('verifyContactsImportChannel', () => {
  const input = { tenantId: TENANT, organizationId: HOME_ORG, userId: USER, channelId: 'channel-1' }

  function verifyDeps(userCredentials: Record<string, unknown> | null = grantedUserCredentials) {
    const resolveById = jest.fn(async () => userCredentials)
    return { deps: { em: {} as EntityManager, credentialsService: { resolve: jest.fn(async () => null), resolveById } }, resolveById }
  }

  it('re-reads the import channel by id and returns the credentials of its mailbox', async () => {
    findOneWithDecryptionMock.mockResolvedValue(channel() as never)
    const { deps, resolveById } = verifyDeps()
    const result = await verifyContactsImportChannel(input, deps)
    expect(result).toEqual({
      ok: true,
      channel: { id: 'channel-1', email: 'alice@contoso.com', status: 'connected', organizationId: HOME_ORG },
      credentials: grantedUserCredentials,
      credentialsScope: { tenantId: TENANT, organizationId: HOME_ORG, userId: USER },
    })
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      deps.em,
      expect.anything(),
      { id: 'channel-1', tenantId: TENANT, organizationId: HOME_ORG, userId: USER, providerKey: 'ms365' },
      undefined,
      { tenantId: TENANT, organizationId: HOME_ORG },
    )
    expect(resolveById).toHaveBeenCalledWith('credentials-1', 'channel_ms365', { tenantId: TENANT, organizationId: HOME_ORG, userId: USER })
  })

  it('channel_not_connected when the channel is gone, deleted, inactive, disconnected or lost its credentials_ref', async () => {
    for (const row of [
      null,
      channel({ deletedAt: new Date('2026-12-01T00:00:00.000Z') }),
      channel({ isActive: false }),
      channel({ status: 'disconnected' }),
      channel({ credentialsRef: null }),
    ]) {
      findOneWithDecryptionMock.mockResolvedValueOnce(row as never)
      const { deps, resolveById } = verifyDeps()
      expect(await verifyContactsImportChannel(input, deps)).toEqual({ ok: false, code: 'channel_not_connected' })
      expect(resolveById).not.toHaveBeenCalled()
    }
  })

  it('channel_changed when the channel credentials row holds another mailbox, compared case-insensitively', async () => {
    findOneWithDecryptionMock.mockResolvedValue(channel({ externalIdentifier: 'Alice@Contoso.com' }) as never)
    expect(await verifyContactsImportChannel(input, verifyDeps({ ...grantedUserCredentials, email: 'sales@contoso.com' }).deps))
      .toEqual({ ok: false, code: 'channel_changed' })
    expect(await verifyContactsImportChannel(input, verifyDeps({ ...grantedUserCredentials, email: 'ALICE@contoso.com' }).deps))
      .toMatchObject({ ok: true })
    expect(await verifyContactsImportChannel(input, verifyDeps({ ...grantedUserCredentials, email: undefined }).deps))
      .toMatchObject({ ok: true })
  })

  it('reauth_required when no user credentials are stored or only the tenant client config resolves', async () => {
    findOneWithDecryptionMock.mockResolvedValue(channel() as never)
    expect(await verifyContactsImportChannel(input, verifyDeps(null).deps)).toEqual({ ok: false, code: 'reauth_required' })
    expect(await verifyContactsImportChannel(input, verifyDeps({ clientId: 'cid', clientSecret: 'sec' }).deps))
      .toEqual({ ok: false, code: 'reauth_required' })
  })
})

describe('classifyContactsGraphError', () => {
  it('maps Graph failures to route codes and leaves other errors alone', () => {
    expect(classifyContactsGraphError(new GraphApiError('x', 401, 'x'))).toEqual({ code: 'reauth_required' })
    expect(classifyContactsGraphError(new GraphApiError('x', 403, 'x'))).toEqual({ code: 'contacts_scope_missing' })
    expect(classifyContactsGraphError(new GraphApiError('x', 503, 'x'))).toEqual({ code: 'provider_unavailable' })
    expect(classifyContactsGraphError(new GraphApiError('x', 599, 'timed out'))).toEqual({ code: 'provider_unavailable' })
    expect(classifyContactsGraphError(new GraphApiError('x', 429, 'x', { retryAfterMs: 1000 }))).toEqual({
      code: 'provider_unavailable',
      retryAfterMs: 1000,
    })
    expect(classifyContactsGraphError(new GraphApiError('x', 400, 'x'))).toBeNull()
    expect(classifyContactsGraphError(new Error('x'))).toBeNull()
    expect(classifyContactsGraphError(new ContactsAccessError('reauth_required'))).toEqual({ code: 'reauth_required' })
  })
})
