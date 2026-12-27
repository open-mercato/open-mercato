/** @jest-environment node */

const mockValidateMutation = jest.fn(async () => ({ ok: true, shouldRunAfterSuccess: false }))
const mockAfterMutationSuccess = jest.fn()
const mockEm = { fork: jest.fn(() => mockEm) }
const mockSendAsUser = jest.fn(async () => ({ ok: true, messageId: 'm1', threadId: 't1' }))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'crudMutationGuardService') return { validateMutation: mockValidateMutation, afterMutationSuccess: mockAfterMutationSuccess }
      if (token === 'em') return mockEm
      if (token === 'communicationChannelsSendAsUser') return mockSendAsUser
      return null
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { POST } from '../route'
import { CRM_OUTREACH_POLICY_ID } from '../../../../../lib/outreachSuppression'

const PERSON_ID = '44444444-4444-4444-8444-444444444444'
const CHANNEL_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'

function request(body: Record<string, unknown> = { userChannelId: CHANNEL_ID, to: ['x@y.io'], subject: 'hi', body: 'hello' }) {
  return new Request(`http://localhost/api/customers/people/${PERSON_ID}/emails`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST person emails — organization scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: PERSON_ID, organizationId: 'org-9' })
  })

  it('finds the person by tenant+id under "All organizations" and attributes the send to the record\'s org', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: true,
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-1',
    })

    const response = await POST(request(), { params: { id: PERSON_ID } })

    expect(response.status).toBe(200)
    const personWhere = (findOneWithDecryption as jest.Mock).mock.calls[0][2]
    expect(personWhere).toMatchObject({ id: PERSON_ID, kind: 'person', tenantId: 'tenant-1' })
    expect(personWhere).not.toHaveProperty('organizationId')
    // Guard + outbound send are attributed to the person's real org, not null.
    expect(mockValidateMutation).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-9' }),
    )
    expect(mockSendAsUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-9' }),
      expect.objectContaining({
        channelMetadata: { crmPersonId: PERSON_ID, crmVisibility: 'private' },
        requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
        policyContext: { version: 1, channel: 'email', personId: PERSON_ID },
      }),
    )
  })

  it('denies a restricted caller who cannot see the record\'s organization', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null, filterIds: ['org-a'], allowedIds: ['org-a'], tenantId: 'tenant-1',
    })

    const response = await POST(request(), { params: { id: PERSON_ID } })

    expect(response.status).toBe(404)
    expect(mockValidateMutation).not.toHaveBeenCalled()
    expect(mockSendAsUser).not.toHaveBeenCalled()
  })

  it('retries only the original delivery in the person scope and rejects changed recipients', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-9',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-9', filterIds: ['org-9'], allowedIds: ['org-9'], tenantId: 'tenant-1',
    })
    const retry = {
      userChannelId: CHANNEL_ID,
      retryMessageId: 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb',
      deliveryFailureId: 'cccccccc-cccc-4ccc-accc-cccccccccccc',
    }
    const params = { id: PERSON_ID }
    expect((await POST(request({ ...retry, to: ['new@example.com'] }), { params })).status).toBe(422)
    expect((await POST(request(retry), { params })).status).toBe(200)
    expect(mockValidateMutation).toHaveBeenCalledTimes(1)
    expect(mockSendAsUser).toHaveBeenCalledTimes(1)
    expect(mockSendAsUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-9' }),
      {
        userChannelId: CHANNEL_ID,
        messageId: retry.retryMessageId,
        retryFailed: { personId: PERSON_ID, requiredPolicyId: CRM_OUTREACH_POLICY_ID, deliveryFailureId: retry.deliveryFailureId },
      },
    )
  })

  it('rejects an oversized HTML body (> 100,000 chars) with 422', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-9',
    })

    const oversized = new Request(`http://localhost/api/customers/people/${PERSON_ID}/emails`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userChannelId: CHANNEL_ID,
        to: ['x@y.io'],
        subject: 'hi',
        body: '<'.repeat(100_001),
        bodyFormat: 'html',
      }),
    })

    const response = await POST(oversized, { params: { id: PERSON_ID } })

    expect(response.status).toBe(422)
    expect(mockValidateMutation).not.toHaveBeenCalled()
    expect(mockSendAsUser).not.toHaveBeenCalled()
  })

  it('rejects an oversized plain-text body (> 50,000 chars) with 422', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-9',
    })

    const oversized = new Request(`http://localhost/api/customers/people/${PERSON_ID}/emails`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userChannelId: CHANNEL_ID,
        to: ['x@y.io'],
        subject: 'hi',
        body: 'a'.repeat(50_001),
        bodyFormat: 'text',
      }),
    })

    const response = await POST(oversized, { params: { id: PERSON_ID } })

    expect(response.status).toBe(422)
    expect(mockValidateMutation).not.toHaveBeenCalled()
    expect(mockSendAsUser).not.toHaveBeenCalled()
  })

  it('accepts exact boundary lengths for plain-text (50,000) and default/HTML (100,000)', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-9',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-9', filterIds: ['org-9'], allowedIds: ['org-9'], tenantId: 'tenant-1',
    })

    const plainAtCap = new Request(`http://localhost/api/customers/people/${PERSON_ID}/emails`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userChannelId: CHANNEL_ID,
        to: ['x@y.io'],
        subject: 'hi',
        body: 'a'.repeat(50_000),
        bodyFormat: 'text',
      }),
    })
    expect((await POST(plainAtCap, { params: { id: PERSON_ID } })).status).toBe(200)

    const defaultHtmlAtCap = new Request(`http://localhost/api/customers/people/${PERSON_ID}/emails`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userChannelId: CHANNEL_ID,
        to: ['x@y.io'],
        subject: 'hi',
        body: '<p>'.padEnd(100_000, 'a'),
      }),
    })
    expect((await POST(defaultHtmlAtCap, { params: { id: PERSON_ID } })).status).toBe(200)
    expect(mockSendAsUser).toHaveBeenCalledTimes(2)
  })
})
