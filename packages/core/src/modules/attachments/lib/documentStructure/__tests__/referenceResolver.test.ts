/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { agentReferenceResolverDiKey, type AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  Attachment,
  AttachmentDocumentExtraction,
  AttachmentDocumentSection,
  AttachmentPartition,
} from '../../../data/entities'
import { register } from '../../../di'
import { registerAttachmentAccessResolvers } from '../../access-registry'
import { createAttachmentAccessContext } from '../../access-runner'
import type { AttachmentAccessInput } from '../../access-types'
import { buildCitationRef } from '../locator'
import {
  createDocumentSectionReferenceResolver,
  DOCUMENT_SECTION_REFERENCE_RESOLVER_ID,
} from '../referenceResolver'

type Row = Record<string, unknown>
type FindOptions = { fields?: string[] }

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(
    async (em: { __find: (entity: unknown, where: Row, options?: FindOptions) => Row[] }, entity: unknown, where: Row, options?: FindOptions) =>
      em.__find(entity, where, options),
  ),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const TENANT_B = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const ATTACHMENT_A = '55555555-5555-4555-8555-555555555555'
const ATTACHMENT_B = '66666666-6666-4666-8666-666666666666'
const ATTACHMENT_RESTRICTED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const EXTRACTION_RESTRICTED = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const USER_ALLOWED = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const USER_DENIED = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const EXTRACTION_A = '77777777-7777-4777-8777-777777777777'
const STALE_EXTRACTION_A = '88888888-8888-4888-8888-888888888888'
const EXTRACTION_B = '99999999-9999-4999-8999-999999999999'
const ANCHOR_1 = 'a'.repeat(32)
const ANCHOR_2 = 'b'.repeat(32)
const ANCHOR_STALE = 'c'.repeat(32)
const HASH_1 = '1'.repeat(64)
const HASH_2 = '2'.repeat(64)
const SCOPE_A = { tenantId: TENANT_A, organizationId: ORG_A }
const SCOPE_B = { tenantId: TENANT_B, organizationId: ORG_B }

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (typeof expected === 'object' && expected !== null && '$in' in expected) {
    return (expected as { $in: unknown[] }).$in.includes(actual)
  }
  return (actual ?? null) === (expected ?? null)
}

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) =>
    key === '$or'
      ? (value as Row[]).some((branch) => matchesWhere(row, branch))
      : matchesValue(row[key], value),
  )
}

function attachmentRow(id: string, scope: { tenantId: string; organizationId: string }, owner = 'customers:customer_person_profile'): Row {
  return {
    id,
    ...scope,
    entityId: owner,
    recordId: 'record-1',
    partitionCode: 'privateAttachments',
    fileName: 'policy.pdf',
    mimeType: 'application/pdf',
    storageMetadata: null,
  }
}

function denyUnlessDocumentsView(input: AttachmentAccessInput) {
  return Promise.resolve(
    input.subject.userFeatures.includes('documents.view')
      ? { ok: true as const }
      : { ok: false as const, status: 404 as const, reason: 'hidden' },
  )
}

function createAccessContainer() {
  const rbacService = {
    loadAcl: jest.fn(async () => ({ isSuperAdmin: false, organizations: [ORG_A] })),
    getEffectiveFeatures: jest.fn(async (subject: string) =>
      subject === USER_ALLOWED || subject === 'api_key:key-allowed'
        ? ['documents.view', 'customers.people.view']
        : ['customers.people.view']),
  }
  return { container: createContainer().register({ rbacService: asValue(rbacService) }), rbacService }
}

beforeEach(() => {
  registerAttachmentAccessResolvers([{
    moduleId: 'documents',
    resolvers: [{ id: 'documents.files', targetPartition: '*', targetEntity: 'documents:document', resolve: denyUnlessDocumentsView }],
    protectedTargets: [{ resolverId: 'documents.files', targetPartition: '*', targetEntity: 'documents:document' }],
  }])
})

