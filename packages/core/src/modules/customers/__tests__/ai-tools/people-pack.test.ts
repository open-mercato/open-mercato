/**
 * Step 3.9 — `customers.list_people` / `customers.get_person` unit tests.
 *
 * Phase 3a of `2026-04-27-ai-tools-api-backed-dry-refactor`: the list tool
 * delegates to the in-process API operation runner over
 * `GET /api/customers/people`. Tests mock the runner module rather than the
 * ORM/query engine.
 */
const findWithDecryptionMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const loadCustomFieldValuesMock = jest.fn()
const runMock = jest.fn()
const createRunnerMock = jest.fn((..._args: unknown[]) => ({ run: runMock }))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: (...args: unknown[]) => loadCustomFieldValuesMock(...args),
}))

jest.mock(
  '@open-mercato/shared/lib/ai/api-operation-runner',
  () => {
    const actual = jest.requireActual(
      '@open-mercato/shared/lib/ai/api-operation-runner',
    )
    return {
      ...actual,
      createAiApiOperationRunner: (...args: unknown[]) => createRunnerMock(...args),
    }
  },
)

import './scope-fixture'
import type { AiApiOperationRequest } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { MAX_IDS_PER_REQUEST, parseIdsParam } from '@open-mercato/shared/lib/crud/ids'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import peopleAiTools from '../../ai-tools/people-pack'
import type { CustomersToolContext } from '../../ai-tools/types'
import { knownFeatureIds, makeCtx } from './shared'

