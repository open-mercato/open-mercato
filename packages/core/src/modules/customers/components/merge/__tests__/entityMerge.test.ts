import { buildEntityMergeHref, isCurrentEntityMergePriceSelection, selectEntityMergePriceGroup } from '../entityMerge'
import type { EntityMergeParticipantChoice } from '@open-mercato/shared/lib/entities/merge-participants'

const choice: EntityMergeParticipantChoice = { participantId: 'catalog.prices', code: 'prices', label: 'Prices', key: 'product:eur', left: [{ id: 'left-one', updatedAt: 'v1', values: { unitPriceNet: 10 } }, { id: 'left-two', updatedAt: 'v2', values: { unitPriceNet: 8 } }], right: [{ id: 'right-one', updatedAt: 'v3', values: { unitPriceNet: 20 } }] }

test('requires exactly two distinct records for merge navigation', () => {
  expect(buildEntityMergeHref('people', [])).toBeNull()
  expect(buildEntityMergeHref('companies', [{ id: 'A' }, { id: 'a' }])).toBeNull()
  expect(buildEntityMergeHref('people', [{ id: 'a' }, { id: 'b' }])).toBe('/backend/customers/people/merge?left=a&right=b')
})
test('choosing a group submits every version on both sides', () => {
  expect(selectEntityMergePriceGroup(choice, 'right')).toEqual({ side: 'right', left: [{ id: 'left-one', updatedAt: 'v1' }, { id: 'left-two', updatedAt: 'v2' }], right: [{ id: 'right-one', updatedAt: 'v3' }] })
  expect(isCurrentEntityMergePriceSelection(choice)).toBe(false)
  expect(isCurrentEntityMergePriceSelection(choice, selectEntityMergePriceGroup(choice, 'left'))).toBe(true)
})
test.each(['changed', 'added', 'removed', 'duplicate'])('invalidates acceptance when a group is %s', (change) => {
  const selected = selectEntityMergePriceGroup(choice, 'right')
  if (change === 'changed') selected.left[0].updatedAt = 'new'
  if (change === 'added') selected.right.push({ id: 'new', updatedAt: 'v1' })
  if (change === 'removed') selected.left.pop()
  if (change === 'duplicate') selected.left[1] = selected.left[0]
  expect(isCurrentEntityMergePriceSelection(choice, selected)).toBe(false)
})
