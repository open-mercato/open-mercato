import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { listBuyerDeciderCandidates, resolveRequesterEmail, type ApprovalEmailContext } from '../approvalEmailRecipients'

const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

const CUSTOMER_USER_MAP = {
  entityId: 'customer_accounts:customer_user',
  fields: [{ field: 'email', hashField: 'email_hash' }, { field: 'display_name' }],
}

describe('approval e-mail recipients (real encryption)', () => {
  const dekKey = Buffer.alloc(32, 9).toString('base64')
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeAll(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterAll(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  beforeEach(() => jest.clearAllMocks())

  function contextFor(tenantId: string): ApprovalEmailContext {
    return { tenantId, organizationId: randomUUID(), approvalId: randomUUID(), kind: 'requested' }
  }

  function createEncryptionService(): TenantDataEncryptionService {
    const policyEm = {
      execute: async (_sql: string, params: unknown[]) =>
        params[0] === CUSTOMER_USER_MAP.entityId
          ? [{ entity_id: CUSTOMER_USER_MAP.entityId, fields_json: CUSTOMER_USER_MAP.fields }]
          : [],
    }
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async (tenantId) => ({ tenantId, key: dekKey, fetchedAt: Date.now() }),
      createTenantDek: async (tenantId) => ({ tenantId, key: dekKey, fetchedAt: Date.now() }),
    }
    return new TenantDataEncryptionService(policyEm as never, { kms })
  }

  function makeContainer(service: TenantDataEncryptionService | null) {
    return {
      resolve: (name: string) => {
        if (name === 'tenantEncryptionService' && service) return service
        const error = new Error(`Could not resolve '${name}'.`)
        error.name = 'AwilixResolutionError'
        throw error
      },
    }
  }

  function makeDomainEm(rows: Array<Record<string, unknown>>) {
    const execute = jest.fn(async (sql: string) => (sql.includes('from customer_users') ? rows : []))
    return { em: { execute } as unknown as EntityManager, execute }
  }

  it('decrypts every candidate address instead of returning ciphertext', async () => {
    const tenantId = randomUUID()
    const service = createEncryptionService()
    const plainEmails = ['decider1@example.com', 'decider2@example.com']
    const encrypted = await Promise.all(
      plainEmails.map((email) => service.encryptEntityPayload(CUSTOMER_USER_MAP.entityId, { email }, tenantId)),
    )
    encrypted.forEach((row, index) => expect(row.email).not.toBe(plainEmails[index]))

    const { em } = makeDomainEm(encrypted.map((row, index) => ({ id: `candidate-${index}`, email: row.email })))
    const candidates = await listBuyerDeciderCandidates(em, makeContainer(service), contextFor(tenantId), 'company-1')

    expect(candidates).toEqual([
      { id: 'candidate-0', email: plainEmails[0] },
      { id: 'candidate-1', email: plainEmails[1] },
    ])
  })

  it('decrypts the requester address instead of returning ciphertext', async () => {
    const tenantId = randomUUID()
    const service = createEncryptionService()
    const encrypted = await service.encryptEntityPayload(CUSTOMER_USER_MAP.entityId, { email: 'requester@example.com' }, tenantId)
    expect(encrypted.email).not.toBe('requester@example.com')

    const { em } = makeDomainEm([{ id: 'requester-1', email: encrypted.email }])
    await expect(resolveRequesterEmail(em, makeContainer(service), contextFor(tenantId), 'requester-1'))
      .resolves.toBe('requester@example.com')
  })

  it('keeps a plaintext address when the tenant has encryption off', async () => {
    const service = createEncryptionService()
    delete process.env.TENANT_DATA_ENCRYPTION
    try {
      const { em } = makeDomainEm([{ id: 'requester-1', email: 'plain@example.com' }])
      await expect(resolveRequesterEmail(em, makeContainer(service), contextFor(randomUUID()), 'requester-1'))
        .resolves.toBe('plain@example.com')
    } finally {
      process.env.TENANT_DATA_ENCRYPTION = 'yes'
    }
  })

  it('keeps a plaintext address when no encryption service is registered and the tenant has no map', async () => {
    const { em } = makeDomainEm([{ id: 'candidate-0', email: 'plain@example.com' }])
    const candidates = await listBuyerDeciderCandidates(em, makeContainer(null), contextFor(randomUUID()), 'company-1')
    expect(candidates).toEqual([{ id: 'candidate-0', email: 'plain@example.com' }])
  })

  it('scopes both queries to the tenant and organization, active users only, capped at 100 and ordered by id', async () => {
    const context = contextFor(randomUUID())
    const { em, execute } = makeDomainEm([])

    await listBuyerDeciderCandidates(em, makeContainer(null), context, 'company-1')
    await resolveRequesterEmail(em, makeContainer(null), context, 'requester-1')

    const [candidatesSql, candidatesParams] = execute.mock.calls.find(([sql]) => sql.includes('customer_entity_id'))!
    expect(candidatesSql).toMatch(/tenant_id = \? and organization_id = \? and customer_entity_id = \?/)
    expect(candidatesSql).toMatch(/deleted_at is null and is_active = true/)
    expect(candidatesSql).toMatch(/order by id\s+limit 100/)
    expect(candidatesParams).toEqual([context.tenantId, context.organizationId, 'company-1'])

    const [requesterSql, requesterParams] = execute.mock.calls.find(([sql]) => sql.includes('where id = ?'))!
    expect(requesterSql).toMatch(/tenant_id = \? and organization_id = \?/)
    expect(requesterSql).toMatch(/deleted_at is null and is_active = true/)
    expect(requesterParams).toEqual(['requester-1', context.tenantId, context.organizationId])
  })

  it('skips and reports a value that does not decrypt to an address, without the value', async () => {
    const tenantId = randomUUID()
    const service = createEncryptionService()
    const undecryptable = await service.encryptEntityPayload(CUSTOMER_USER_MAP.entityId, { email: 'leak@example.com' }, tenantId)
    const original = String(undecryptable.email)
    const corrupted = original.replace(/^(.{8})(.)/, (_match, head: string, character: string) =>
      `${head}${character === 'A' ? 'B' : 'A'}`,
    )
    expect(corrupted).not.toBe(original)
    const good = await service.encryptEntityPayload(CUSTOMER_USER_MAP.entityId, { email: 'good@example.com' }, tenantId)
    const context = contextFor(tenantId)
    const { em } = makeDomainEm([
      { id: 'broken', email: corrupted },
      { id: 'good', email: good.email },
      { id: 'not-an-address', email: 'no-at-sign' },
    ])

    const candidates = await listBuyerDeciderCandidates(em, makeContainer(service), context, 'company-1')

    expect(candidates).toEqual([{ id: 'good', email: 'good@example.com' }])
    expect(mockReportTelemetryError).toHaveBeenCalledTimes(2)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customer_groups',
      code: 'customer_groups.approval_email_recipient_unusable',
      attributes: {
        tenantId: context.tenantId,
        organizationId: context.organizationId,
        approvalId: context.approvalId,
        kind: 'requested',
      },
    })
    expect(JSON.stringify(mockReportTelemetryError.mock.calls)).not.toContain('@example.com')
  })
})
