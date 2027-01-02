import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CHANNEL_EMAIL_READER } from '@open-mercato/core/helpers/email/deliveryReaders'
import { CustomerEntity, CustomerInteraction, CustomerPersonProfile } from '../../data/entities'
import { CRM_OUTREACH_POLICY_ID, evaluateCrmOutreachSuppression } from '../outreachSuppression'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const PERSON_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const deal = { entityModule: 'customers', entityType: 'deal', entityId: 'cccccccc-cccc-4ccc-accc-cccccccccccc' }

type MockProfileRow = {
  id: string
  entity: string | { id: string }
  doNotContact: boolean
  doNotEmail: boolean
  updatedAt: Date
}

function createContainer(profilesByQuery: (where: Record<string, unknown>) => MockProfileRow[], channelsEnabled = true) {
  const hasInboundEmail = jest.fn()
  const em = {
    fork() {
      return this
    },
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === CustomerPersonProfile) {
        return profilesByQuery(where)
      }
      return []
    }),
  }
  return {
    em,
    hasInboundEmail,
    container: {
      resolve: <T = unknown>(name: string): T => {
        if (name === 'em') return em as T
        if (name === CHANNEL_EMAIL_READER) return (channelsEnabled ? { hasInboundEmail } : undefined) as T
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
  }
}

describe('CRM outreach suppression evaluator (WP8)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    findWithDecryptionMock.mockResolvedValue([])
  })

  it('denies email and non-email outreach with SUPPRESSED_GLOBAL when do_not_contact is true', async () => {
    const updatedAt = new Date('2026-12-15T00:00:00.000Z')
    const { container } = createContainer((where) => {
      if (where.entity) {
        return [{ id: 'prof-a', entity: { id: PERSON_A }, doNotContact: true, doNotEmail: false, updatedAt }]
      }
      return []
    })

    for (const channel of ['email', 'sms', 'discord']) {
      const decision = await evaluateCrmOutreachSuppression({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        channel,
        recipients: [],
        requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
        policyContext: { version: 1, channel, personId: PERSON_A },
        container,
      })
      expect(decision.allowed).toBe(false)
      expect(decision.reasonCode).toBe('SUPPRESSED_GLOBAL')
      expect(decision.decisionRefs).toEqual([
        {
          policyId: CRM_OUTREACH_POLICY_ID,
          resourceKind: 'customers.person',
          resourceId: PERSON_A,
          updatedAt: updatedAt.toISOString(),
        },
      ])
    }
  })

  it('denies email with SUPPRESSED_CHANNEL when do_not_email is true, but allows non-email channels', async () => {
    const updatedAt = new Date('2026-12-15T00:00:00.000Z')
    const { container } = createContainer((where) => {
      if (where.entity) {
        return [{ id: 'prof-a', entity: { id: PERSON_A }, doNotContact: false, doNotEmail: true, updatedAt }]
      }
      return []
    })

    const emailDecision = await evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channel: 'email',
      recipients: [],
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'email', personId: PERSON_A },
      container,
    })
    expect(emailDecision.allowed).toBe(false)
    expect(emailDecision.reasonCode).toBe('SUPPRESSED_CHANNEL')

    const smsDecision = await evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channel: 'sms',
      recipients: [],
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'sms', personId: PERSON_A },
      container,
    })
    expect(smsDecision.allowed).toBe(true)
    expect(smsDecision.reasonCode).toBe('ALLOWED')
  })

  it('blocks cc/bcc recipients and catches duplicate people sharing the same email without exposing raw addresses in decisionRefs', async () => {
    const updatedAt = new Date('2026-12-15T00:00:00.000Z')
    findWithDecryptionMock.mockResolvedValueOnce([
      { id: PERSON_A, tenantId: TENANT_ID, organizationId: ORG_ID, primaryEmail: 'shared@example.com' },
      { id: PERSON_B, tenantId: TENANT_ID, organizationId: ORG_ID, primaryEmail: 'shared@example.com' },
    ] as never)

    const { container, em } = createContainer((where) => {
      const entityFilter = where.entity as { $in?: string[] } | undefined
      if (entityFilter?.$in?.includes(PERSON_B)) {
        return [
          { id: 'prof-a', entity: { id: PERSON_A }, doNotContact: false, doNotEmail: false, updatedAt },
          { id: 'prof-b', entity: { id: PERSON_B }, doNotContact: false, doNotEmail: true, updatedAt },
        ]
      }
      return []
    })

    const decision = await evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channel: 'email',
      recipients: [
        { destination: 'allowed@example.com', role: 'to', inputIndex: 0 },
        { destination: 'shared@example.com', role: 'bcc', inputIndex: 0 },
      ],
      container,
    })

    expect(decision.allowed).toBe(false)
    expect(decision.reasonCode).toBe('SUPPRESSED_CHANNEL')
    expect(decision.deniedRecipients).toEqual([{ role: 'bcc', inputIndex: 0, reasonCode: 'SUPPRESSED_CHANNEL' }])
    expect(JSON.stringify(decision.decisionRefs)).not.toContain('shared@example.com')
    expect(em.find).toHaveBeenCalledWith(
      CustomerPersonProfile,
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID }),
      expect.anything(),
    )
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      CustomerEntity,
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID, kind: 'person' }),
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('catches unhashed encrypted suppressed people via the scoped no-hash fallback', async () => {
    const updatedAt = new Date('2026-12-15T00:00:00.000Z')
    findWithDecryptionMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: PERSON_A, tenantId: TENANT_ID, organizationId: ORG_ID, primaryEmail: 'nopepper@example.com' },
      ] as never)

    const { container } = createContainer((where) => {
      if (where.$or) {
        return [{ id: 'prof-a', entity: { id: PERSON_A }, doNotContact: true, doNotEmail: false, updatedAt }]
      }
      return []
    })

    const decision = await evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channel: 'email',
      recipients: [{ destination: 'nopepper@example.com', role: 'to', inputIndex: 0 }],
      container,
    })

    expect(decision.allowed).toBe(false)
    expect(decision.reasonCode).toBe('SUPPRESSED_GLOBAL')
  })

  it('fails closed with POLICY_UNAVAILABLE when matched email ciphertext cannot be decrypted', async () => {
    const fakeDek = Buffer.alloc(32, 7).toString('base64')
    const encryptedStub = encryptWithAesGcm('secret@example.com', fakeDek).value
    findWithDecryptionMock.mockResolvedValueOnce([
      { id: PERSON_A, tenantId: TENANT_ID, organizationId: ORG_ID, primaryEmail: encryptedStub },
    ] as never)

    const { container } = createContainer(() => [])
    const decision = await evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channel: 'email',
      recipients: [{ destination: 'secret@example.com', role: 'to', inputIndex: 0 }],
      container,
    })

    expect(decision.allowed).toBe(false)
    expect(decision.reasonCode).toBe('POLICY_UNAVAILABLE')
  })

  it('enforces suppression for CRM person objects attached via policyContext.objects', async () => {
    const updatedAt = new Date('2026-12-15T00:00:00.000Z')
    const { container } = createContainer((where) => {
      const entityFilter = where.entity as { $in?: string[] } | undefined
      if (entityFilter?.$in?.includes(PERSON_A)) {
        return [{ id: 'prof-a', entity: { id: PERSON_A }, doNotContact: false, doNotEmail: true, updatedAt }]
      }
      return []
    })

    const decision = await evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channel: 'email',
      recipients: [{ destination: 'alternate-address@example.com', role: 'to', inputIndex: 0 }],
      policyContext: {
        version: 1,
        channel: 'email',
        objects: [{ entityModule: 'customers', entityType: 'person', entityId: PERSON_A }],
      },
      container,
    })

    expect(decision.allowed).toBe(false)
    expect(decision.reasonCode).toBe('SUPPRESSED_CHANNEL')
  })

  it('requires an open linked person only for explicit CRM deal outreach and rereads the link on dispatch', async () => {
    const { container } = createContainer(() => [])
    const input = {
      tenantId: TENANT_ID, organizationId: ORG_ID, channel: 'email', container,
      recipients: [{ destination: 'reviewed@example.test', role: 'to' as const }],
      policyContext: { version: 1 as const, channel: 'email', personId: PERSON_A, objects: [deal] },
    }
    await expect(evaluateCrmOutreachSuppression(input)).resolves.toMatchObject({ allowed: true })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ id: 'link' }).mockResolvedValueOnce(null)
    const required = { ...input, requiredPolicyIds: [CRM_OUTREACH_POLICY_ID] }
    await expect(evaluateCrmOutreachSuppression(required)).resolves.toMatchObject({ allowed: true })
    await expect(evaluateCrmOutreachSuppression({ ...required, messageId: 'queued' })).resolves.toMatchObject({
      allowed: false, reasonCode: 'RECIPIENT_UNRESOLVED',
    })
    expect(findOneWithDecryption).toHaveBeenCalledTimes(2)
  })

  it.each([
    { personId: PERSON_A, objects: [{ ...deal, entityId: 'invalid' }] },
    { personId: PERSON_A, objects: [deal, { ...deal, entityId: PERSON_B }] },
    { personIds: [PERSON_B], objects: [deal] },
  ])('refuses incomplete or ambiguous deal evidence %j', async (context) => {
    const { container } = createContainer(() => [])
    const decision = await evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID, organizationId: ORG_ID, channel: 'email', container,
      recipients: [{ destination: 'reviewed@example.test', role: 'to' }],
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, channel: 'email', ...context },
    })
    expect(decision).toMatchObject({ allowed: false, reasonCode: 'RECIPIENT_UNRESOLVED' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('fails closed without a channel reader only when stop-on-reply evidence is required', async () => {
    const { container } = createContainer(() => [], false)
    const input = {
      tenantId: TENANT_ID, organizationId: ORG_ID, senderUserId: PERSON_B, channel: 'email', container,
      recipients: [], requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
    }
    await expect(evaluateCrmOutreachSuppression({
      ...input, policyContext: { version: 1, personId: PERSON_A, stopOnReplySince: '2026-01-01T10:00:00.000Z' },
    })).resolves.toMatchObject({ allowed: false, reasonCode: 'POLICY_UNAVAILABLE' })
    await expect(evaluateCrmOutreachSuppression(input)).resolves.toMatchObject({ allowed: true })
  })

  it('does not count outbound activity as a reply and checks subsequent batches of linked email', async () => {
    const { container, hasInboundEmail } = createContainer(() => [])
    const input = {
      tenantId: TENANT_ID, organizationId: ORG_ID, senderUserId: PERSON_B, channel: 'email', container,
      recipients: [], requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1 as const, personId: PERSON_A, stopOnReplySince: '2026-01-01T10:00:00.000Z' },
    }
    const outbound = Array.from({ length: 100 }, (_, index) => ({ id: String(index), externalMessageId: `out-${index}` }))
    findWithDecryptionMock.mockResolvedValueOnce(outbound)
      .mockResolvedValueOnce([{ id: '100', externalMessageId: 'reply' }])
    hasInboundEmail.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await expect(evaluateCrmOutreachSuppression(input)).resolves.toMatchObject({ allowed: false })
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    expect(hasInboundEmail.mock.calls).toEqual([
      [scope, outbound.map(({ externalMessageId }) => externalMessageId)],
      [scope, ['reply']],
    ])
    expect(findWithDecryptionMock).toHaveBeenLastCalledWith(
      expect.anything(), CustomerInteraction, expect.objectContaining({ id: { $gt: '99' } }),
      expect.objectContaining({ limit: 100 }), { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    findWithDecryptionMock.mockResolvedValueOnce(outbound.slice(0, 1))
    hasInboundEmail.mockResolvedValueOnce(false)
    await expect(evaluateCrmOutreachSuppression(input)).resolves.toMatchObject({ allowed: true })
  })

  it.each([
    { senderUserId: undefined, stopOnReplySince: '2026-01-01T10:00:00.000Z' },
    { senderUserId: PERSON_B, stopOnReplySince: 'unreadable' },
    { senderUserId: PERSON_B, stopOnReplySince: '2999-01-01T10:00:00.000Z' },
  ])('refuses invalid reply evidence %j', async ({ senderUserId, stopOnReplySince }) => {
    const { container } = createContainer(() => [])
    await expect(evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID, organizationId: ORG_ID, senderUserId, channel: 'email', container,
      recipients: [], requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      policyContext: { version: 1, personId: PERSON_A, stopOnReplySince },
    })).resolves.toMatchObject({ allowed: false })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('fails closed when organizationId is null and CRM outreach policy is explicitly required', async () => {
    const { container } = createContainer(() => [])
    const requiredDecision = await evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID,
      organizationId: null,
      channel: 'email',
      recipients: [{ destination: 'person@example.com', role: 'to', inputIndex: 0 }],
      requiredPolicyIds: [CRM_OUTREACH_POLICY_ID],
      container,
    })
    expect(requiredDecision.allowed).toBe(false)
    expect(requiredDecision.reasonCode).toBe('RECIPIENT_UNRESOLVED')

    const nonRequiredDecision = await evaluateCrmOutreachSuppression({
      tenantId: TENANT_ID,
      organizationId: null,
      channel: 'email',
      recipients: [{ destination: 'person@example.com', role: 'to', inputIndex: 0 }],
      container,
    })
    expect(nonRequiredDecision.allowed).toBe(true)
  })
})
