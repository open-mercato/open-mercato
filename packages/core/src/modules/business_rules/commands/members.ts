import { registerCommand } from '@open-mercato/shared/lib/commands/registry'
import { assertFound, conflict } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { BusinessRule, RuleSet, RuleSetMember } from '../data/entities'
import { createRuleSetMemberSchema, updateMemberCommandSchema, removeMemberCommandSchema } from '../data/validators'
import { writeHandlers, finishWrite, type WriteContext } from './shared'

async function loadMember(state: WriteContext, memberId: string, ruleSetId: string) {
  const { em, scope, lock, t } = state
  return assertFound(await findOneWithDecryption(em, RuleSetMember, {
    id: memberId, ruleSet: ruleSetId, ...scope,
  }, lock, scope), t('business_rules.errors.memberNotFound'))
}

function snapshot(member: RuleSetMember, ruleSetId: string) {
  return {
    id: member.id, memberId: member.id, ruleSetId,
    ruleId: member.rule?.id, sequence: member.sequence, enabled: member.enabled,
  }
}

async function add(state: WriteContext, input: Record<string, unknown>, restoreId?: string) {
  const { em, scope, lock, t } = state
  const { ruleSetId, ruleId, sequence, enabled } = createRuleSetMemberSchema.parse({ ...input, ...scope })
  const ruleSet = assertFound(await findOneWithDecryption(em, RuleSet, {
    id: ruleSetId, ...scope, deletedAt: null,
  }, lock, scope), t('business_rules.errors.setNotFound'))
  const rule = assertFound(await findOneWithDecryption(em, BusinessRule, {
    id: ruleId, ...scope, deletedAt: null,
  }, lock, scope), t('business_rules.errors.notFound'))
  const duplicate = await findOneWithDecryption(em, RuleSetMember, { ruleSet: ruleSetId, rule: ruleId, ...scope }, lock, scope)
  if (duplicate) throw conflict(t('business_rules.errors.memberAlreadyExists'))
  const member = em.create(RuleSetMember, {
    ...scope, ruleSet, rule, sequence, enabled, ...(restoreId ? { id: restoreId } : {}),
  })
  await em.persist(member).flush()
  return finishWrite(state, 'rule_set_member', 'created', member, snapshot(member, ruleSetId))
}

async function update(state: WriteContext, input: Record<string, unknown>) {
  const { memberId, ruleSetId, sequence, enabled } = updateMemberCommandSchema.parse(input)
  const member = await loadMember(state, memberId, ruleSetId)
  const before = snapshot(member, ruleSetId)
  if (sequence !== undefined) member.sequence = sequence
  if (enabled !== undefined) member.enabled = enabled
  await state.em.persist(member).flush()
  return finishWrite(state, 'rule_set_member', 'updated', member, before)
}

async function remove(state: WriteContext, input: Record<string, unknown>) {
  const { memberId, ruleSetId } = removeMemberCommandSchema.parse(input)
  const member = await loadMember(state, memberId, ruleSetId)
  const before = snapshot(member, ruleSetId)
  await state.em.remove(member).flush()
  return finishWrite(state, 'rule_set_member', 'deleted', member, before)
}

registerCommand({
  id: 'business_rules.rule_set_member.add',
  ...writeHandlers('rule_set_member', 'add', add, remove),
})
registerCommand({
  id: 'business_rules.rule_set_member.update',
  ...writeHandlers('rule_set_member', 'update', update, update),
})
registerCommand({
  id: 'business_rules.rule_set_member.remove',
  ...writeHandlers('rule_set_member', 'remove', remove, (state, saved) => add(state, saved, saved.id)),
})
