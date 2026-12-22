import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  { id: 'ledger_posting_rules.cost_center.created', label: 'Cost Centre Created', entity: 'cost_center', category: 'crud' },
  { id: 'ledger_posting_rules.cost_center.updated', label: 'Cost Centre Updated', entity: 'cost_center', category: 'crud' },
  { id: 'ledger_posting_rules.cost_center.deleted', label: 'Cost Centre Deleted', entity: 'cost_center', category: 'crud' },
  { id: 'ledger_posting_rules.default_account_posting_rule.created', label: 'Default Account Posting Rule Created', entity: 'default_account_posting_rule', category: 'crud' },
  { id: 'ledger_posting_rules.default_account_posting_rule.updated', label: 'Default Account Posting Rule Updated', entity: 'default_account_posting_rule', category: 'crud' },
  { id: 'ledger_posting_rules.default_account_posting_rule.deleted', label: 'Default Account Posting Rule Deleted', entity: 'default_account_posting_rule', category: 'crud' },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'ledger_posting_rules',
  events,
})

export const emitPostingRulesEvent = eventsConfig.emit

export type PostingRulesEventId = typeof events[number]['id']

export default eventsConfig
