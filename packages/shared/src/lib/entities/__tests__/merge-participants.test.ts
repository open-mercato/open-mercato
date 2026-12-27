import type { EntityManager } from '@mikro-orm/postgresql'
import {
  canPreviewEntityMergeParticipant,
  collectEntityMergeParticipantPreviews,
  collectEntityMergePreflight,
  validateEntityMergeParticipantChoices,
  type EntityMergeParticipantChoice,
  type EntityMergeParticipantChoiceSelection,
  type EntityMergeParticipantPreflight,
  listEntityMergeParticipants,
  registerEntityMergeParticipant,
  resetEntityMergeParticipantsForTests,
} from '../merge-participants'

describe('entity merge participant registry', () => {
  beforeEach(() => resetEntityMergeParticipantsForTests())

  const participant = (id: string, entityId = 'customers:customer_deal') => ({
    id,
    entityId,
    merge: jest.fn(async () => ({ moved: 0, deduplicated: 0 })),
  })

  it('orders participants deterministically and isolates entity ids', () => {
    registerEntityMergeParticipant(participant('z'))
    registerEntityMergeParticipant(participant('a'))
    registerEntityMergeParticipant(participant('other', 'customers:customer_entity'))
    expect(listEntityMergeParticipants('customers:customer_deal').map(({ id }) => id)).toEqual(['a', 'z'])
  })

  it('replaces duplicate registrations and unregisters only the current value', () => {
    const first = participant('documents')
    const second = participant('documents')
    const unregisterFirst = registerEntityMergeParticipant(first)
    const unregisterSecond = registerEntityMergeParticipant(second)
    unregisterFirst()
    expect(listEntityMergeParticipants(first.entityId)).toEqual([second])
    unregisterSecond()
    expect(listEntityMergeParticipants(first.entityId)).toEqual([])
  })

  describe('collectEntityMergeParticipantPreviews', () => {
    const entityId = 'customers:customer_deal'
    const baseInput = {
      em: {} as EntityManager,
      entityId,
      survivorId: 'survivor',
      sourceId: 'source',
      tenantId: 'tenant',
      organizationId: 'org',
    }
    const previewing = (id: string, previewFeatures?: readonly string[]) => {
      const preview = jest.fn(async () => ({ participantId: id, label: id, sourceCount: 1, survivorCount: 2, overlapCount: 0 }))
      return { ...participant(id, entityId), previewFeatures, preview }
    }

    it('returns previews only for participants whose features the caller holds', async () => {
      const open = previewing('open')
      const granted = previewing('granted', ['granted.view'])
      const denied = previewing('denied', ['denied.view'])
      registerEntityMergeParticipant(open)
      registerEntityMergeParticipant(granted)
      registerEntityMergeParticipant(denied)
      registerEntityMergeParticipant(participant('merge-only', entityId))
      const callerHasFeatures = jest.fn(async (required: readonly string[]) => required.every((feature) => feature === 'granted.view'))

      const previews = await collectEntityMergeParticipantPreviews({ ...baseInput, callerHasFeatures })

      expect(previews.map(({ participantId }) => participantId)).toEqual(['granted', 'open'])
      expect(denied.preview).not.toHaveBeenCalled()
      expect(callerHasFeatures).toHaveBeenCalledWith(['denied.view'])
      expect(callerHasFeatures).toHaveBeenCalledWith(['granted.view'])
    })

    it('fails closed for feature-gated participants when no caller check is supplied', async () => {
      const gated = previewing('gated', ['gated.view'])
      registerEntityMergeParticipant(gated)
      registerEntityMergeParticipant(previewing('open'))

      const previews = await collectEntityMergeParticipantPreviews(baseInput)

      expect(previews.map(({ participantId }) => participantId)).toEqual(['open'])
      expect(gated.preview).not.toHaveBeenCalled()
      await expect(canPreviewEntityMergeParticipant(gated, {})).resolves.toBe(false)
    })
  })
})


