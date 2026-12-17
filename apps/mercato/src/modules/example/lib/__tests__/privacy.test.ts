import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { PrivacyEraseReceiptTransaction, PrivacyEraseResult } from '@open-mercato/shared/modules/privacy'
import { createExamplePrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

it('returns the original owner receipt after the subject rows are gone', async () => {
  const scope = { tenantId: 'tenant', organizationId: 'organization' }
  const request = { scope, subject: { kind: 'customers:person' as const, id: 'subject' }, lookup: {} }
  const nativeDelete = jest.fn(async () => 1)
  const em = { nativeDelete } as unknown as EntityManager
  const handler = createExamplePrivacyHandler(em)
  jest.mocked(findWithDecryption)
    .mockResolvedValueOnce([{ id: 'priority', ...scope }])
    .mockResolvedValue([])

  let receipt: PrivacyEraseResult | undefined
  const withReceipt: PrivacyEraseReceiptTransaction = async (kind, mutate) => {
    if (kind === 'erase' && receipt) return receipt as Awaited<ReturnType<typeof mutate>>
    const result = await mutate(em)
    if ('deleted' in result) receipt = result
    return result
  }

  const opts = { dryRun: false, execution: { runId: 'run', receiptId: 'receipt', leaseToken: 'lease', withReceipt } }
  const result = await handler.eraseSubject!(request, opts)
  expect(result).toMatchObject({
    deleted: 1,
    deletedRefs: [{ entityType: 'example:example_customer_priority', recordId: 'priority', organizationId: scope.organizationId }],
  })
  await expect(handler.eraseSubject!(request, { dryRun: true })).resolves.toMatchObject({ deleted: 0 })
  await expect(handler.eraseSubject!(request, opts)).resolves.toEqual(result)
  expect(nativeDelete).toHaveBeenCalledTimes(1)
})
