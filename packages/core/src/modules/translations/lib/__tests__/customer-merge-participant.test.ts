import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { mergeCustomerTranslations, mergeMissingTranslationValues } from '../customer-merge-participant'
import type { EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))

it('fills missing translated fields and locales without overwriting survivor values', () => {
  expect(mergeMissingTranslationValues({ en: { name: 'Target', empty: '' } }, { en: { name: 'Source', empty: 'new', subtitle: 'Sub' }, pl: { name: 'Źródło' } })).toEqual({ en: { name: 'Target', empty: '', subtitle: 'Sub' }, pl: { name: 'Źródło' } })
})

it('uses distinct profile ids and deduplicates own translation rows within tenant/org scope', async () => {
  const target = { entityId: 'target-profile', translations: { en: { name: 'Target' } } }
  const source = { entityId: 'source-profile', translations: { pl: { name: 'Source' } } }
  jest.mocked(findWithDecryption).mockResolvedValueOnce([]).mockResolvedValueOnce([target, source] as never)
  const em = { remove: jest.fn(), flush: jest.fn() }
  const input = { em, entityId: 'customers:customer_entity', sourceId: 'source', survivorId: 'target', tenantId: 'tenant', organizationId: 'org', relatedRecords: [{ entityId: 'customers:customer_person_profile', sourceId: 'source-profile', survivorId: 'target-profile' }] } as unknown as EntityMergeParticipantInput
  await expect(mergeCustomerTranslations(input)).resolves.toEqual({ moved: 0, deduplicated: 1 })
  expect(findWithDecryption).toHaveBeenLastCalledWith(em, expect.anything(), { tenantId: 'tenant', organizationId: 'org', entityType: 'customers:customer_person_profile', entityId: { $in: ['source-profile', 'target-profile'] } }, expect.anything(), input)
  expect(em.remove).toHaveBeenCalledWith(source)
  expect(target.translations).toEqual({ en: { name: 'Target' }, pl: { name: 'Source' } })
})