describe('entity merge preflight', () => {
  beforeEach(() => resetEntityMergeParticipantsForTests())

  const input = {
    em: {} as EntityManager,
    entityId: 'example:entity',
    survivorId: 'survivor',
    sourceId: 'source',
    tenantId: 'tenant',
    organizationId: 'organization',
  }
  const finding = { participantId: 'restricted', code: 'blocked', label: 'example.merge.blocked' }
  const choice: EntityMergeParticipantChoice = {
    participantId: 'restricted', code: 'choose', label: 'example.merge.choose', key: 'restricted:conflict',
    left: [{ id: 'left-price', updatedAt: '2026-12-01T10:00:00.000Z', values: { amount: '10.00' } }],
    right: [{ id: 'right-price', updatedAt: '2026-12-01T10:00:00.000Z', values: { amount: '20.00' } }],
  }
  const findings = (): EntityMergeParticipantPreflight => ({
    blockers: [finding], confirmations: [{ ...finding, code: 'confirm' }], choices: [choice],
    notes: [{ ...finding, code: 'note', params: { amount: '10.00' } }],
  })

  it('leaves legacy participants without preflight unchanged', async () => {
    const merge = jest.fn()
    registerEntityMergeParticipant({ id: 'legacy', entityId: input.entityId, merge })
    await expect(collectEntityMergePreflight(input)).resolves.toEqual({
      blockers: [], confirmations: [], choices: [], notes: [],
    })
    expect(merge).not.toHaveBeenCalled()
  })

  it('runs restricted blockers but removes choices and notes without a feature checker', async () => {
    const preflight = jest.fn(async () => findings())
    registerEntityMergeParticipant({
      id: 'restricted', entityId: input.entityId, previewFeatures: ['example.prices.view'],
      preflight, merge: jest.fn(),
    })
    const result = await collectEntityMergePreflight(input)
    expect(preflight).toHaveBeenCalledWith(input)
    expect(result).toEqual({
      blockers: [finding, {
        participantId: 'restricted', code: 'merge_choice_forbidden', label: 'entities.merge.choice_forbidden',
      }],
      confirmations: [{ ...finding, code: 'confirm' }], choices: [], notes: [],
    })
    expect(JSON.stringify(result)).not.toContain('left-price')
    expect(JSON.stringify(result)).not.toContain('10.00')
  })

  it('returns authorized grouped choices without requiring a count-preview implementation', async () => {
    registerEntityMergeParticipant({
      id: 'restricted', entityId: input.entityId, previewFeatures: ['example.prices.view'],
      preflight: async () => findings(), merge: jest.fn(),
    })
    const callerHasFeatures = jest.fn(async () => true)
    await expect(collectEntityMergePreflight({ ...input, callerHasFeatures })).resolves.toEqual(findings())
    expect(callerHasFeatures).toHaveBeenCalledWith(['example.prices.view'])
  })

  it('honors row-level preview availability even when feature access is granted', async () => {
    registerEntityMergeParticipant({
      id: 'restricted', entityId: input.entityId, previewAvailable: async () => false,
      preflight: async () => findings(), merge: jest.fn(),
    })
    const result = await collectEntityMergePreflight({ ...input, callerHasFeatures: async () => true })
    expect(result.choices).toEqual([])
    expect(result.notes).toEqual([])
    expect(result.blockers).toContainEqual(expect.objectContaining({ code: 'merge_choice_forbidden' }))
  })

  it('preserves participant ordering, scope and decision context', async () => {
    const calls: string[] = []
    for (const id of ['second', 'first']) {
      registerEntityMergeParticipant({
        id, entityId: input.entityId, merge: jest.fn(),
        preflight: async (received) => {
          calls.push(id)
          expect(received.decisionContext?.leftId).toBe('source')
          expect(received.relatedRecords).toEqual([{ entityId: 'example:profile', survivorId: 'profile-a', sourceId: 'profile-b' }])
          return { blockers: [{ ...finding, participantId: id }], confirmations: [], choices: [], notes: [] }
        },
      })
    }
    const unrelated = jest.fn()
    registerEntityMergeParticipant({ id: 'unrelated', entityId: 'other:entity', preflight: unrelated, merge: jest.fn() })
    const result = await collectEntityMergePreflight({
      ...input,
      relatedRecords: [{ entityId: 'example:profile', survivorId: 'profile-a', sourceId: 'profile-b' }],
      decisionContext: { leftId: 'source', rightId: 'survivor', confirmations: [], choices: {} },
    })
    expect(calls).toEqual(['first', 'second'])
    expect(result.blockers.map((entry) => entry.participantId)).toEqual(calls)
    expect(unrelated).not.toHaveBeenCalled()
  })

  it('propagates preflight failure instead of treating coverage as complete', async () => {
    registerEntityMergeParticipant({
      id: 'failing', entityId: input.entityId, merge: jest.fn(),
      preflight: async () => { throw new Error('unavailable') },
    })
    await expect(collectEntityMergePreflight(input)).rejects.toThrow('unavailable')
  })
})

