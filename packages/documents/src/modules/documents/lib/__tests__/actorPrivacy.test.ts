import type { EntityManager } from '@mikro-orm/postgresql'
import { DocumentComment } from '../../data/entities'
import { createActorPrivacyHandler } from '../actorPrivacy'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const subject = { kind: 'auth:user', id: '33333333-3333-4333-8333-333333333333' }

it('reports retained personal data and blocks strict erasure in the selected scope', async () => {
  const count = jest.fn(async () => 1)
  const find = jest.fn(async () => [{ id: scope.organizationId }])
  const handler = createActorPrivacyHandler({ count, find } as unknown as EntityManager)
  const request = { scope, subject, lookup: {} }

  for (const dryRun of [true, false]) {
    const result = await handler.eraseSubject!(request, { dryRun, mode: 'hard_delete' })
    expect(result.retained.map(({ table }) => table)).toEqual(['documents', 'document_folders', 'document_versions', 'document_comments', 'document_attachments', 'document_templates'])
    expect(result.retained.every(({ requiresRootRef }) => requiresRootRef === subject)).toBe(true)
    expect(result.blockers).toHaveLength(result.retained.length)
    expect(result.deleted).toBe(0)
  }
  expect(count).toHaveBeenCalled()
  for (const call of count.mock.calls) {
    const filters = JSON.stringify(call)
    expect(filters).toContain(scope.tenantId)
    expect(filters).toContain(scope.organizationId)
  }
})

it('retains a comment whose only link to the subject is a mention', async () => {
  const count = jest.fn(async (_entity: unknown, _where: unknown) => 0)
  count.mockImplementation(async (entity, where) => (
    entity === DocumentComment &&
    JSON.stringify(where).includes(JSON.stringify({ mentions: { $contains: [{ userId: subject.id }] } }))
      ? 1
      : 0
  ))
  const handler = createActorPrivacyHandler({ count } as unknown as EntityManager)
  const request = { scope, subject, lookup: { identifiers: [{ kind: 'user_id', value: subject.id }] } }

  await expect(handler.findSubjects(scope, request.lookup)).resolves.toEqual([subject])
  await expect(handler.eraseSubject(request, { dryRun: false, mode: 'hard_delete' })).resolves.toMatchObject({
    retained: [{ table: 'document_comments', count: 1, requiresRootRef: subject }],
    blockers: [{ table: 'document_comments', count: 1, requiresRootRef: subject }],
  })
})
