import { registerCommand } from '@open-mercato/shared/lib/commands/registry'
import { assertFound, conflict } from '@open-mercato/shared/lib/crud/errors'
import { getUniqueViolationConstraint, isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { BusinessRule } from '../data/entities'
import { createBusinessRuleSchema, updateBusinessRuleSchema, deleteRecordSchema } from '../data/validators'
import { checkConfiguration, checkVersion, writeHandlers, finishWrite, previousFields, type WriteContext } from './shared'
import { validateRule } from './rule-validation'

const BUSINESS_RULE_UNIQUE_CONSTRAINT = 'business_rules_rule_id_tenant_id_unique'

async function loadRule(state: WriteContext, id: string, deleted = false) {
  const { em, scope, lock, t } = state
  return assertFound(await findOneWithDecryption(em, BusinessRule, {
    id, ...scope, deletedAt: deleted ? { $ne: null } : null,
  }, lock, scope), t('business_rules.errors.notFound'))
}

async function persistActiveRule(state: WriteContext, rule: BusinessRule) {
  try {
    await state.em.persist(rule).flush()
  } catch (error) {
    if ((state.saved || state.expectedConfiguration) && isUniqueViolation(error)) {
      const constraint = getUniqueViolationConstraint(error)
      if (!constraint || constraint === BUSINESS_RULE_UNIQUE_CONSTRAINT) {
        throw conflict(state.t('business_rules.errors.undoConflict'))
      }
    }
    throw error
  }
}

async function restore(state: WriteContext, input: Record<string, unknown>) {
  const { id } = deleteRecordSchema.parse(input)
  const rule = await loadRule(state, id, true)
  checkConfiguration(state, rule)
  await validateRule(state, {}, rule)
  rule.deletedAt = null
  rule.updatedBy = state.actor
  await persistActiveRule(state, rule)
  return finishWrite(state, 'rule', 'created', rule)
}

async function create(state: WriteContext, input: Record<string, unknown>, restoreId?: string) {
  if (restoreId) return restore(state, { id: restoreId })
  const data = createBusinessRuleSchema.parse({ ...input, ...state.scope, createdBy: state.actor })
  await validateRule(state, data)
  const rule = state.em.create(BusinessRule, { ...data, conditionExpression: data.conditionExpression ?? null })
  await persistActiveRule(state, rule)
  return finishWrite(state, 'rule', 'created', rule)
}

async function update(state: WriteContext, input: Record<string, unknown>) {
  const data = updateBusinessRuleSchema.parse(input)
  const rule = await loadRule(state, data.id)
  await validateRule(state, data, rule)
  await checkVersion(state, 'rule', rule)
  const before = previousFields(rule, data)
  state.em.assign(rule, data)
  rule.updatedBy = state.actor
  await persistActiveRule(state, rule)
  return finishWrite(state, 'rule', 'updated', rule, before)
}

async function remove(state: WriteContext, input: Record<string, unknown>) {
  const { id } = deleteRecordSchema.parse(input)
  const rule = await loadRule(state, id)
  await checkVersion(state, 'rule', rule)
  rule.deletedAt = new Date()
  await state.em.persist(rule).flush()
  return finishWrite(state, 'rule', 'deleted', rule)
}

registerCommand({
  id: 'business_rules.rule.create',
  ...writeHandlers('rule', 'create', create, remove),
})
registerCommand({
  id: 'business_rules.rule.update',
  ...writeHandlers('rule', 'update', update, update),
})
registerCommand({
  id: 'business_rules.rule.delete',
  ...writeHandlers('rule', 'delete', remove, restore),
})
