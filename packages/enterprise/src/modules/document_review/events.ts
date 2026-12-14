import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  { id: 'document_review.finding.ingested', label: 'Review Findings Ingested', entity: 'finding', category: 'lifecycle' },
  { id: 'document_review.finding.applied', label: 'Review Finding Applied', entity: 'finding', category: 'lifecycle' },
  { id: 'document_review.finding.kept', label: 'Review Finding Kept', entity: 'finding', category: 'lifecycle' },
  { id: 'document_review.finding.reopened', label: 'Review Finding Reopened', entity: 'finding', category: 'lifecycle' },
  { id: 'document_review.review.cleared', label: 'Document Review Cleared', entity: 'review', category: 'lifecycle' },
  { id: 'document_review.playbook.created', label: 'Review Playbook Created', entity: 'playbook', category: 'crud' },
  { id: 'document_review.playbook.updated', label: 'Review Playbook Updated', entity: 'playbook', category: 'crud' },
  { id: 'document_review.playbook.deleted', label: 'Review Playbook Deleted', entity: 'playbook', category: 'crud' },
  { id: 'document_review.rule.created', label: 'Review Rule Created', entity: 'rule', category: 'crud' },
  { id: 'document_review.rule.updated', label: 'Review Rule Updated', entity: 'rule', category: 'crud' },
  { id: 'document_review.rule.deleted', label: 'Review Rule Deleted', entity: 'rule', category: 'crud' },
  { id: 'document_review.playbook_reference.created', label: 'Review Playbook Guidance Linked', entity: 'playbook_reference', category: 'crud' },
  { id: 'document_review.playbook_reference.deleted', label: 'Review Playbook Guidance Unlinked', entity: 'playbook_reference', category: 'crud' },
] as const

export const eventsConfig = createModuleEvents({ moduleId: 'document_review', events })

export const emitDocumentReviewEvent = eventsConfig.emit

export type DocumentReviewEventId = typeof events[number]['id']

export default eventsConfig
