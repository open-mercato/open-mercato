import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { registerDocumentContentRebuildHook } from '@open-mercato/documents/modules/documents/lib/contentRebuildHooks'
import { reanchorOpenFindings } from './lib/findingReanchoring'

export const DOCUMENT_REVIEW_REANCHOR_HOOK_ID = 'document_review.reanchor-open-findings'

export function registerDocumentReviewContentHooks(): void {
  registerDocumentContentRebuildHook(DOCUMENT_REVIEW_REANCHOR_HOOK_ID, async ({ em, documentId, scope, yjsState }) => {
    await reanchorOpenFindings(em, documentId, scope, yjsState)
  })
}

export function register(_container: AppContainer): void {
  registerDocumentReviewContentHooks()
}
