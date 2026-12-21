import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { accountSnapshot, type InvitationCompanyFixture } from '../__integration__/fixtures/invitationCompany'
import { waitForSignupCrmLinks } from '../__integration__/fixtures/signupCrmLinks'

jest.mock('@open-mercato/core/helpers/integration/queue', () => ({ drainIntegrationQueue: jest.fn() }))
jest.mock('../__integration__/fixtures/invitationCompany', () => ({ accountSnapshot: jest.fn() }))

const fixture = { companyId: 'company', personId: 'person' } as InvitationCompanyFixture
const linkedAccount = {
  users: [{ id: 'signup-user', customer_entity_id: fixture.companyId, person_entity_id: fixture.personId, email_verified_at: null }],
  sessions: [],
}
const unlinkedAccount = {
  users: [{ ...linkedAccount.users[0], customer_entity_id: null, person_entity_id: null }],
  sessions: [],
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(drainIntegrationQueue).mockResolvedValue(0)
})

it('waits for signup delivery after an initially idle queue before capturing the whole-record baseline', async () => {
  jest.mocked(accountSnapshot).mockResolvedValueOnce(unlinkedAccount).mockResolvedValue(linkedAccount)
  jest.mocked(drainIntegrationQueue).mockResolvedValueOnce(0).mockResolvedValueOnce(1)

  await expect(waitForSignupCrmLinks(fixture)).resolves.toEqual(linkedAccount)

  expect(drainIntegrationQueue).toHaveBeenCalledTimes(2)
  expect(drainIntegrationQueue).toHaveBeenNthCalledWith(2, 'events')
})

it('requires both exact CRM links rather than a partial or unrelated projection', async () => {
  jest.mocked(accountSnapshot)
    .mockResolvedValueOnce({ users: [{ ...linkedAccount.users[0], customer_entity_id: null }], sessions: [] })
    .mockResolvedValueOnce({ users: [{ ...linkedAccount.users[0], person_entity_id: 'other-person' }], sessions: [] })
    .mockResolvedValue(linkedAccount)

  await expect(waitForSignupCrmLinks(fixture)).resolves.toEqual(linkedAccount)

  expect(drainIntegrationQueue).toHaveBeenCalledTimes(3)
})

it('keeps waiting when delivery happens asynchronously after the first empty drain', async () => {
  let delivered = false
  let delivery: ReturnType<typeof setTimeout> | undefined
  jest.mocked(accountSnapshot).mockImplementation(async () => {
    if (!delivery) {
      delivery = setTimeout(() => { delivered = true }, 150)
      return unlinkedAccount
    }
    return delivered ? linkedAccount : unlinkedAccount
  })

  try {
    await expect(waitForSignupCrmLinks(fixture)).resolves.toEqual(linkedAccount)
    expect(jest.mocked(drainIntegrationQueue).mock.calls.length).toBeGreaterThan(1)
  } finally {
    clearTimeout(delivery)
  }
})

it('returns all stored fields and sessions for the preservation assertions once linking finishes', async () => {
  const baseline = { ...linkedAccount, sessions: [{ id: 'unexpected-session' }] }
  jest.mocked(accountSnapshot).mockResolvedValue(baseline)

  await expect(waitForSignupCrmLinks(fixture)).resolves.toEqual(baseline)
})

it('surfaces queue failures instead of accepting an incomplete fixture', async () => {
  jest.mocked(drainIntegrationQueue).mockRejectedValue(new Error('[internal] Queue storage unavailable'))

  await expect(waitForSignupCrmLinks(fixture)).rejects.toThrow('Queue storage unavailable')
})
