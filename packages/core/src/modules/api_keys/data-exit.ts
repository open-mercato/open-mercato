import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Core `api_keys` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * tenant-shared opt-in, and explicit exclusion only for `api_keys:api_key`,
 * already globally denied by `DENIED_TABLES`).
 *
 * Policy exemptions (`exclude`, matching `DENIED_TABLES`):
 * - `api_keys:api_key` (`api_keys`): API key hashes (`key_hash`), key lookup
 *   prefixes (`key_prefix`), session token hashes (`session_token_hash`),
 *   deprecated session tokens (`session_token`), encrypted session secrets
 *   (`session_secret_encrypted`), and bound OpenCode session identifiers
 *   (`opencode_session_id`) are authentication credentials excluded from
 *   tenant exports.
 *
 * Subject-scoped DSR privacy handling for session key metadata remains owned
 * unchanged by `api_keys/privacy.ts` and `api_keys/lib/privacy.ts`.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'api_keys:api_key': {
      reason: 'API key hashes, key prefixes, session tokens, and encrypted session secrets are authentication credentials excluded from tenant exports.',
    },
  },
}

export default dataExit
