export const REVIEW_ASSISTANT_AGENT_ID = 'document_review.assistant'

export const REVIEW_ASSISTANT_TOOL_NAMES = {
  listFindings: 'document_review.list_review_findings',
  getFinding: 'document_review.get_review_finding',
  getReference: 'document_review.get_review_reference',
  applyFinding: 'document_review.apply_finding',
  keepFinding: 'document_review.keep_finding',
  reopenFinding: 'document_review.reopen_finding',
} as const

export const REVIEW_ASSISTANT_MUTATION_TOOL_NAMES: readonly string[] = [
  REVIEW_ASSISTANT_TOOL_NAMES.applyFinding,
  REVIEW_ASSISTANT_TOOL_NAMES.keepFinding,
  REVIEW_ASSISTANT_TOOL_NAMES.reopenFinding,
]
