import type { EntityManager } from '@mikro-orm/postgresql'

const mockSendEmail = jest.fn(async (_input: { to: string; subject: string }) => {})
const mockPlatformTranslate = jest.fn((_key: string, fallback?: string, params?: Record<string, string>) =>
  `platform:${interpolate(fallback ?? '', params)}`)
const mockResolveTranslations = jest.fn(async () => ({ translate: mockPlatformTranslate }))
const mockLoadDictionary = jest.fn(async (locale: string) => ({
  'customer_groups.approvalEmail.decided.approved.body': `${locale}: {amount} {currencyCode}`,
}))
const mockUrlForCustomerOrg = jest.fn(async (_orgId: string, _path: string, _options: unknown) => 'https://shop.example.com/')
const mockListCandidates = jest.fn(async (..._args: unknown[]) => [] as Array<{ id: string; email: string }>)
const mockResolveRequesterEmail = jest.fn(async (..._args: unknown[]) => null as string | null)
const mockReportTelemetryError = jest.fn()
const mockLoggerWarn = jest.fn()
const mockEnabledModules = new Set(['customer_accounts'])

function interpolate(template: string, params?: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => params?.[name] ?? `{${name}}`)
}

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (input: { to: string; subject: string }) => mockSendEmail(input),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => mockResolveTranslations(),
  loadDictionary: (locale: string) => mockLoadDictionary(locale),
}))
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerUrl', () => ({
  urlForCustomerOrg: (orgId: string, path: string, options: unknown) => mockUrlForCustomerOrg(orgId, path, options),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => em.find(entity, where),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))
jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({ child: () => ({ warn: (...args: unknown[]) => mockLoggerWarn(...args) }) }),
}))
jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: (moduleId: string) => mockEnabledModules.has(moduleId),
}))
jest.mock('../approvalEmailRecipients', () => ({
  listBuyerDeciderCandidates: (...args: unknown[]) => mockListCandidates(...args),
  resolveRequesterEmail: (...args: unknown[]) => mockResolveRequesterEmail(...args),
}))

import {
  formatApprovalAmount,
  resolveApprovalEmailTranslator,
  resolveApprovalEmailsEnabled,
  sendApprovalDecidedRequesterEmail,
  sendApprovalRequestedBuyerEmails,
  type ApprovalEmailFacts,
} from '../approvalEmails'

type DeliveryRow = { kind: string; recipientKey: string; approvalId: string; tenantId: string; organizationId: string }

function makeEm(options: { delivered?: DeliveryRow[]; failFlushFor?: (row: DeliveryRow) => boolean } = {}) {
  const deliveries: DeliveryRow[] = [...(options.delivered ?? [])]
  const finds: Array<Record<string, unknown>> = []
  let pending: DeliveryRow | null = null
  const em: Record<string, unknown> = {
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      finds.push(where)
      return deliveries.filter((row) =>
        row.kind === where.kind
        && row.approvalId === where.approvalId
        && row.tenantId === where.tenantId
        && row.organizationId === where.organizationId)
    }),
    create: jest.fn((_entity: unknown, data: DeliveryRow) => {
      pending = { ...data }
      return data
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => {
      if (!pending) return
      const row = pending
      pending = null
      if (options.failFlushFor?.(row)) throw new Error('ledger write failure')
      deliveries.push(row)
    }),
  }
  em.execute = jest.fn(async () => [])
  em.transactional = async (handler: (transaction: EntityManager) => Promise<void>) => handler(em as unknown as EntityManager)
  em.fork = () => em
  return { em: em as unknown as EntityManager, deliveries, finds }
}

