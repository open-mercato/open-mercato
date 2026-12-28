import { createCustomerPersonEmailMatcher } from '../lib/personEmailMatcher'
import { createCustomerInteractionAccess, toStoredSyncedFields } from '../lib/interactionAccess'
import { findPeopleByAddresses } from '../lib/findPeopleByAddresses'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

jest.mock('../lib/findPeopleByAddresses', () => {
  const actual = jest.requireActual('../lib/findPeopleByAddresses')
  return {
    ...actual,
    findPeopleByAddresses: jest.fn(),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('../lib/conversationShares', () => ({
  listGrantsForViewerOnPerson: jest.fn(async () => []),
  listSharedChannelIds: jest.fn(async () => []),
}))

jest.mock('../lib/calendar/eventTypeResolver', () => ({
  resolveScopedCalendarEventTypes: jest.fn(async () => ({
    entries: [],
    byKey: new Map(),
    diagnostics: [],
  })),
  resolveCatalogEventType: jest.fn((_catalog, key: string) => {
    if (key === 'custom_demo') {
      return { behavior: { baseKind: 'meeting' } }
    }
    return null
  }),
}))

const mockFindPeopleByAddresses = findPeopleByAddresses as jest.Mock
const mockFindWithDecryption = findWithDecryption as jest.Mock
const mockFindOneWithDecryption = findOneWithDecryption as jest.Mock

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

describe('customerPersonEmailMatcher', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('matches normalized emails and enriches displayName via findWithDecryption', async () => {
    mockFindPeopleByAddresses.mockResolvedValue([
      { id: 'person-1', email: 'alice@example.com' },
    ])
    mockFindWithDecryption.mockResolvedValue([
      { id: 'person-1', displayName: 'Alice Example' },
    ])

    const matcher = createCustomerPersonEmailMatcher({} as never)
    const matched = await matcher.matchPeopleByEmails([' Alice@Example.com ', 'invalid'], SCOPE)

    expect(mockFindPeopleByAddresses).toHaveBeenCalledWith({}, ['alice@example.com'], SCOPE.tenantId, SCOPE.organizationId)
    expect(matched).toEqual([
      { id: 'person-1', email: 'alice@example.com', displayName: 'Alice Example' },
    ])
  })

  it('fetches primary emails for a batch of person IDs', async () => {
    mockFindWithDecryption.mockResolvedValue([
      { id: 'person-1', primaryEmail: 'ALICE@Example.com' },
      { id: 'person-2', primaryEmail: null },
    ])

    const matcher = createCustomerPersonEmailMatcher({} as never)
    const emails = await matcher.getPrimaryEmails(['person-1', 'person-2', 'person-1'], SCOPE)

    expect(emails.get('person-1')).toBe('alice@example.com')
    expect(emails.get('person-2')).toBeNull()
  })
})

describe('customerInteractionAccess', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('enforces record access before reading interaction details', async () => {
    const access = createCustomerInteractionAccess({} as never, null, async () => false)
    await expect(access.describeForUser({ interactionId: 'i-1', userId: 'u-2', ...SCOPE }))
      .resolves.toEqual({ visible: false, baseKind: null })
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('resolves labels only for scoped non-deleted people', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([{ id: 'a', displayName: ' Alice ' }])
    const access = createCustomerInteractionAccess({} as never)
    await expect(access.resolvePersonLabels({ ...SCOPE, personIds: ['a', 'b'] })).resolves.toEqual({ a: 'Alice' })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), { ...SCOPE, id: { $in: ['a', 'b'] }, kind: 'person', deletedAt: null },
      { fields: ['id', 'displayName'] }, SCOPE,
    )
  })

  it('keeps role and RSVP in the normalized watermark', () => {
    const participants = [{ userId: 'u-1', role: 'attendee', rsvpStatus: 'accepted' }]
    expect(toStoredSyncedFields({ participants }).participants).toEqual(participants)
  })

  it('returns visible: false for missing interactions and private emails owned by someone else', async () => {
    const access = createCustomerInteractionAccess({} as never, null)

    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    await expect(
      access.describeForUser({ interactionId: 'i-1', userId: 'u-2', ...SCOPE }),
    ).resolves.toEqual({ visible: false, baseKind: null })

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: 'i-2',
      interactionType: 'email',
      visibility: 'private',
      authorUserId: 'u-1',
      entity: { id: 'p-1' },
      channelId: null,
    })
    await expect(
      access.describeForUser({ interactionId: 'i-2', userId: 'u-2', ...SCOPE }),
    ).resolves.toEqual({ visible: false, baseKind: null })
  })

  it('returns visible: true and resolves custom event types to their baseKind', async () => {
    const access = createCustomerInteractionAccess({} as never, null)
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: 'i-3',
      interactionType: 'custom_demo',
      visibility: 'team',
      authorUserId: 'u-1',
      entity: { id: 'p-1' },
      channelId: null,
    })

    await expect(
      access.describeForUser({ interactionId: 'i-3', userId: 'u-2', ...SCOPE }),
    ).resolves.toEqual({ visible: true, baseKind: 'meeting' })
  })

  it('normalizes the full user-editable surface purely in toStoredSyncedFields', () => {
    const first = toStoredSyncedFields({
      interactionType: ' meeting ',
      title: '  Demo Call  ',
      body: '  Agenda ',
      status: 'planned',
      scheduledAt: new Date('2026-12-15T10:00:00.000Z'),
      durationMinutes: 45,
      allDay: false,
      timezone: 'Europe/Warsaw',
      location: ' Room A ',
      meetingUrl: ' https://meet.google.com/abc-defg-hij ',
      meetingProvider: ' google_meet ',
      meetingDetails: {
        conferenceId: ' abc ',
        entryPoints: [{ type: 'video', uri: ' https://meet.google.com/abc-defg-hij ', label: ' Meet ' }],
        notes: ' note ',
      },
      participants: [{ email: ' a@example.com ', name: ' Alice ' }],
      linkedEntities: [{ id: 'p-1', type: 'person', label: ' Alice ' }],
      entity: { id: 'P-1' },
      customValues: { b: 2, a: 1, ignored: undefined },
    })

    const second = toStoredSyncedFields({
      interactionType: 'meeting',
      title: 'Demo Call',
      body: 'Agenda',
      status: 'planned',
      scheduledAt: '2026-12-15T10:00:00.000Z',
      durationMinutes: 45,
      allDay: false,
      timezone: 'Europe/Warsaw',
      location: 'Room A',
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      meetingProvider: 'google_meet',
      meetingDetails: {
        conferenceId: 'abc',
        entryPoints: [{ type: 'video', uri: 'https://meet.google.com/abc-defg-hij', label: 'Meet' }],
        notes: 'note',
      },
      participants: [{ email: 'a@example.com', name: 'Alice' }],
      linkedEntities: [{ id: 'p-1', type: 'person', label: 'Alice' }],
      entityId: 'p-1',
      customValues: { a: 1, b: 2 },
    })

    expect(first).toEqual(second)
    expect(Object.keys(first.customValues!)).toEqual(['a', 'b'])
  })
})
