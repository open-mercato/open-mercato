/** Bound one review ingest batch and the open review backlog of a document. */
export const DOCUMENT_REVIEW_MAX_FINDINGS_PER_INGEST = 100
export const DOCUMENT_REVIEW_MAX_OPEN_FINDINGS_PER_DOCUMENT = 500
export const DOCUMENT_REVIEW_FINDING_LIST_MAX_PAGE_SIZE = 100
export const DOCUMENT_REVIEW_MAX_ACTIVE_RULES_PER_PLAYBOOK = 200
export const DOCUMENT_REVIEW_MAX_REFERENCES_PER_PLAYBOOK = 20

/** Bound what the review AI tools hand to a model in one call. */
export const DOCUMENT_REVIEW_TOOL_MAX_DOCUMENT_CHARS = 200_000
export const DOCUMENT_REVIEW_TOOL_MAX_GUIDANCE_CHARS = 20_000

/** JSON body cap for a findings ingest request. */
export const DOCUMENT_REVIEW_INGEST_BODY_LIMIT_BYTES = 4 * 1024 * 1024