function makeContainer(services: { moduleConfigService?: unknown; customerRbacService?: unknown } = {}) {
  return {
    resolve: (name: string) => {
      if (name in services) return services[name as keyof typeof services]
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  }
}

const allowAll = { userHasAllFeatures: jest.fn(async () => true) }

const baseFacts: ApprovalEmailFacts = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  approvalId: 'approval-1',
  customerId: 'company-1',
  amountGross: { amount: '179.9982', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
  approvalPolicy: 'both',
  requestedBy: { actorType: 'customer_user', actorId: 'requester-1' },
}

beforeEach(() => {
  jest.clearAllMocks()
  mockEnabledModules.clear()
  mockEnabledModules.add('customer_accounts')
  mockSendEmail.mockImplementation(async () => {})
})

describe('formatApprovalAmount', () => {
  it('keeps the stored amount exactly, never rounded', () => {
    expect(formatApprovalAmount({ amount: '179.9982', currencyCode: 'EUR', currencyDecimalPlaces: 2 })).toBe('179.9982 EUR')
  })
})

describe('resolveApprovalEmailsEnabled', () => {
  it('defaults to enabled with no moduleConfigService', async () => {
    await expect(resolveApprovalEmailsEnabled(null, { tenantId: 'tenant-1' })).resolves.toBe(true)
  })

  it('reads the per-tenant switch with a true default', async () => {
    const getValue = jest.fn(async () => false)
    await expect(resolveApprovalEmailsEnabled({ getValue } as never, { tenantId: 'tenant-1' })).resolves.toBe(false)
    expect(getValue).toHaveBeenCalledWith('customer_groups', 'approval_emails_enabled', {
      defaultValue: true,
      scope: { tenantId: 'tenant-1' },
    })
  })

  it('parses a stored boolean token', async () => {
    await expect(resolveApprovalEmailsEnabled({ getValue: async () => 'off' } as never, { tenantId: 'tenant-1' })).resolves.toBe(false)
  })
})

describe('resolveApprovalEmailTranslator', () => {
  it('uses the dictionary of a supported tenant locale', async () => {
    const getValue = jest.fn(async () => 'de')
    const translate = await resolveApprovalEmailTranslator(makeContainer({ moduleConfigService: { getValue } }), { tenantId: 'tenant-1' })
    expect(getValue).toHaveBeenCalledWith('customer_groups', 'approval_email_locale', { scope: { tenantId: 'tenant-1' } })
    expect(mockLoadDictionary).toHaveBeenCalledWith('de')
    expect(translate('customer_groups.approvalEmail.decided.approved.body', 'fallback', { amount: '1.00', currencyCode: 'EUR' }))
      .toBe('de: 1.00 EUR')
    expect(mockResolveTranslations).not.toHaveBeenCalled()
  })

  it('falls back to the platform locale for an unsupported value or no key', async () => {
    await resolveApprovalEmailTranslator(makeContainer({ moduleConfigService: { getValue: async () => 'xx-unknown' } }), { tenantId: 'tenant-1' })
    await resolveApprovalEmailTranslator(makeContainer({ moduleConfigService: { getValue: async () => null } }), { tenantId: 'tenant-1' })
    await resolveApprovalEmailTranslator(makeContainer(), { tenantId: 'tenant-1' })
    expect(mockLoadDictionary).not.toHaveBeenCalled()
    expect(mockResolveTranslations).toHaveBeenCalledTimes(3)
  })
})

describe('sendApprovalRequestedBuyerEmails', () => {
  it('skips policy merchant', async () => {
    const { em } = makeEm()
    await sendApprovalRequestedBuyerEmails(em, makeContainer({ customerRbacService: allowAll }), { ...baseFacts, approvalPolicy: 'merchant' })
    expect(mockListCandidates).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('skips when the switch is off', async () => {
    const { em } = makeEm()
    const container = makeContainer({ customerRbacService: allowAll, moduleConfigService: { getValue: async () => false } })
    await sendApprovalRequestedBuyerEmails(em, container, baseFacts)
    expect(mockListCandidates).not.toHaveBeenCalled()
  })

  it('skips when customer_accounts is disabled or customerRbacService is absent', async () => {
    const { em } = makeEm()
    await sendApprovalRequestedBuyerEmails(em, makeContainer(), baseFacts)
    mockEnabledModules.clear()
    await sendApprovalRequestedBuyerEmails(em, makeContainer({ customerRbacService: allowAll }), baseFacts)
    expect(mockListCandidates).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('e-mails every eligible decider except the requester under policy both, with the exact amount', async () => {
    const { em, deliveries } = makeEm()
    mockListCandidates.mockResolvedValueOnce([
      { id: 'decider-1', email: 'decider1@example.com' },
      { id: 'requester-1', email: 'requester@example.com' },
      { id: 'decider-2', email: 'decider2@example.com' },
    ])
    const userHasAllFeatures = jest.fn(async (userId: string) => userId !== 'decider-2')
    await sendApprovalRequestedBuyerEmails(em, makeContainer({ customerRbacService: { userHasAllFeatures } }), baseFacts)

    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'decider1@example.com', tenantId: 'tenant-1', organizationId: 'org-1' }))
    expect(userHasAllFeatures).not.toHaveBeenCalledWith('requester-1', expect.anything(), expect.anything())
    expect(userHasAllFeatures).toHaveBeenCalledWith('decider-1', ['customer_groups.portal.approvals.decide'], { tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(mockPlatformTranslate).toHaveBeenCalledWith(
      'customer_groups.approvalEmail.requested.body',
      expect.any(String),
      { amount: '179.9982', currencyCode: 'EUR' },
    )
    expect(mockUrlForCustomerOrg).toHaveBeenCalledWith('org-1', '/', expect.objectContaining({ container: expect.anything() }))
    expect(deliveries).toEqual([expect.objectContaining({ kind: 'requested', recipientKey: 'decider-1', approvalId: 'approval-1' })])
  })

  it('sends nothing when no decider is eligible', async () => {
    const { em } = makeEm()
    mockListCandidates.mockResolvedValueOnce([{ id: 'decider-1', email: 'decider1@example.com' }])
    await sendApprovalRequestedBuyerEmails(em, makeContainer({ customerRbacService: { userHasAllFeatures: async () => false } }), { ...baseFacts, approvalPolicy: 'buyer' })
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('is a no-op on redelivery once every eligible decider has a row', async () => {
    const { em, finds } = makeEm({
      delivered: [{ kind: 'requested', recipientKey: 'decider-1', approvalId: 'approval-1', tenantId: 'tenant-1', organizationId: 'org-1' }],
    })
    mockListCandidates.mockResolvedValueOnce([{ id: 'decider-1', email: 'decider1@example.com' }])
    await sendApprovalRequestedBuyerEmails(em, makeContainer({ customerRbacService: allowAll }), baseFacts)
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(finds).toEqual([{ tenantId: 'tenant-1', organizationId: 'org-1', approvalId: 'approval-1', kind: 'requested' }])
  })

  it('keeps a sibling delivery when one recipient fails, reports each failure, and the redelivery retries only the failed one', async () => {
    let decider2Attempts = 0
    const { em, deliveries } = makeEm({
      failFlushFor: (row) => row.recipientKey === 'decider-2' && ++decider2Attempts === 1,
    })
    mockListCandidates.mockResolvedValue([
      { id: 'decider-1', email: 'decider1@example.com' },
      { id: 'decider-2', email: 'decider2@example.com' },
    ])
    const container = makeContainer({ customerRbacService: allowAll })

    const caught = await sendApprovalRequestedBuyerEmails(em, container, baseFacts).then(() => null, (error: unknown) => error)
    expect(caught).toBeInstanceOf(AggregateError)
    expect((caught as AggregateError).errors).toEqual([expect.objectContaining({ message: 'ledger write failure' })])
    expect(mockReportTelemetryError).toHaveBeenCalledTimes(1)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customer_groups',
      code: 'customer_groups.approval_email_failed',
      attributes: { tenantId: 'tenant-1', organizationId: 'org-1', approvalId: 'approval-1', kind: 'requested' },
    })
    expect(deliveries.map((row) => row.recipientKey)).toEqual(['decider-1'])

    mockSendEmail.mockClear()
    await sendApprovalRequestedBuyerEmails(em, container, baseFacts)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'decider2@example.com' }))
    expect(deliveries.map((row) => row.recipientKey).sort()).toEqual(['decider-1', 'decider-2'])
  })

  it('carries every failure in one AggregateError after all sends settled', async () => {
    const { em } = makeEm()
    mockListCandidates.mockResolvedValueOnce([
      { id: 'decider-1', email: 'decider1@example.com' },
      { id: 'decider-2', email: 'decider2@example.com' },
    ])
    mockSendEmail.mockImplementation(async (input) => {
      throw new Error(`550 mailbox ${input.to} rejected`)
    })

    const caught = await sendApprovalRequestedBuyerEmails(em, makeContainer({ customerRbacService: allowAll }), baseFacts)
      .then(() => null, (error: unknown) => error)

    expect((caught as AggregateError).errors).toHaveLength(2)
    expect(mockReportTelemetryError).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(mockReportTelemetryError.mock.calls.map((call) => call[1]))).not.toContain('@example.com')
    expect(mockLoggerWarn).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(mockLoggerWarn.mock.calls)).not.toContain('@example.com')
  })

  it('reports and rethrows a recipient lookup failure', async () => {
    const { em } = makeEm()
    mockListCandidates.mockRejectedValueOnce(new Error('lookup failed'))
    await expect(sendApprovalRequestedBuyerEmails(em, makeContainer({ customerRbacService: allowAll }), baseFacts)).rejects.toThrow('lookup failed')
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: 'customer_groups.approval_email_recipients_failed',
    }))
  })

  it('reports and rethrows when the portal URL cannot be built', async () => {
    const { em } = makeEm()
    mockListCandidates.mockResolvedValueOnce([{ id: 'decider-1', email: 'decider1@example.com' }])
    mockUrlForCustomerOrg.mockRejectedValueOnce(new Error('PLATFORM_PORTAL_BASE_URL is required'))
    await expect(sendApprovalRequestedBuyerEmails(em, makeContainer({ customerRbacService: allowAll }), baseFacts)).rejects.toThrow('PLATFORM_PORTAL_BASE_URL')
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'customer_groups.approval_email_failed' }))
  })
})

