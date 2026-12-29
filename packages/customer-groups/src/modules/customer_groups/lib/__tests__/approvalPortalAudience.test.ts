import type { EntityManager } from '@mikro-orm/postgresql'

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import {
  MAX_PORTAL_APPROVAL_RECIPIENTS,
  NO_PORTAL_RECIPIENT_ID,
  PORTAL_APPROVAL_DECIDE_FEATURE,
  createApprovalAudienceCache,
  resolveApprovalPortalRecipientIds,
  type ApprovalAudienceFacts,
} from '../approvalPortalAudience'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_COMPANY_ID = '33333333-3333-4333-8333-999999999999'
const REQUESTER_ID = '55555555-5555-4555-8555-555555555555'
const APPROVER_ID = '55555555-5555-4555-8555-666666666666'
const VIEWER_ID = '55555555-5555-4555-8555-777777777777'

const APPROVAL: ApprovalAudienceFacts = {
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  customerId: COMPANY_ID,
  requestedByActorType: 'customer_user',
  requestedByActorId: REQUESTER_ID,
}

type Users = { requesterCompany?: string | null; companyUsers?: string[]; failRequester?: boolean; failCompanyUsers?: boolean }

function fakeEm(users: Users) {
  const execute = jest.fn(async (sql: string, _params: unknown[]) => {
    if (sql.includes('select customer_entity_id')) {
      if (users.failRequester) throw new Error('requester lookup failed')
      return users.requesterCompany === undefined ? [] : [{ customer_entity_id: users.requesterCompany }]
    }
    if (users.failCompanyUsers) throw new Error('company users lookup failed')
    return (users.companyUsers ?? []).map((id) => ({ id }))
  })
  return { em: { execute } as unknown as EntityManager, execute }
}

beforeEach(() => mockReportError.mockClear())

describe('resolveApprovalPortalRecipientIds', () => {
  it('includes the requester when they belong to the approval company', async () => {
    const { em } = fakeEm({ requesterCompany: COMPANY_ID })
    await expect(resolveApprovalPortalRecipientIds({ em, rbac: null, approval: APPROVAL })).resolves.toEqual([REQUESTER_ID])
  })

  it('drops a requester who moved to another company and returns the sentinel instead of an empty list', async () => {
    const { em } = fakeEm({ requesterCompany: OTHER_COMPANY_ID })
    await expect(resolveApprovalPortalRecipientIds({ em, rbac: null, approval: APPROVAL })).resolves.toEqual([NO_PORTAL_RECIPIENT_ID])
  })

  it('never treats a staff requester as a portal recipient', async () => {
    const { em, execute } = fakeEm({ requesterCompany: COMPANY_ID })
    const approval = { ...APPROVAL, requestedByActorType: 'staff_user' }
    await expect(resolveApprovalPortalRecipientIds({ em, rbac: null, approval })).resolves.toEqual([NO_PORTAL_RECIPIENT_ID])
    expect(execute).not.toHaveBeenCalled()
  })

  it('adds company users holding the decide feature, checked with wildcard-aware RBAC in the approval scope', async () => {
    const { em, execute } = fakeEm({ requesterCompany: COMPANY_ID, companyUsers: [REQUESTER_ID, APPROVER_ID, VIEWER_ID] })
    const userHasAllFeatures = jest.fn(async (userId: string) => userId === APPROVER_ID)

    const recipients = await resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: APPROVAL })

    expect(recipients).toEqual([REQUESTER_ID, APPROVER_ID])
    expect(userHasAllFeatures).toHaveBeenCalledTimes(3)
    expect(userHasAllFeatures).toHaveBeenCalledWith(APPROVER_ID, [PORTAL_APPROVAL_DECIDE_FEATURE], {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    const [companySql, companyParams] = execute.mock.calls[1]
    expect(companySql).toContain('customer_entity_id = ?')
    expect(companySql).toContain('deleted_at is null')
    expect(companySql).toContain(`limit ${MAX_PORTAL_APPROVAL_RECIPIENTS}`)
    expect(companyParams).toEqual([TENANT_ID, ORG_ID, COMPANY_ID])
  })

  it('reports a failed lookup and continues with a smaller audience', async () => {
    const { em } = fakeEm({ failRequester: true, companyUsers: [APPROVER_ID] })
    const userHasAllFeatures = jest.fn(async () => true)

    await expect(resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: APPROVAL })).resolves.toEqual([APPROVER_ID])
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'customer_groups.approval_audience.requester_failed' }))
  })

  it('fails closed to the sentinel when every lookup fails', async () => {
    const { em } = fakeEm({ failRequester: true, failCompanyUsers: true })
    const userHasAllFeatures = jest.fn(async () => true)

    await expect(resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: APPROVAL })).resolves.toEqual([NO_PORTAL_RECIPIENT_ID])
    expect(mockReportError).toHaveBeenCalledTimes(2)
  })

  it('skips a user whose RBAC check throws and reports it', async () => {
    const { em } = fakeEm({ companyUsers: [APPROVER_ID, VIEWER_ID] })
    const userHasAllFeatures = jest.fn(async (userId: string) => {
      if (userId === APPROVER_ID) throw new Error('rbac down')
      return true
    })

    await expect(resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: APPROVAL })).resolves.toEqual([VIEWER_ID])
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'customer_groups.approval_audience.rbac_failed' }))
  })
})

