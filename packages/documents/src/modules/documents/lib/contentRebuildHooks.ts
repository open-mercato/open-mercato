import type { EntityManager } from '@mikro-orm/postgresql'

export type DocumentContentRebuildScope = { tenantId: string; organizationId: string }

export type DocumentContentRebuildInput = {
  em: EntityManager
  documentId: string
  scope: DocumentContentRebuildScope
  yjsState: Buffer | Uint8Array | null | undefined
}

/**
 * Runs inside the transaction that replaced a document's Yjs state
 * non-incrementally (REST content replace, version restore, HTML bootstrap),
 * after the document aggregate root is locked. Hooks keep derived projections
 * (for example text anchors held by another module) aligned with the new state.
 * A hook failure aborts the write.
 */
export type DocumentContentRebuildHook = (input: DocumentContentRebuildInput) => Promise<void>

const hooks = new Map<string, DocumentContentRebuildHook>()

export function registerDocumentContentRebuildHook(id: string, hook: DocumentContentRebuildHook): void {
  hooks.set(id, hook)
}

export function unregisterDocumentContentRebuildHook(id: string): void {
  hooks.delete(id)
}

export async function runDocumentContentRebuildHooks(input: DocumentContentRebuildInput): Promise<void> {
  for (const hook of hooks.values()) {
    await hook(input)
  }
}
