import type { PrincipalAccessSubject } from '@open-mercato/shared/lib/access'

const API_KEY_PREFIX = 'api_key:'

/**
 * Resolves the RBAC principal identifier for an access subject.
 *
 * User-created and session-bound API keys populate both `subject.userId` (the creator/owner)
 * and `subject.apiKeyId`. Passing `subject.userId` directly to `EnterpriseRbacService` would
 * skip `api_key:` clamping; callers must always resolve the principal through this helper.
 */
export function resolveAccessSubjectPrincipalId(
  subject: Pick<PrincipalAccessSubject, 'userId' | 'apiKeyId'>,
): string {
  const apiKeyId = typeof subject.apiKeyId === 'string' ? subject.apiKeyId.trim() : ''
  if (apiKeyId.length > 0) {
    return apiKeyId.startsWith(API_KEY_PREFIX) ? apiKeyId : `${API_KEY_PREFIX}${apiKeyId}`
  }
  return subject.userId
}
