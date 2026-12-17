import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { createChannelTeamsPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('channelTeamsPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const userId = '00000000-0000-4000-8000-000000000010'
  const request = { scope: { tenantId }, subject: { kind: 'auth:user', id: userId }, lookup: {} }
  const link = {
    id: 'link-1',
    status: 'active',
    teamsTenantId: 'tt',
    aadObjectId: 'aad',
    teamsUserId: 'tu',
    displayName: 'Jane',
    linkTokenHash: 'secret-hash',
    serviceUrl: 'https://smba.trafficmanager.net/emea/',
    linkedAt: new Date('2026-12-01T00:00:00Z'),
    createdAt: new Date('2026-12-01T00:00:00Z'),
  }
  const delivery = {
    id: 'del-1',
    notificationId: 'n-1',
    notificationTypeId: 'x.y',
    status: 'sent',
    attempts: 1,
    sentAt: null,
    createdAt: new Date('2026-12-02T00:00:00Z'),
  }

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: { name: string }) =>
      entity.name === 'TeamsUserLink' ? [link] : [delivery],
    )
  })

  it('ignores subjects of other kinds', async () => {
    const handler = createChannelTeamsPrivacyHandler({} as never)
    const other = { ...request, subject: { kind: 'customers:person', id: userId } }
    expect(await handler.countSubject!(other)).toEqual({ sections: [], files: 0 })
    expect(await handler.exportSubject(other)).toEqual({ sections: [] })
  })

  it('counts and exports links and deliveries without secrets', async () => {
    const handler = createChannelTeamsPrivacyHandler({} as never)
    expect((await handler.countSubject!(request)).sections).toEqual([
      { key: 'channel_teams_user_links', records: 1 },
      { key: 'channel_teams_notification_deliveries', records: 1 },
    ])
    const exported = await handler.exportSubject(request)
    expect(exported.sections).toHaveLength(2)
    expect(JSON.stringify(exported)).not.toMatch(/secret-hash|smba\.trafficmanager/)
  })

  it('erases through nativeDelete and leaves rows alone on dry run', async () => {
    const nativeDelete = jest.fn()
    const handler = createChannelTeamsPrivacyHandler({ nativeDelete } as never)
    expect((await handler.eraseSubject!(request, { dryRun: true })).deleted).toBe(2)
    expect(nativeDelete).not.toHaveBeenCalled()
    expect((await handler.eraseSubject!(request, { dryRun: false })).deleted).toBe(2)
    expect(nativeDelete).toHaveBeenCalledTimes(2)
  })
})