afterEach(() => registerAttachmentAccessResolvers([]))

function createFakeEm() {
  const tables = new Map<unknown, Row[]>([
    [Attachment, [
      attachmentRow(ATTACHMENT_A, SCOPE_A),
      attachmentRow(ATTACHMENT_B, SCOPE_B),
      attachmentRow(ATTACHMENT_RESTRICTED, SCOPE_A, 'documents:document'),
    ]],
    [AttachmentPartition, [
      { code: 'privateAttachments', isPublic: false, tenantId: null, organizationId: null, accessResolverRequirements: [] },
    ]],
    [AttachmentDocumentExtraction, [
      { id: STALE_EXTRACTION_A, attachmentId: ATTACHMENT_A, ...SCOPE_A, deletedAt: null, createdAt: new Date('2026-11-01T00:00:00Z') },
      { id: EXTRACTION_A, attachmentId: ATTACHMENT_A, ...SCOPE_A, deletedAt: null, createdAt: new Date('2026-11-20T00:00:00Z') },
      { id: EXTRACTION_B, attachmentId: ATTACHMENT_B, ...SCOPE_B, deletedAt: null, createdAt: new Date('2026-11-20T00:00:00Z') },
      { id: EXTRACTION_RESTRICTED, attachmentId: ATTACHMENT_RESTRICTED, ...SCOPE_A, deletedAt: null, createdAt: new Date('2026-11-20T00:00:00Z') },
    ]],
    [AttachmentDocumentSection, [
      { extractionId: STALE_EXTRACTION_A, attachmentId: ATTACHMENT_A, anchorKey: ANCHOR_STALE, textSha256: HASH_1, ...SCOPE_A },
      { extractionId: EXTRACTION_A, attachmentId: ATTACHMENT_A, anchorKey: ANCHOR_1, textSha256: HASH_1, ...SCOPE_A },
      { extractionId: EXTRACTION_A, attachmentId: ATTACHMENT_A, anchorKey: ANCHOR_2, textSha256: HASH_2, ...SCOPE_A },
      { extractionId: EXTRACTION_B, attachmentId: ATTACHMENT_B, anchorKey: ANCHOR_1, textSha256: HASH_1, ...SCOPE_B },
      { extractionId: EXTRACTION_RESTRICTED, attachmentId: ATTACHMENT_RESTRICTED, anchorKey: ANCHOR_1, textSha256: HASH_2, ...SCOPE_A },
    ]],
  ])
  const queries: Array<{ entity: unknown; where: Row }> = []
  const em = {
    __find: (entity: unknown, where: Row, options?: FindOptions) => {
      queries.push({ entity, where })
      const rows = (tables.get(entity) ?? []).filter((row) => matchesWhere(row, where))
      const fields = options?.fields
      return fields ? rows.map((row) => Object.fromEntries(fields.map((field) => [field, row[field]]))) : rows
    },
  }
  return { em: em as unknown as EntityManager, queries }
}

function ref(attachmentId: string, anchorKey: string): string {
  return buildCitationRef({ attachmentId, anchorKey })
}

