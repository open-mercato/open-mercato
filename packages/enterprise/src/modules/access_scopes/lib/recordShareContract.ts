export const RECORD_SHARES_API = '/api/access_scopes/record-shares'
export const RECORD_SHARE_GRANTEES_API = '/api/access_scopes/record-shares/grantees'
export const RECORD_SHARES_VIEW_FEATURE = 'access_scopes.record_shares.view'
export const RECORD_SHARES_SHARE_FEATURE = 'access_scopes.record_shares.share'
export const RECORD_SHARES_MANAGE_FEATURE = 'access_scopes.record_shares.manage'
export const KEEP_SHARES_HEADER = 'x-om-access-scope-keep-shares'

export const ACCESS_SCOPE_SHARE_ERROR_CODES = {
  unsupported: 'ACCESS_SCOPE_SHARE_UNSUPPORTED',
  denied: 'ACCESS_SCOPE_SHARE_DENIED',
  escalation: 'ACCESS_SCOPE_ESCALATION',
  exists: 'ACCESS_SCOPE_SHARE_EXISTS',
} as const

export type ShareErrorCode = typeof ACCESS_SCOPE_SHARE_ERROR_CODES[keyof typeof ACCESS_SCOPE_SHARE_ERROR_CODES]

export type RecordShareErrorKind = keyof typeof ACCESS_SCOPE_SHARE_ERROR_CODES

export type RecordShareError = { kind: RecordShareErrorKind; shareId: string | null }

const KINDS: Record<string, RecordShareErrorKind> = {
  [ACCESS_SCOPE_SHARE_ERROR_CODES.unsupported]: 'unsupported',
  [ACCESS_SCOPE_SHARE_ERROR_CODES.denied]: 'denied',
  [ACCESS_SCOPE_SHARE_ERROR_CODES.escalation]: 'escalation',
  [ACCESS_SCOPE_SHARE_ERROR_CODES.exists]: 'exists',
}

export function readRecordShareError(error: unknown): RecordShareError | null {
  if (!error || typeof error !== 'object') return null
  const record = error as { code?: unknown; shareId?: unknown }
  const kind = typeof record.code === 'string' ? KINDS[record.code] : undefined
  if (!kind) return null
  return { kind, shareId: typeof record.shareId === 'string' && record.shareId.length > 0 ? record.shareId : null }
}
