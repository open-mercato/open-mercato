import { registerCommand } from '@open-mercato/shared/lib/commands/registry'
import { assertFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { RuleSet } from '../data/entities'
import { createRuleSetSchema, updateRuleSetSchema, deleteRecordSchema } from '../data/validators'
import { checkConfiguration, checkVersion, writeHandlers, finishWrite, previousFields, type WriteContext } from './shared'

async function loadSet(state: WriteContext, id: string, deleted = false) {
  const { em, scope, lock, t } = state
  return assertFound(await findOneWithDecryption(em, RuleSet, {
    id, ...scope, deletedAt: deleted ? { $ne: null } : null,
  }, lock, scope), t('business_rules.errors.setNotFound'))
}

async function restore(state: WriteContext, input: Record<string, unknown>) {
  const { id } = deleteRecordSchema.parse(input)
  const set = await loadSet(state, id, true)
  checkConfiguration(state, set)
  set.deletedAt = null
  set.updatedBy = state.actor
  await state.em.persist(set).flush()
  return finishWrite(state, 'rule_set', 'created', set)
}

async function create(state: WriteContext, input: Record<string, unknown>, restoreId?: string) {
  if (restoreId) return restore(state, { id: restoreId })
  const data = createRuleSetSchema.parse({ ...input, ...state.scope, createdBy: state.actor })
  const set = state.em.create(RuleSet, data)
  await state.em.persist(set).flush()
  return finishWrite(state, 'rule_set', 'created', set)
}

async function update(state: WriteContext, input: Record<string, unknown>) {
  const data = updateRuleSetSchema.parse(input)
  const set = await loadSet(state, data.id)
  await checkVersion(state, 'rule_set', set)
  const before = previousFields(set, data)
  state.em.assign(set, data)
  set.updatedBy = state.actor
  await state.em.persist(set).flush()
  return finishWrite(state, 'rule_set', 'updated', set, before)
}

async function remove(state: WriteContext, input: Record<string, unknown>) {
  const { id } = deleteRecordSchema.parse(input)
  const set = await loadSet(state, id)
  await checkVersion(state, 'rule_set', set)
  set.deletedAt = new Date()
  await state.em.persist(set).flush()
  return finishWrite(state, 'rule_set', 'deleted', set)
}

registerCommand({
  id: 'business_rules.rule_set.create',
  ...writeHandlers('rule_set', 'create', create, remove),
})
registerCommand({
  id: 'business_rules.rule_set.update',
  ...writeHandlers('rule_set', 'update', update, update),
})
registerCommand({
  id: 'business_rules.rule_set.delete',
  ...writeHandlers('rule_set', 'delete', remove, restore),
})