describe('version-bound grouped merge choices', () => {
  const row = (id: string, updatedAt = '2026-12-01T10:00:00.000Z') => ({ id, updatedAt, values: { amount: '10.00' } })
  const current = (): EntityMergeParticipantChoice => ({
    participantId: 'prices', code: 'choose', label: 'example.merge.choose', key: 'prices:group',
    left: [row('left-one'), row('left-two')], right: [row('right-one')],
  })
  const accepted = (): EntityMergeParticipantChoiceSelection => ({
    side: 'left', left: [row('left-two'), row('left-one')], right: [row('right-one')],
  })
  const validate = (choice = current(), selection = accepted()) => validateEntityMergeParticipantChoices([choice], { [choice.key]: selection })

  it.each(['left', 'right'] as const)('accepts the complete %s group independent of row ordering', (side) => {
    expect(validate(current(), { ...accepted(), side })).toEqual({ missing: [], changed: [] })
  })

  it('distinguishes a missing choice from an accepted group that changed', () => {
    expect(validateEntityMergeParticipantChoices([current()], {})).toEqual({ missing: ['prices:group'], changed: [] })
    expect(validateEntityMergeParticipantChoices([], { 'prices:group': accepted() })).toEqual({ missing: [], changed: ['prices:group'] })
  })

  it.each(['left', 'right'] as const)('rejects a changed version on the %s side, including the rejected side', (side) => {
    const changed = current()
    changed[side][0].updatedAt = '2026-12-01T11:00:00.000Z'
    expect(validate(changed).changed).toEqual(['prices:group'])
  })

  it('rejects new, removed and replaced group members', () => {
    const added = current()
    added.left.push(row('new-row'))
    const removed = current()
    removed.left.pop()
    const replaced = current()
    replaced.left[0] = row('replacement')
    for (const choice of [added, removed, replaced]) expect(validate(choice).changed).toEqual(['prices:group'])
  })

  it('rejects duplicate submitted IDs instead of accepting a forged membership count', () => {
    const duplicate = accepted()
    duplicate.left = [row('left-one'), row('left-one')]
    expect(validate(current(), duplicate).changed).toEqual(['prices:group'])
  })

  it('rejects ambiguous duplicate conflict keys and rows appearing on both sides', () => {
    const choice = current()
    expect(validateEntityMergeParticipantChoices([choice, choice], { [choice.key]: accepted() }).changed).toEqual(['prices:group'])
    choice.right = [row('left-one')]
    expect(validate(choice, { ...accepted(), right: [row('left-one')] }).changed).toEqual(['prices:group'])
  })

  it('rejects an empty current side rather than deleting an unopposed group', () => {
    const choice = current()
    choice.right = []
    expect(validate(choice, { ...accepted(), right: [] }).changed).toEqual(['prices:group'])
  })

  it('does not interpret inherited object properties as user selections', () => {
    const choice = { ...current(), key: 'constructor' }
    expect(validateEntityMergeParticipantChoices([choice], {})).toEqual({ missing: ['constructor'], changed: [] })
  })
})
