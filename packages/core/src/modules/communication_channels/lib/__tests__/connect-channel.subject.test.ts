/** @jest-environment node */

import {
  ChannelSubjectMismatchError,
  createConnectedChannelRow,
  ReconnectTargetInvalidError,
} from '../connect-channel'

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: jest.fn(async (em: unknown, _key: unknown, fn: (txEm: unknown) => Promise<unknown>) => fn(em)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

const adapter = {
  channelType: 'calendar',
  capabilities: { realtimePush: true } as never,
}

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const CHANNEL_ID = '44444444-4444-4444-8444-444444444444'

function createMockEm() {
  return {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  } as never
}

describe('createConnectedChannelRow — providerSubject reuse & reconnect binding', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindWithDecryption.mockResolvedValue([])
    mockFindOneWithDecryption.mockResolvedValue(null)
  })

  it('reuses the exact channel for the same providerSubject even when the display email changed', async () => {
    const existingChannel = {
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      providerKey: 'google_calendar',
      channelType: 'calendar',
      externalIdentifier: 'old-alias@example.org',
      channelState: { providerSubject: 'sub-alex-1' },
      lifecycleGeneration: '1',
      status: 'connected',
      isActive: true,
    }
    mockFindWithDecryption
      .mockResolvedValueOnce([]) // cross-provider conflict check
      .mockResolvedValueOnce([existingChannel]) // providerSubject lookup

    const persistCredentials = jest.fn(async () => 'cred-ref-2')
    const em = createMockEm()

    const result = await createConnectedChannelRow({
      em,
      adapter,
      providerKey: 'google_calendar',
      displayName: 'Alex Renamed',
      externalIdentifier: 'new-alias@example.org',
      providerSubject: 'sub-alex-1',
      credentialsRefId: null,
      persistCredentials,
      userId: USER_ID,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    })

    expect(result.id).toBe(CHANNEL_ID)
    expect(result.externalIdentifier).toBe('new-alias@example.org')
    expect(result.channelState).toMatchObject({ providerSubject: 'sub-alex-1' })
    expect(persistCredentials).toHaveBeenCalledWith(expect.objectContaining({ channelId: CHANNEL_ID }))
  })

  it('never matches a different providerSubject by display email alone (rejects before persisting credentials)', async () => {
    const existingChannel = {
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      providerKey: 'google_calendar',
      channelType: 'calendar',
      externalIdentifier: 'alex@example.org',
      channelState: { providerSubject: 'sub-original-owner' },
      lifecycleGeneration: '1',
    }
    mockFindWithDecryption
      .mockResolvedValueOnce([]) // cross-provider conflict check
      .mockResolvedValueOnce([existingChannel]) // providerSubject lookup

    const persistCredentials = jest.fn(async () => 'cred-ref-should-not-run')
    const em = createMockEm()

    await expect(
      createConnectedChannelRow({
        em,
        adapter,
        providerKey: 'google_calendar',
        displayName: 'Impostor',
        externalIdentifier: 'alex@example.org',
        providerSubject: 'sub-different-account',
        credentialsRefId: null,
        persistCredentials,
        userId: USER_ID,
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      }),
    ).rejects.toBeInstanceOf(ChannelSubjectMismatchError)

    expect(persistCredentials).not.toHaveBeenCalled()
  })

  it('rejects reconnect when authorized providerSubject differs from target channel subject before persisting credentials', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      providerKey: 'google_calendar',
      channelType: 'calendar',
      externalIdentifier: 'alex@example.org',
      channelState: { providerSubject: 'sub-alex-1' },
      lifecycleGeneration: '2',
    })

    const persistCredentials = jest.fn(async () => 'cred-ref-never')
    const em = createMockEm()

    await expect(
      createConnectedChannelRow({
        em,
        adapter,
        providerKey: 'google_calendar',
        displayName: 'Bob',
        externalIdentifier: 'bob@example.org',
        providerSubject: 'sub-bob-2',
        reconnectChannelId: CHANNEL_ID,
        credentialsRefId: null,
        persistCredentials,
        userId: USER_ID,
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      }),
    ).rejects.toBeInstanceOf(ChannelSubjectMismatchError)

    expect(persistCredentials).not.toHaveBeenCalled()
  })

  it('rejects reconnect when target channel is owned by another user', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: '99999999-9999-4999-8999-999999999999',
      providerKey: 'google_calendar',
      channelType: 'calendar',
      externalIdentifier: 'other@example.org',
      channelState: { providerSubject: 'sub-other' },
    })

    const persistCredentials = jest.fn(async () => 'cred-ref-never')
    const em = createMockEm()

    await expect(
      createConnectedChannelRow({
        em,
        adapter,
        providerKey: 'google_calendar',
        displayName: 'Other',
        externalIdentifier: 'other@example.org',
        providerSubject: 'sub-other',
        reconnectChannelId: CHANNEL_ID,
        credentialsRefId: null,
        persistCredentials,
        userId: USER_ID,
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      }),
    ).rejects.toBeInstanceOf(ReconnectTargetInvalidError)

    expect(persistCredentials).not.toHaveBeenCalled()
  })

  it('refuses to overwrite a subject-bound row by display email when incoming exchange omits providerSubject', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      providerKey: 'google_calendar',
      channelType: 'calendar',
      externalIdentifier: 'alex@example.org',
      channelState: { providerSubject: 'sub-alex-1' },
    })

    const persistCredentials = jest.fn(async () => 'cred-ref-never')
    const em = createMockEm()

    await expect(
      createConnectedChannelRow({
        em,
        adapter,
        providerKey: 'google_calendar',
        displayName: 'Alex',
        externalIdentifier: 'alex@example.org',
        providerSubject: null,
        credentialsRefId: null,
        persistCredentials,
        userId: USER_ID,
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      }),
    ).rejects.toBeInstanceOf(ChannelSubjectMismatchError)

    expect(persistCredentials).not.toHaveBeenCalled()
  })
})