describe('resolveApprovalPortalRecipientIds with a per-tick audience cache', () => {
  it('checks each company user once across events of the same company', async () => {
    const { em, execute } = fakeEm({ requesterCompany: COMPANY_ID, companyUsers: [APPROVER_ID, VIEWER_ID] })
    const userHasAllFeatures = jest.fn(async (userId: string) => userId === APPROVER_ID)
    const cache = createApprovalAudienceCache()
    const otherRequester = { ...APPROVAL, requestedByActorId: VIEWER_ID }

    await expect(resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: APPROVAL, cache })).resolves.toEqual([REQUESTER_ID, APPROVER_ID])
    await expect(resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: otherRequester, cache })).resolves.toEqual([VIEWER_ID, APPROVER_ID])
    await expect(resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: APPROVAL, cache })).resolves.toEqual([REQUESTER_ID, APPROVER_ID])

    expect(userHasAllFeatures).toHaveBeenCalledTimes(2)
    const companyLookups = execute.mock.calls.filter(([sql]) => !String(sql).includes('select customer_entity_id'))
    expect(companyLookups).toHaveLength(1)
  })

  it('keeps companies and organizations apart', async () => {
    const { em } = fakeEm({ companyUsers: [APPROVER_ID] })
    const userHasAllFeatures = jest.fn(async () => true)
    const cache = createApprovalAudienceCache()

    await resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: APPROVAL, cache })
    await resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: { ...APPROVAL, customerId: OTHER_COMPANY_ID }, cache })
    await resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: { ...APPROVAL, organizationId: OTHER_COMPANY_ID }, cache })

    expect(userHasAllFeatures).toHaveBeenCalledTimes(3)
    expect(userHasAllFeatures).toHaveBeenLastCalledWith(APPROVER_ID, [PORTAL_APPROVAL_DECIDE_FEATURE], {
      tenantId: TENANT_ID,
      organizationId: OTHER_COMPANY_ID,
    })
  })

  it('does not cache a lookup that failed, so the next event retries it', async () => {
    const { em } = fakeEm({ companyUsers: [APPROVER_ID] })
    const userHasAllFeatures = jest
      .fn<Promise<boolean>, [string, string[], { tenantId: string; organizationId: string }]>()
      .mockRejectedValueOnce(new Error('rbac down'))
      .mockResolvedValue(true)
    const cache = createApprovalAudienceCache()
    const staffApproval = { ...APPROVAL, requestedByActorType: 'staff_user' }

    await expect(resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: staffApproval, cache })).resolves.toEqual([NO_PORTAL_RECIPIENT_ID])
    await expect(resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: staffApproval, cache })).resolves.toEqual([APPROVER_ID])
    await expect(resolveApprovalPortalRecipientIds({ em, rbac: { userHasAllFeatures }, approval: staffApproval, cache })).resolves.toEqual([APPROVER_ID])

    expect(userHasAllFeatures).toHaveBeenCalledTimes(2)
  })
})

describe('approval events', () => {
  it('declares the five approval lifecycle events with the portal broadcast flag', () => {
    const { eventsConfig } = jest.requireActual('../../events') as typeof import('../../events')
    const approvalEvents = eventsConfig.events.filter((event) => event.id.startsWith('customer_groups.approval.'))
    expect(approvalEvents.map((event) => event.id)).toEqual([
      'customer_groups.approval.requested',
      'customer_groups.approval.approved',
      'customer_groups.approval.rejected',
      'customer_groups.approval.expired',
      'customer_groups.approval.withdrawn',
    ])
    for (const event of approvalEvents) {
      expect(event).toMatchObject({ entity: 'approval', category: 'lifecycle', portalBroadcast: true })
      expect(event).not.toHaveProperty('clientBroadcast', true)
    }
  })
})
