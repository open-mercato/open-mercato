/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { agentReferenceResolverDiKey, type AgentReferenceResolver } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { Attachment, AttachmentDocumentExtraction, AttachmentDocumentSection } from '../../../data/entities'
import { register } from '../../../di'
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

function createFakeEm() {
  const tables = new Map<unknown, Row[]>([
    [Attachment, [
      { id: ATTACHMENT_A, ...SCOPE_A },
      { id: ATTACHMENT_B, ...SCOPE_B },
    ]],
    [AttachmentDocumentExtraction, [
      { id: STALE_EXTRACTION_A, attachmentId: ATTACHMENT_A, ...SCOPE_A, deletedAt: null, createdAt: new Date('2026-11-01T00:00:00Z') },
      { id: EXTRACTION_A, attachmentId: ATTACHMENT_A, ...SCOPE_A, deletedAt: null, createdAt: new Date('2026-11-20T00:00:00Z') },
      { id: EXTRACTION_B, attachmentId: ATTACHMENT_B, ...SCOPE_B, deletedAt: null, createdAt: new Date('2026-11-20T00:00:00Z') },
    ]],
    [AttachmentDocumentSection, [
      { extractionId: STALE_EXTRACTION_A, attachmentId: ATTACHMENT_A, anchorKey: ANCHOR_STALE, textSha256: HASH_1, ...SCOPE_A },
      { extractionId: EXTRACTION_A, attachmentId: ATTACHMENT_A, anchorKey: ANCHOR_1, textSha256: HASH_1, ...SCOPE_A },
      { extractionId: EXTRACTION_A, attachmentId: ATTACHMENT_A, anchorKey: ANCHOR_2, textSha256: HASH_2, ...SCOPE_A },
      { extractionId: EXTRACTION_B, attachmentId: ATTACHMENT_B, anchorKey: ANCHOR_1, textSha256: HASH_1, ...SCOPE_B },
    ]],
  ])
  const queries: Array<{ entity: unknown; where: Row }> = []
  const em = {
    __find: (entity: unknown, where: Row, options?: FindOptions) => {
      queries.push({ entity, where })
      const rows = (tables.get(entity) ?? []).filter((row) =>
        Object.entries(where).every(([key, value]) => matchesValue(row[key], value)),
      )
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
    for (const query of queries) {
      expect(query.where.tenantId).toBeDefined()
      expect(query.where.organizationId).toBeDefined()
    }
  })

  it('answers a batch in at most three queries and skips the database for malformed refs only', async () => {
    const { em, queries } = createFakeEm()
    const resolver = createDocumentSectionReferenceResolver(em)
    await resolver.resolve(
      [{ id: ref(ATTACHMENT_A, ANCHOR_1) }, { id: ref(ATTACHMENT_A, ANCHOR_2) }, { id: ref(ATTACHMENT_B, ANCHOR_1) }],
      SCOPE_A,
    )
    expect(queries).toHaveLength(3)

    queries.length = 0
    const result = await resolver.resolve([{ id: 'garbage' }], SCOPE_A)
    expect(result.get('garbage')).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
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
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ em: asValue(em) })
    register(container as unknown as AppContainer)
    const resolver = container
      .createScope()
      .resolve<AgentReferenceResolver>(agentReferenceResolverDiKey(DOCUMENT_SECTION_REFERENCE_RESOLVER_ID))
    expect(resolver.id).toBe(DOCUMENT_SECTION_REFERENCE_RESOLVER_ID)
    expect(resolver.contractVersion).toBe(1)
    const result = await resolver.resolve([{ id: ref(ATTACHMENT_A, ANCHOR_1) }], SCOPE_A)
    expect(result.get(ref(ATTACHMENT_A, ANCHOR_1))).toEqual({ status: 'exists', version: HASH_1 })
  })
})