describe('attachments.document_section reference resolver', () => {
  it('reports an existing section of the live extraction with its text hash as version', async () => {
    const { em } = createFakeEm()
    const resolver = createDocumentSectionReferenceResolver(em)
    const result = await resolver.resolve([{ id: ref(ATTACHMENT_A, ANCHOR_1) }], SCOPE_A)
    expect(result.get(ref(ATTACHMENT_A, ANCHOR_1))).toEqual({ status: 'exists', version: HASH_1 })
  })

  it('reports not_found for an unknown attachment, an unknown anchor and a malformed ref', async () => {
    const { em } = createFakeEm()
    const resolver = createDocumentSectionReferenceResolver(em)
    const unknownAttachment = ref('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ANCHOR_1)
    const unknownAnchor = ref(ATTACHMENT_A, 'd'.repeat(32))
    const result = await resolver.resolve(
      [{ id: unknownAttachment }, { id: unknownAnchor }, { id: 'not-a-citation' }, { id: `${ATTACHMENT_A}#UPPER` }],
      SCOPE_A,
    )
    expect(result.get(unknownAttachment)).toEqual({ status: 'not_found' })
    expect(result.get(unknownAnchor)).toEqual({ status: 'not_found' })
    expect(result.get('not-a-citation')).toEqual({ status: 'not_found' })
    expect(result.get(`${ATTACHMENT_A}#UPPER`)).toEqual({ status: 'not_found' })
  })

  it('ignores sections that only exist in an older extraction', async () => {
    const { em } = createFakeEm()
    const resolver = createDocumentSectionReferenceResolver(em)
    const result = await resolver.resolve([{ id: ref(ATTACHMENT_A, ANCHOR_STALE) }], SCOPE_A)
    expect(result.get(ref(ATTACHMENT_A, ANCHOR_STALE))).toEqual({ status: 'not_found' })
  })

  it('accepts a matching pinned version and reports a mismatch with the current hash', async () => {
    const { em } = createFakeEm()
    const resolver = createDocumentSectionReferenceResolver(em)
    const result = await resolver.resolve(
      [
        { id: ref(ATTACHMENT_A, ANCHOR_1), version: HASH_1 },
        { id: ref(ATTACHMENT_A, ANCHOR_2), version: HASH_1 },
      ],
      SCOPE_A,
    )
    expect(result.get(ref(ATTACHMENT_A, ANCHOR_1))).toEqual({ status: 'exists', version: HASH_1 })
    expect(result.get(ref(ATTACHMENT_A, ANCHOR_2))).toEqual({ status: 'version_mismatch', currentVersion: HASH_2 })
  })

  it('never resolves a section of another organization and scopes every query', async () => {
    const { em, queries } = createFakeEm()
    const resolver = createDocumentSectionReferenceResolver(em)
    const foreign = ref(ATTACHMENT_B, ANCHOR_1)
    const own = ref(ATTACHMENT_A, ANCHOR_1)

    const asOrgA = await resolver.resolve([{ id: foreign }, { id: own }], SCOPE_A)
    expect(asOrgA.get(foreign)).toEqual({ status: 'not_found' })
    expect(asOrgA.get(own)).toEqual({ status: 'exists', version: HASH_1 })

    const asOrgB = await resolver.resolve([{ id: foreign }, { id: own }], SCOPE_B)
    expect(asOrgB.get(foreign)).toEqual({ status: 'exists', version: HASH_1 })
    expect(asOrgB.get(own)).toEqual({ status: 'not_found' })

    expect(queries.length).toBeGreaterThan(0)
    for (const query of queries.filter((entry) => entry.entity !== AttachmentPartition)) {
      expect(query.where.tenantId).toBeDefined()
      expect(query.where.organizationId).toBeDefined()
    }
  })

  it('answers a batch in at most four queries and skips the database for malformed refs only', async () => {
    const { em, queries } = createFakeEm()
    const resolver = createDocumentSectionReferenceResolver(em)
    await resolver.resolve(
      [{ id: ref(ATTACHMENT_A, ANCHOR_1) }, { id: ref(ATTACHMENT_A, ANCHOR_2) }, { id: ref(ATTACHMENT_B, ANCHOR_1) }],
      SCOPE_A,
    )
    expect(queries).toHaveLength(4)

    queries.length = 0
    const result = await resolver.resolve([{ id: 'garbage' }], SCOPE_A)
    expect(result.get('garbage')).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
  })

  describe('attachment read access for the run principal', () => {
    const restricted = ref(ATTACHMENT_RESTRICTED, ANCHOR_1)
    const open = ref(ATTACHMENT_A, ANCHOR_1)

    function resolverWithAccess() {
      const { em } = createFakeEm()
      const { container } = createAccessContainer()
      return createDocumentSectionReferenceResolver(em, { accessContext: () => createAttachmentAccessContext(container) })
    }

    it('resolves a protected attachment for a principal the owner policy allows', async () => {
      const result = await resolverWithAccess().resolve(
        [{ id: restricted, version: HASH_1 }],
        { ...SCOPE_A, principal: { userId: USER_ALLOWED } },
      )
      expect(result.get(restricted)).toEqual({ status: 'version_mismatch', currentVersion: HASH_2 })
    })

    it('answers not_found without a version for a principal the owner policy refuses', async () => {
      const resolver = resolverWithAccess()
      const scope = { ...SCOPE_A, principal: { userId: USER_DENIED } }
      const plain = await resolver.resolve([{ id: restricted }, { id: open }], scope)
      expect(plain.get(restricted)).toEqual({ status: 'not_found' })
      expect(plain.get(open)).toEqual({ status: 'exists', version: HASH_1 })

      const pinnedRight = await resolver.resolve([{ id: restricted, version: HASH_2 }], scope)
      const pinnedWrong = await resolver.resolve([{ id: restricted, version: HASH_1 }], scope)
      expect(pinnedRight.get(restricted)).toEqual({ status: 'not_found' })
      expect(pinnedWrong.get(restricted)).toEqual({ status: 'not_found' })
    })

    it('evaluates a principal acting through an API key as that key', async () => {
      const resolver = resolverWithAccess()
      const asAllowedKey = await resolver.resolve(
        [{ id: restricted }],
        { ...SCOPE_A, principal: { userId: USER_DENIED, apiKeyId: 'key-allowed' } },
      )
      const asDeniedKey = await resolver.resolve(
        [{ id: restricted }],
        { ...SCOPE_A, principal: { userId: USER_ALLOWED, apiKeyId: 'key-denied' } },
      )
      expect(asAllowedKey.get(restricted)).toEqual({ status: 'exists', version: HASH_2 })
      expect(asDeniedKey.get(restricted)).toEqual({ status: 'not_found' })
    })

    it('refuses protected attachments without a principal or without a user', async () => {
      const resolver = resolverWithAccess()
      const withoutPrincipal = await resolver.resolve([{ id: restricted }, { id: open }], SCOPE_A)
      expect(withoutPrincipal.get(restricted)).toEqual({ status: 'not_found' })
      expect(withoutPrincipal.get(open)).toEqual({ status: 'exists', version: HASH_1 })

      const withoutUser = await resolver.resolve([{ id: restricted }], { ...SCOPE_A, principal: { userId: null } })
      expect(withoutUser.get(restricted)).toEqual({ status: 'not_found' })
    })
  })

  it('fails closed without an organization scope', async () => {
    const { em } = createFakeEm()
    const resolver = createDocumentSectionReferenceResolver(em)
    await expect(
      resolver.resolve([{ id: ref(ATTACHMENT_A, ANCHOR_1) }], { tenantId: TENANT_A, organizationId: '' }),
    ).rejects.toThrow('[internal]')
  })

  it('is registered in the attachments DI under the agent reference resolver key', async () => {
    const { em } = createFakeEm()
    const { container: accessContainer } = createAccessContainer()
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ em: asValue(em), rbacService: asValue(accessContainer.resolve('rbacService')) })
    register(container as unknown as AppContainer)
    const resolver = container
      .createScope()
      .resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(DOCUMENT_SECTION_REFERENCE_RESOLVER_ID))
    expect(resolver.id).toBe(DOCUMENT_SECTION_REFERENCE_RESOLVER_ID)
    expect(resolver.contractVersion).toBe(1)
    const restricted = ref(ATTACHMENT_RESTRICTED, ANCHOR_1)
    const result = await resolver.resolve([{ id: ref(ATTACHMENT_A, ANCHOR_1) }], SCOPE_A)
    expect(result.get(ref(ATTACHMENT_A, ANCHOR_1))).toEqual({ status: 'exists', version: HASH_1 })
    const allowed = await resolver.resolve([{ id: restricted }], { ...SCOPE_A, principal: { userId: USER_ALLOWED } })
    const denied = await resolver.resolve([{ id: restricted }], { ...SCOPE_A, principal: { userId: USER_DENIED } })
    expect(allowed.get(restricted)).toEqual({ status: 'exists', version: HASH_2 })
    expect(denied.get(restricted)).toEqual({ status: 'not_found' })
  })

  it('batches polymorphic parent feature reads across many distinct owners without per-owner single lookups', async () => {
    const ownerIds = [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000003',
      '10000000-0000-4000-8000-000000000004',
      '10000000-0000-4000-8000-000000000005',
    ]
    const attachmentIds = [
      '20000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '20000000-0000-4000-8000-000000000003',
      '20000000-0000-4000-8000-000000000004',
      '20000000-0000-4000-8000-000000000005',
    ]
    const extractionIds = [
      '30000000-0000-4000-8000-000000000001',
      '30000000-0000-4000-8000-000000000002',
      '30000000-0000-4000-8000-000000000003',
      '30000000-0000-4000-8000-000000000004',
      '30000000-0000-4000-8000-000000000005',
    ]
    const rows = attachmentIds.map((id, i) => ({
      ...attachmentRow(id, SCOPE_A, 'sales:sales_note'),
      recordId: ownerIds[i],
    }))
    const tables = new Map<unknown, Row[]>([
      [Attachment, rows],
      [AttachmentPartition, [
        { code: 'privateAttachments', isPublic: false, tenantId: null, organizationId: null, accessResolverRequirements: [] },
      ]],
      [AttachmentDocumentExtraction, extractionIds.map((id, i) => ({
        id, attachmentId: attachmentIds[i], ...SCOPE_A, deletedAt: null, createdAt: new Date('2026-04-01T10:00:00Z'),
      }))],
      [AttachmentDocumentSection, extractionIds.map((extractionId, i) => ({
        extractionId, attachmentId: attachmentIds[i], anchorKey: ANCHOR_1, textSha256: HASH_1, ...SCOPE_A,
      }))],
    ])
    const em = {
      __find: (entity: unknown, where: Row) => (tables.get(entity) ?? []).filter((row) => matchesWhere(row, where)),
    } as unknown as EntityManager

    const readSingle = jest.fn(async () => 'sales.orders.view')
    const readBatch = jest.fn(async (_em: EntityManager, _scope: unknown, ids: string[]) => new Map(
      ids.map((id, idx) => [id.toLowerCase(), idx === 4 ? 'sales.quotes.view' : 'sales.orders.view']),
    ))
    const salesReader = Object.assign(readSingle, { readBatch })
    const rbacService = {
      loadAcl: jest.fn(async () => ({ isSuperAdmin: false, organizations: [ORG_A] })),
      getEffectiveFeatures: jest.fn(async () => ['sales.orders.view']),
    }
    const container = createContainer().register({
      em: asValue(em),
      rbacService: asValue(rbacService),
      'attachmentParentFeature.sales': asValue(salesReader),
    })

    const resolver = createDocumentSectionReferenceResolver(em, {
      accessContext: () => createAttachmentAccessContext(container),
    })
    const lookups = attachmentIds.map((id) => ({ id: ref(id, ANCHOR_1) }))
    const result = await resolver.resolve(lookups, { ...SCOPE_A, principal: { userId: USER_ALLOWED } })

    expect(readBatch).toHaveBeenCalledTimes(1)
    expect(readSingle).not.toHaveBeenCalled()
    expect(result.get(ref(attachmentIds[0], ANCHOR_1))).toEqual({ status: 'exists', version: HASH_1 })
    expect(result.get(ref(attachmentIds[3], ANCHOR_1))).toEqual({ status: 'exists', version: HASH_1 })
    expect(result.get(ref(attachmentIds[4], ANCHOR_1))).toEqual({ status: 'not_found' })
  })
})
