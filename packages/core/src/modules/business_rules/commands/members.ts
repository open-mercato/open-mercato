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
  const expected = state.expectedMember
  if (expected && (
    (expected.sequence !== undefined && member.sequence !== expected.sequence)
    || (expected.enabled !== undefined && member.enabled !== expected.enabled)
  )) throw conflict(state.t('business_rules.errors.undoConflict'))

  const reorder = sequence !== undefined && member.sequence !== sequence
  const toggle = enabled !== undefined && member.enabled !== enabled
  const capture = () => ({
    id: memberId, memberId, ruleSetId,
    ...(reorder ? { sequence: member.sequence } : {}),
    ...(toggle ? { enabled: member.enabled } : {}),
  })
  const before = capture()
  if (reorder) member.sequence = sequence
  if (toggle) member.enabled = enabled
  await state.em.persist(member).flush()
  return finishWrite(state, 'rule_set_member', 'updated', member, before, capture())
}

async function remove(state: WriteContext, input: Record<string, unknown>) {
  const { memberId, ruleSetId } = removeMemberCommandSchema.parse(input)
  const member = await loadMember(state, memberId, ruleSetId)
  const before = snapshot(member, ruleSetId)
  const expected = state.expectedMember
  if (expected && (
    before.memberId !== expected.memberId || before.ruleSetId !== expected.ruleSetId
    || before.ruleId !== expected.ruleId || before.sequence !== expected.sequence || before.enabled !== expected.enabled
  )) throw conflict(state.t('business_rules.errors.undoConflict'))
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
