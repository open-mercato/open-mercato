import type { EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
import { companyMergeHierarchyBlockerCodes } from '../entityMergePreflight'
import { COMPANY_HIERARCHY_MAX_DEPTH } from '../companyHierarchy'

const survivor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const source = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const other = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function run(options: { parents: Record<string, string | null>; survivorChain: string[]; newParentChainLength?: number; height?: number }) {
  const execute = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('from customer_companies where entity_id in')) {
      return [survivor, source].map((id) => ({ entity_id: id, parent_company_id: options.parents[id] ?? null }))
    }
    if (sql.includes('ancestors as')) {
      return params[2] === survivor
        ? options.survivorChain.map((id) => ({ id }))
        : Array.from({ length: options.newParentChainLength ?? 1 }, (_, index) => ({ id: `x${index}` }))
    }
    if (sql.includes('descendants as')) return [{ height: options.height ?? 0 }]
    return []
  })
  const input = { em: { execute }, tenantId: 't', organizationId: 'o', survivorId: survivor, sourceId: source } as unknown as EntityMergeParticipantInput
  return companyMergeHierarchyBlockerCodes(input)
}

describe('companyMergeHierarchyBlockerCodes', () => {
  it('allows unrelated companies', async () => {
    await expect(run({ parents: {}, survivorChain: [survivor] })).resolves.toEqual([])
  })
  it('allows the survivor being a direct child of the source', async () => {
    await expect(run({ parents: { [survivor]: source, [source]: other }, survivorChain: [survivor, source, other] })).resolves.toEqual([])
  })
  it('blocks a cycle when the source is a further ancestor of the survivor', async () => {
    await expect(run({ parents: { [survivor]: other }, survivorChain: [survivor, other, source] })).resolves.toEqual(['hierarchy_cycle'])
  })
  it('blocks a merged hierarchy that is too deep', async () => {
    await expect(run({ parents: { [survivor]: other }, survivorChain: [survivor, other], newParentChainLength: 20, height: COMPANY_HIERARCHY_MAX_DEPTH - 19 }))
      .resolves.toEqual(['hierarchy_too_deep'])
  })
})
