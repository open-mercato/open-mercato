import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveServerCollaborationRuntime } from './modules/documents/lib/collabEndpoint'

let warnedAboutExcludedEndpoint = false

export function resolveDocumentsCollaborationCspOrigins(): string[] {
  const { endpoint, error } = resolveServerCollaborationRuntime()
  if (error === 'endpoint' && !warnedAboutExcludedEndpoint) {
    warnedAboutExcludedEndpoint = true
    createLogger('documents:csp').warn(
      '[internal] Collaboration endpoint excluded from CSP; use a credential-free DNS or IPv6 URL',
      { configuration: process.env.DOCUMENTS_COLLAB_URL ? 'DOCUMENTS_COLLAB_URL' : 'NEXT_PUBLIC_DOCUMENTS_COLLAB_URL' },
    )
  }
  return endpoint ? [new URL(endpoint).origin] : []
}
