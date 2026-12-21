import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  { id: 'business_rules.rule.created', label: 'Rule Created', entity: 'rule', category: 'crud' },
  { id: 'business_rules.rule.updated', label: 'Rule Updated', entity: 'rule', category: 'crud' },
  { id: 'business_rules.rule.deleted', label: 'Rule Deleted', entity: 'rule', category: 'crud' },
  { id: 'business_rules.rule_set.created', label: 'Rule Set Created', entity: 'rule_set', category: 'crud' },
  { id: 'business_rules.rule_set.updated', label: 'Rule Set Updated', entity: 'rule_set', category: 'crud' },
  { id: 'business_rules.rule_set.deleted', label: 'Rule Set Deleted', entity: 'rule_set', category: 'crud' },
  { id: 'business_rules.rule_set_member.created', label: 'Rule Set Member Created', entity: 'rule_set_member', category: 'crud' },
  { id: 'business_rules.rule_set_member.updated', label: 'Rule Set Member Updated', entity: 'rule_set_member', category: 'crud' },
  { id: 'business_rules.rule_set_member.deleted', label: 'Rule Set Member Deleted', entity: 'rule_set_member', category: 'crud' },
  { id: 'business_rules.rule.execution_failed', label: 'Rule Execution Failed', entity: 'rule', category: 'lifecycle' },
] as const

export const eventsConfig = createModuleEvents({ moduleId: 'business_rules', events })
export const emitBusinessRulesEvent = eventsConfig.emit
export type BusinessRulesEventId = typeof events[number]['id']
export default eventsConfig