function findTool(name: string) {
  const tool = peopleAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

describe('customers.list_people', () => {
  const tool = findTool('customers.list_people')

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
    loadCustomFieldValuesMock.mockReset()
    runMock.mockReset()
    createRunnerMock.mockClear()
  })

  it('declares a RBAC view feature that exists in acl.ts', () => {
    expect(tool.requiredFeatures).toBeDefined()
    expect(tool.requiredFeatures!.length).toBeGreaterThan(0)
    for (const feature of tool.requiredFeatures!) {
      expect(knownFeatureIds.has(feature)).toBe(true)
    }
    expect(tool.isMutation).toBeFalsy()
  })

  it('caps limit at 100 via input schema', () => {
    const parsed = tool.inputSchema.safeParse({ limit: 150 })
    expect(parsed.success).toBe(false)
  })

  it('delegates to the API runner with default page/pageSize and maps the response', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        items: [
          {
            id: 'p1',
            display_name: 'Alice',
            primary_email: 'alice@example.com',
            tenant_id: 'tenant-1',
            organization_id: 'org-1',
            created_at: '2024-01-01T00:00:00.000Z',
          },
        ],
        total: 1,
      },
    })
    const ctx = makeCtx()
    const result = (await tool.handler({}, ctx as any)) as Record<string, unknown>
    const items = result.items as Array<Record<string, unknown>>
    expect(items.map((entry) => entry.id)).toEqual(['p1'])
    expect(items[0].displayName).toBe('Alice')
    expect(items[0].primaryEmail).toBe('alice@example.com')
    expect(result.limit).toBe(50)
    expect(result.offset).toBe(0)
    expect(result.total).toBe(1)

    expect(runMock).toHaveBeenCalledTimes(1)
    const operation = runMock.mock.calls[0][0]
    expect(operation.method).toBe('GET')
    expect(operation.path).toBe('/customers/people')
    expect(operation.query).toMatchObject({ page: 1, pageSize: 50 })
    expect(operation.query.search).toBeUndefined()
  })

  it('reads both adjacent pages when offset is not a multiple of limit', async () => {
    const ids = Array.from({ length: 11 }, (_, i) => ({ id: 'p' + i }))
    runMock.mockResolvedValueOnce({ success: true, data: { items: ids.slice(0, 6), total: 11 } })
      .mockResolvedValueOnce({ success: true, data: { items: ids.slice(6), total: 11 } })
    const result = await tool.handler({ offset: 3, limit: 6 }, makeCtx() as unknown as CustomersToolContext)
    expect(result).toMatchObject({ items: ids.slice(3, 9), total: 11, limit: 6, offset: 3 })
    expect(runMock.mock.calls.map(([op]) => op.query.page)).toEqual([1, 2])
  })

  it('translates q/limit/offset/tags inputs to API query params', async () => {
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { items: [], total: 0 } })
    const ctx = makeCtx()
    await tool.handler(
      {
        q: '  taylor  ',
        limit: 10,
        offset: 20,
        tags: ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'],
      },
      ctx as any,
    )
    const operation = runMock.mock.calls[0][0]
    expect(operation.query.search).toBe('taylor')
    expect(operation.query.pageSize).toBe(10)
    // offset 20 with limit 10 → page 3
    expect(operation.query.page).toBe(3)
    expect(operation.query.tagIds).toBe(
      '11111111-1111-1111-1111-111111111111,22222222-2222-2222-2222-222222222222',
    )
  })

  it('unions legacy and active secondary affiliations within allowed organizations and deduplicates linked people', async () => {
    findWithDecryptionMock.mockResolvedValueOnce([
      { id: 'p1', tenantId: 'tenant-1', organizationId: 'org-1' },
      { id: 'p2', tenantId: 'tenant-1', organizationId: 'org-1' },
      { id: 'p3', tenantId: 'tenant-1', organizationId: 'org-2' },
      { id: 'p4', tenantId: 'tenant-1', organizationId: 'org-1' },
      { id: 'p5', tenantId: 'tenant-2', organizationId: 'org-1' },
    ])
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { items: [], total: 0 } })
    const ctx = makeCtx({ organizationId: null, allowedOrganizationIds: ['org-1'] })
    await tool.handler(
      { companyId: '33333333-3333-3333-3333-333333333333' },
      ctx as any,
    )
    const scopedCompany = {
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-1'] },
      company: '33333333-3333-3333-3333-333333333333',
    }
    expect(findWithDecryptionMock.mock.calls[0][2]).toMatchObject({
      kind: 'person', tenantId: 'tenant-1', organizationId: { $in: ['org-1'] }, deletedAt: null,
      $or: [
        { personCompanyLinks: { $some: { ...scopedCompany, employmentStatus: 'active', deletedAt: null } } },
        { personProfile: scopedCompany, personCompanyLinks: { $none: { ...scopedCompany, employmentStatus: 'ended', deletedAt: null } } },
      ],
    })
    expect(findWithDecryptionMock.mock.calls[0][3]).toMatchObject({ limit: 301, offset: 0, orderBy: { id: 'asc' } })
    const operation = runMock.mock.calls[0][0]
    expect(operation.query.ids).toBe('p1,p2,p4')
  })

  it('intersects selected person IDs with active company affiliations and fails closed on empty overlap', async () => {
    const companyId = 'c198b3bc-5f23-4f2d-ac36-b412bee3fe93'
    const selected = '06ad27b4-9a9f-4568-93e1-cf54b7cac485'
    const outside = '37971547-c7ea-4fd7-930f-d65e8c1f6192'
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const ctx = makeCtx({ userFeatures: ['customers.*'] }) as unknown as CustomersToolContext
    findWithDecryptionMock.mockResolvedValueOnce([{ ...scope, id: outside }, { ...scope, id: selected }])
      .mockResolvedValueOnce([{ ...scope, id: outside }])
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { items: [], total: 0 } })
    await tool.handler({ companyId, ids: [selected] }, ctx)
    expect(findWithDecryptionMock.mock.calls[0][2].id).toEqual({ $in: [selected] })
    expect(runMock.mock.calls[0][0].query.ids).toBe(selected)
    await tool.handler({ companyId, ids: [selected] }, ctx)
    expect(runMock.mock.calls[1][0].query.ids).toBe('00000000-0000-0000-0000-000000000000')
  })

  it('filters and pages all affiliations past the CRUD ids cap in global ID order', async () => {
    const companyId = 'c198b3bc-5f23-4f2d-ac36-b412bee3fe93'
    const tag = '06ad27b4-9a9f-4568-93e1-cf54b7cac485'
    const ids = Array.from({ length: MAX_IDS_PER_REQUEST + 25 }, (_, index) =>
      `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const members = ids.map((id) => ({ ...scope, id }))
    const visible = new Set(ids.filter((_id, index) => index % 4 === 0))
    runMock.mockImplementation(async ({ path, query }: AiApiOperationRequest) => {
      expect(path).toBe('/customers/people')
      expect(query).toMatchObject({ search: 'west', tagIds: tag })
      const batch = parseIdsParam(query?.ids)
      expect(batch.join(',')).toBe(query?.ids)
      const matches = batch.filter((id) => visible.has(id)).sort((a, b) => a.localeCompare(b))
      const start = (Number(query?.page) - 1) * Number(query?.pageSize)
      const items = matches.slice(start, start + Number(query?.pageSize)).map((id) => ({ id }))
      return { success: true, statusCode: 200, data: { items, total: matches.length } }
    })
    const ctx = makeCtx() as unknown as CustomersToolContext
    for (const offset of [48, 53, 54, 60]) {
      findWithDecryptionMock.mockResolvedValueOnce(members)
      const result = await tool.handler({ companyId, q: 'west', tags: [tag], limit: 6, offset }, ctx)
      expect(result).toMatchObject({
        items: [...visible].slice(offset, offset + 6).map((id) => ({ id })),
        total: visible.size, totalIsCapped: false, limit: 6, offset,
      })
    }
  })

  it('bounds company reads even with sparse matches and lets the client continue after an empty window', async () => {
    const companyId = 'c198b3bc-5f23-4f2d-ac36-b412bee3fe93'
    const rows = Array.from({ length: 950 }, (_, index) => ({
      tenantId: 'tenant-1', organizationId: 'org-1', id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    }))
    findWithDecryptionMock.mockImplementation(async (_em, _entity, _where, options) => {
      expect(options.limit).toBe(301)
      return rows.slice(options.offset, options.offset + options.limit)
    })
    runMock.mockImplementation(async ({ query }: AiApiOperationRequest) => {
      const items = parseIdsParam(query?.ids).filter((id) => id === rows[480].id).map((id) => ({ id }))
      return { success: true, data: { items, total: items.length } }
    })
    const ctx = makeCtx() as unknown as CustomersToolContext
    const input = { companyId, limit: 1, q: 'west' }
    const first = await tool.handler(input, ctx)
    expect(first).toMatchObject({ items: [], total: 0, totalIsCapped: true, nextPage: { companyWindow: 1, offset: 0 } })
    expect(runMock).toHaveBeenCalledTimes(3)
    const second = await tool.handler({ ...input, companyWindow: 1 }, ctx)
    expect(second).toMatchObject({ items: [{ id: rows[480].id }], total: 1, totalIsCapped: true, nextPage: { companyWindow: 2, offset: 0 } })
    expect(findWithDecryptionMock.mock.calls[1][3].offset).toBe(300)
    expect(runMock).toHaveBeenCalledTimes(6)
  })

  it('rejects a partial company list if a later batch fails after the requested page is full', async () => {
    const companyId = 'c198b3bc-5f23-4f2d-ac36-b412bee3fe93'
    const profiles = Array.from({ length: MAX_IDS_PER_REQUEST + 1 }, (_, index) => ({
      tenantId: 'tenant-1', organizationId: 'org-1', id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    }))
    findWithDecryptionMock.mockResolvedValueOnce(profiles)
    runMock.mockResolvedValueOnce({ success: true, data: { items: [{ id: profiles[0].id }], total: 1 } })
      .mockResolvedValueOnce({ success: false, statusCode: 403, error: 'Forbidden' })
    await expect(tool.handler({ companyId, limit: 1 }, makeCtx() as unknown as CustomersToolContext))
      .rejects.toThrow('Forbidden')
  })

  it('does not resolve affiliation IDs without company visibility or allowed organizations', async () => {
    const input = { companyId: 'c198b3bc-5f23-4f2d-ac36-b412bee3fe93' }
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { items: [], total: 0 } })
    for (const ctx of [
      makeCtx({ userFeatures: ['customers.people.view'] }),
      makeCtx({ organizationId: null, allowedOrganizationIds: [] }),
    ]) {
      await tool.handler(input, ctx as unknown as CustomersToolContext)
      expect(runMock).toHaveBeenLastCalledWith(expect.objectContaining({
        query: expect.objectContaining({ ids: '00000000-0000-0000-0000-000000000000' }),
      }))
    }
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('feeds nil uuid as ids when companyId resolves to no people (route returns empty)', async () => {
    findWithDecryptionMock.mockResolvedValue([])
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { items: [], total: 0 } })
    const ctx = makeCtx()
    const result = (await tool.handler(
      { companyId: '33333333-3333-3333-3333-333333333333' },
      ctx as any,
    )) as Record<string, unknown>
    const operation = runMock.mock.calls[0][0]
    expect(operation.query.ids).toBe('00000000-0000-0000-0000-000000000000')
    expect((result.items as unknown[]).length).toBe(0)
    expect(result.total).toBe(0)
  })

  it('rejects calls without a tenant context', async () => {
    const ctx = makeCtx({ tenantId: null })
    await expect(tool.handler({}, ctx as any)).rejects.toThrow(/Tenant context is required/)
  })

  it('bubbles a clean Error when the runner reports failure', async () => {
    runMock.mockResolvedValue({ success: false, statusCode: 403, error: 'forbidden by route policy' })
    const ctx = makeCtx()
    await expect(tool.handler({}, ctx as any)).rejects.toThrow('forbidden by route policy')
  })
})

describe('customers.get_person', () => {
  const tool = findTool('customers.get_person')

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
    loadCustomFieldValuesMock.mockReset()
    runMock.mockReset()
    createRunnerMock.mockClear()
  })

  const missingId = '0e4a4e66-2894-4f6c-96bb-fdfa32a9177b'
  const existingId = 'ba9d7593-367c-4a93-9918-c998ff3e5a1d'

  it('declares same name/schema/requiredFeatures and is not a mutation', () => {
    expect(tool.name).toBe('customers.get_person')
    expect(tool.requiredFeatures).toEqual(['customers.people.view'])
    expect(tool.isMutation).toBeFalsy()
    expect(tool.inputSchema.safeParse({ personId: existingId }).success).toBe(true)
    expect(tool.inputSchema.safeParse({ personId: 'not-a-uuid' }).success).toBe(false)
  })

  it('returns { found: false } when the API responds 404', async () => {
    runMock.mockResolvedValue({ success: false, statusCode: 404, error: 'Person not found' })
    const ctx = makeCtx()
    const result = (await tool.handler({ personId: missingId }, ctx as any)) as Record<string, unknown>
    expect(result.found).toBe(false)
    expect(result.personId).toBe(missingId)
    const operation = runMock.mock.calls[0][0]
    expect(operation.method).toBe('GET')
    expect(operation.path).toBe(`/customers/people/${missingId}`)
    expect(operation.query).toBeUndefined()
  })

  it('returns { found: false } when the API responds 403 (cross-tenant/org)', async () => {
    runMock.mockResolvedValue({ success: false, statusCode: 403, error: 'Access denied' })
    const ctx = makeCtx()
    const result = (await tool.handler({ personId: existingId }, ctx as any)) as Record<string, unknown>
    expect(result.found).toBe(false)
  })

  it('bubbles a clean Error for non-404/403 runner failures', async () => {
    runMock.mockResolvedValue({ success: false, statusCode: 500, error: 'boom' })
    const ctx = makeCtx()
    await expect(tool.handler({ personId: existingId }, ctx as any)).rejects.toThrow('boom')
  })

  it('maps a populated detail payload (no includeRelated) into the AI shape', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        person: {
          id: existingId,
          displayName: 'Alice',
          description: null,
          primaryEmail: 'alice@example.com',
          primaryPhone: null,
          status: 'active',
          lifecycleStage: null,
          source: null,
          ownerUserId: null,
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2024-01-02T00:00:00.000Z',
        },
        profile: {
          id: 'prof-1',
          firstName: 'Alice',
          lastName: 'Example',
          preferredName: null,
          jobTitle: 'CTO',
          department: null,
          seniority: null,
          timezone: null,
          linkedInUrl: null,
          twitterUrl: null,
          companyEntityId: null,
        },
        customFields: { notes: 'vip' },
        companies: [
          { id: 'c1', displayName: 'Primary', isPrimary: true },
          { id: 'c2', displayName: 'Secondary', isPrimary: false, extra: 'ignored' },
        ],
      },
    })
    const ctx = makeCtx()
    const result = (await tool.handler({ personId: existingId }, ctx as any)) as Record<string, unknown>
    expect(result.found).toBe(true)
    const person = result.person as Record<string, unknown>
    expect(person.displayName).toBe('Alice')
    expect(person.tenantId).toBe('tenant-1')
    const profile = result.profile as Record<string, unknown>
    expect(profile.jobTitle).toBe('CTO')
    expect(result.customFields).toEqual({ notes: 'vip' })
    expect(result.companies).toEqual([
      { id: 'c1', displayName: 'Primary', isPrimary: true },
      { id: 'c2', displayName: 'Secondary', isPrimary: false },
    ])
    expect(result.related).toBeNull()
  })

  it('applies company name field access to the affiliation summary', async () => {
    const fixture = createRecordAccessFixture({ fieldLevels: { 'customers:customer_entity': { displayName: 'hidden' } } })
    const ctx = makeCtx()
    ctx.container.resolve.mockImplementation((name: string) => {
      if (name === 'accessScopeFieldHook') return fixture.fieldHook
      return undefined
    })
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: {
      person: { id: existingId }, companies: [{ id: 'c1', displayName: 'Private company', isPrimary: false }],
    } })
    const result = await tool.handler({ personId: existingId }, ctx as unknown as CustomersToolContext)
    expect(result).toMatchObject({ companies: [{ id: 'c1', displayName: null, isPrimary: false }] })
  })

  it('includeRelated: true requests every relation via include and maps the aggregated payload', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        person: {
          id: existingId,
          displayName: 'Alice',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2024-01-02T00:00:00.000Z',
        },
        profile: null,
        customFields: {},
        addresses: [
          {
            id: 'addr-1',
            name: 'HQ',
            purpose: 'billing',
            addressLine1: '1 Main St',
            isPrimary: true,
          },
        ],
        activities: [
          {
            id: 'act-1',
            activityType: 'call',
            subject: 'Intro',
            body: null,
            occurredAt: '2024-01-03T00:00:00.000Z',
            createdAt: '2024-01-03T00:00:00.000Z',
          },
        ],
        comments: [
          {
            id: 'note-1',
            body: 'Hello',
            authorUserId: 'user-1',
            createdAt: '2024-01-03T00:00:00.000Z',
          },
        ],
        todos: [
          {
            id: 'task-1',
            todoId: 'task-1',
            todoSource: 'example',
            createdAt: '2024-01-03T00:00:00.000Z',
          },
        ],
        interactions: [
          {
            id: 'int-1',
            interactionType: 'task',
            title: 'Follow up',
            status: 'planned',
            scheduledAt: '2024-01-04T00:00:00.000Z',
          },
        ],
        tags: [{ id: 'tag-1', label: 'VIP', color: '#ff0000' }],
        deals: [
          {
            id: 'deal-1',
            title: 'Big deal',
            status: 'open',
            pipelineStageId: 'stage-1',
            valueAmount: '1000',
            valueCurrency: 'USD',
          },
        ],
      },
    })
    const ctx = makeCtx()
    const result = (await tool.handler(
      { personId: existingId, includeRelated: true },
      ctx as any,
    )) as Record<string, unknown>
    expect(result.found).toBe(true)
    const operation = runMock.mock.calls[0][0]
    expect(operation.path).toBe(`/customers/people/${existingId}`)
    expect(operation.query.include).toBe('addresses,comments,activities,interactions,deals,todos')
    const related = result.related as Record<string, unknown>
    expect(Array.isArray(related.addresses)).toBe(true)
    expect((related.addresses as any[])[0].id).toBe('addr-1')
    expect((related.activities as any[])[0].activityType).toBe('call')
    expect((related.notes as any[])[0].body).toBe('Hello')
    expect((related.tasks as any[])[0].todoId).toBe('task-1')
    expect((related.interactions as any[])[0].interactionType).toBe('task')
    expect((related.tags as any[])[0]).toEqual({
      id: 'tag-1',
      slug: 'VIP',
      label: 'VIP',
      color: '#ff0000',
    })
    expect((related.deals as any[])[0].id).toBe('deal-1')
  })

  it('rejects calls without a tenant context', async () => {
    const ctx = makeCtx({ tenantId: null })
    await expect(tool.handler({ personId: existingId }, ctx as any)).rejects.toThrow(
      /Tenant context is required/,
    )
  })
})
