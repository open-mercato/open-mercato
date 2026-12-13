import { createActorPrivacyHandler as createCatalogHandler } from '../modules/catalog/lib/actorPrivacy'
import { createActorPrivacyHandler as createProgressHandler } from '../modules/progress/lib/actorPrivacy'
import { createActorPrivacyHandler as createWmsHandler } from '../modules/wms/lib/actorPrivacy'

import { createActorPrivacyHandler as createWorkflowsHandler } from '../modules/workflows/lib/actorPrivacy'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const subject = { kind: 'auth:user', id: '33333333-3333-4333-8333-333333333333' }

describe('staff attribution privacy', () => {
  it.each([
    { createHandler: createCatalogHandler, selectors: [['requestedByUserId', 'reviewedByUserId']] },
    { createHandler: createProgressHandler, selectors: [['startedByUserId', 'cancelledByUserId']] },
    { createHandler: createWorkflowsHandler, selectors: [['createdBy', 'updatedBy'], ['userId'], ['createdBy', 'updatedBy']] },
    { createHandler: createWmsHandler, selectors: [['performedBy'], ['assignedTo'], ['assignedBy']] },
  ])('reports scoped retained references and blocks strict deletion', async ({ createHandler, selectors }) => {
    const count = jest.fn(async () => 1)
    const handler = createHandler({ count } as never)
    const request = { scope, subject, lookup: {} }
    for (const dryRun of [true, false]) {
      const result = await handler.eraseSubject!(request, { dryRun, mode: 'hard_delete' })
      expect(result.deleted).toBe(0)
      expect(result.retained).toHaveLength(selectors.length)
      expect(result.blockers).toHaveLength(selectors.length)
      expect(result.blockers?.every((entry) => entry.requiresRootRef === subject)).toBe(true)
    }
    for (const fields of selectors) {
      const where = fields.length === 1
        ? { [fields[0]]: subject.id }
        : { $or: fields.map((field) => ({ [field]: subject.id })) }
      expect(count).toHaveBeenCalledWith(expect.any(Function), { ...scope, ...where })
    }
    const fallback = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true })
    expect(fallback.retained).toHaveLength(selectors.length)
    expect(fallback.blockers).toEqual([])
  })
})
