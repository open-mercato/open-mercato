import type { EntityManager } from '@mikro-orm/postgresql'
import type { ChannelAdapter } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import type { RefreshCredentialsIfNeededInput } from '@open-mercato/core/modules/communication_channels/lib/credential-refresh'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  ContactsAccessError,
  classifyContactsGraphError,
  resolveContactsAccess,
  type ContactsAccessDeps,
  type ContactsAccessGranted,
} from '../contacts-access'
import { GraphApiError } from '../graph-request'
import { GraphContactsScopeMissingError, type GraphContactsClient, type GraphContactsCredentials } from '../graph-contacts-client'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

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
  const resolveCalls: Array<{ integrationId: string; scope: Record<string, unknown> }> = []
  const credentialsService = {
    resolve: jest.fn(async (integrationId: string, scope: { tenantId: string; organizationId: string; userId?: string | null }) => {
      resolveCalls.push({ integrationId, scope })
      if (scope.userId) return setup.userCredentials === undefined ? grantedUserCredentials : setup.userCredentials
      return setup.clientConfig === undefined ? { clientId: 'cid', clientSecret: 'sec', contactsImportEnabled: true } : setup.clientConfig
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
})

describe('resolveContactsAccess gates', () => {
  it('channel_not_connected when the caller has no live Microsoft 365 channel', async () => {
    const { deps } = buildDeps({ channels: [channel({ status: 'disconnected' }), channel({ id: 'c2', isActive: false })] })
    const result = await resolveContactsAccess(scope, deps)
    expect(result).toMatchObject({ ok: false, code: 'channel_not_connected', channel: null, contactsImportEnabled: false, scopeGranted: false })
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

  it('channel_in_other_organization with the organization the mailbox is bound to', async () => {
    const { deps, credentialsService } = buildDeps({ channels: [channel({ organizationId: OTHER_ORG })] })
    const result = await resolveContactsAccess(scope, deps)
    expect(result).toMatchObject({ ok: false, code: 'channel_in_other_organization', organizationId: OTHER_ORG })
    expect(result.channel).toMatchObject({ id: 'channel-1', email: 'alice@contoso.com', organizationId: OTHER_ORG })
    expect(credentialsService.resolve).not.toHaveBeenCalled()
  })

  it('contacts_import_disabled when the tenant flag is off or missing, as a boolean or a string', async () => {
    for (const clientConfig of [
      { clientId: 'cid', clientSecret: 'sec' },
      { clientId: 'cid', clientSecret: 'sec', contactsImportEnabled: false },
      { clientId: 'cid', clientSecret: 'sec', contactsImportEnabled: 'false' },
      null,
    ]) {
      const { deps } = buildDeps({ channels: [channel()], clientConfig })
      const result = await resolveContactsAccess(scope, deps)
      expect(result).toMatchObject({ ok: false, code: 'contacts_import_disabled', contactsImportEnabled: false, scopeGranted: true })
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

  it('contacts_scope_missing when the granted scopes lack Contacts.Read', async () => {
    const { deps, refreshCredentials } = buildDeps({
      channels: [channel()],
      userCredentials: { ...grantedUserCredentials, scopes: ['openid', 'Mail.ReadWrite'], requestedScopes: ['https://graph.microsoft.com/Contacts.Read'] },
    })
    expect(await resolveContactsAccess(scope, deps)).toMatchObject({ ok: false, code: 'contacts_scope_missing', scopeGranted: false })
    expect(refreshCredentials).not.toHaveBeenCalled()
  })

  it('accepts the requested resource-URI list when Entra echoed no scopes', async () => {
    const { deps } = buildDeps({
      channels: [channel()],
      userCredentials: { ...grantedUserCredentials, scopes: undefined, requestedScopes: ['offline_access', 'https://graph.microsoft.com/contacts.read'] },
    })
    expect(await resolveContactsAccess(scope, deps)).toMatchObject({ ok: true, scopeGranted: true })
  })
})

describe('resolveContactsAccess granted', () => {
  it('resolves credentials and refreshes them on the channel organization\'s per-user row', async () => {
    const { deps, resolveCalls, refreshCalls, clients } = buildDeps({ channels: [channel()] })
    const result = await resolveContactsAccess(scope, deps)
    expect(result.ok).toBe(true)
    const granted = result as ContactsAccessGranted
    expect(granted.channel).toEqual({ id: 'channel-1', email: 'alice@contoso.com', status: 'connected', organizationId: HOME_ORG })
    expect(granted.credentialsScope).toEqual({ tenantId: TENANT, organizationId: HOME_ORG, userId: USER })
    expect(resolveCalls[0]).toEqual({ integrationId: 'channel_ms365', scope: { tenantId: TENANT, organizationId: HOME_ORG, userId: USER } })
    expect(refreshCalls).toHaveLength(1)
    expect(refreshCalls[0]).toMatchObject({ channelId: 'channel-1', scope: { tenantId: TENANT, organizationId: HOME_ORG, userId: USER } })
    expect(refreshCalls[0].force).toBeUndefined()
    expect(clients[0].credentials.accessToken).toBe('access-1')
    expect(granted.mailboxEmails).toEqual(['alice@contoso.com'])
  })

  it('picks the channel whose mailbox holds the stored token, else the most recently connected one', async () => {
    const older = channel({ id: 'older', externalIdentifier: 'Alice@Contoso.com', connectedAt: new Date('2026-01-01T00:00:00.000Z') })
    const newer = channel({ id: 'newer', externalIdentifier: 'sales@contoso.com', connectedAt: new Date('2026-11-30T00:00:00.000Z') })
    const byMailbox = buildDeps({ channels: [newer, older] })
    expect((await resolveContactsAccess(scope, byMailbox.deps)).channel?.id).toBe('older')

    const byRecency = buildDeps({ channels: [older, newer], userCredentials: { ...grantedUserCredentials, email: 'nobody@contoso.com' } })
    const result = await resolveContactsAccess(scope, byRecency.deps)
    expect(result.channel?.id).toBe('newer')
    expect(result.mailboxEmails.sort()).toEqual(['alice@contoso.com', 'sales@contoso.com'])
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