describe('sendApprovalDecidedRequesterEmail', () => {
  it('never e-mails a staff requester', async () => {
    const { em } = makeEm()
    await sendApprovalDecidedRequesterEmail(em, makeContainer(), { ...baseFacts, requestedBy: { actorType: 'staff_user', actorId: 'staff-1' } }, 'approved')
    expect(mockResolveRequesterEmail).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('skips when the switch is off or customer_accounts is disabled', async () => {
    const { em } = makeEm()
    await sendApprovalDecidedRequesterEmail(em, makeContainer({ moduleConfigService: { getValue: async () => false } }), baseFacts, 'approved')
    mockEnabledModules.clear()
    await sendApprovalDecidedRequesterEmail(em, makeContainer(), baseFacts, 'approved')
    expect(mockResolveRequesterEmail).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it.each(['approved', 'rejected', 'expired'] as const)('e-mails the requester once with kind %s', async (status) => {
    const { em, deliveries } = makeEm()
    mockResolveRequesterEmail.mockResolvedValue('requester@example.com')
    await sendApprovalDecidedRequesterEmail(em, makeContainer(), baseFacts, status)
    await sendApprovalDecidedRequesterEmail(em, makeContainer(), baseFacts, status)

    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'requester@example.com', tenantId: 'tenant-1', organizationId: 'org-1' }))
    expect(mockPlatformTranslate).toHaveBeenCalledWith(
      `customer_groups.approvalEmail.decided.${status}.body`,
      expect.any(String),
      { amount: '179.9982', currencyCode: 'EUR' },
    )
    expect(deliveries).toEqual([expect.objectContaining({ kind: status, recipientKey: 'requester-1' })])
  })

  it('is a no-op on redelivery once the requester has a row', async () => {
    const { em } = makeEm({
      delivered: [{ kind: 'approved', recipientKey: 'requester-1', approvalId: 'approval-1', tenantId: 'tenant-1', organizationId: 'org-1' }],
    })
    await sendApprovalDecidedRequesterEmail(em, makeContainer(), baseFacts, 'approved')
    expect(mockResolveRequesterEmail).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('sends nothing when the requester address cannot be resolved', async () => {
    const { em } = makeEm()
    mockResolveRequesterEmail.mockResolvedValueOnce(null)
    await sendApprovalDecidedRequesterEmail(em, makeContainer(), baseFacts, 'rejected')
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('retries after a one-shot transport failure, then never double-sends', async () => {
    let attempt = 0
    mockSendEmail.mockImplementation(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('transport failure')
    })
    const { em, deliveries } = makeEm()
    mockResolveRequesterEmail.mockResolvedValue('requester@example.com')

    await expect(sendApprovalDecidedRequesterEmail(em, makeContainer(), baseFacts, 'approved')).rejects.toBeInstanceOf(AggregateError)
    expect(deliveries).toEqual([])

    await sendApprovalDecidedRequesterEmail(em, makeContainer(), baseFacts, 'approved')
    await sendApprovalDecidedRequesterEmail(em, makeContainer(), baseFacts, 'approved')
    expect(mockSendEmail).toHaveBeenCalledTimes(2)
    expect(deliveries).toEqual([expect.objectContaining({ kind: 'approved', recipientKey: 'requester-1' })])
  })
})
