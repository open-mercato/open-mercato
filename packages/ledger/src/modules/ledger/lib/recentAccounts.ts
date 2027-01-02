import { AUTH_IDENTITY_USER_STORAGE_KEY } from '@open-mercato/ui/backend/AuthSessionGuard'

export const RECENT_ACCOUNTS_LIMIT = 8

const RECENT_ACCOUNTS_KEY_PREFIX = 'om.ledger.recentAccounts'

export type RecentAccountOption = { value: string; label: string }

function browserStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function uniqueIds(ids: readonly unknown[]): string[] {
  const seen = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string') continue
    const trimmed = id.trim()
    if (trimmed.length > 0) seen.add(trimmed)
  }
  return [...seen]
}

export function recentAccountsKey(organizationId: string): string | null {
  const storage = browserStorage()
  if (!storage || !organizationId) return null
  try {
    const userId = storage.getItem(AUTH_IDENTITY_USER_STORAGE_KEY)?.trim()
    return userId ? `${RECENT_ACCOUNTS_KEY_PREFIX}.${organizationId}.${userId}` : null
  } catch {
    return null
  }
}

export function readRecentAccountIds(organizationId: string): string[] {
  const storage = browserStorage()
  const key = recentAccountsKey(organizationId)
  if (!storage || !key) return []
  try {
    const stored: unknown = JSON.parse(storage.getItem(key) ?? '[]')
    return Array.isArray(stored) ? uniqueIds(stored).slice(0, RECENT_ACCOUNTS_LIMIT) : []
  } catch {
    return []
  }
}

export function rememberRecentAccounts(organizationId: string, accountIds: readonly string[]): void {
  const storage = browserStorage()
  const key = recentAccountsKey(organizationId)
  if (!storage || !key) return
  const next = uniqueIds([...accountIds, ...readRecentAccountIds(organizationId)]).slice(0, RECENT_ACCOUNTS_LIMIT)
  try {
    storage.setItem(key, JSON.stringify(next))
  } catch {
    return
  }
}

export function withRecentAccountsFirst(
  options: readonly RecentAccountOption[],
  recentIds: readonly string[],
  recentLabels: Readonly<Record<string, string>> = {},
): RecentAccountOption[] {
  const byValue = new Map(options.map((option) => [option.value, option]))
  const recent: RecentAccountOption[] = []
  for (const id of recentIds) {
    const option = byValue.get(id) ?? (recentLabels[id] ? { value: id, label: recentLabels[id] } : null)
    if (option) recent.push(option)
  }
  const recentValues = new Set(recent.map((option) => option.value))
  return [...recent, ...options.filter((option) => !recentValues.has(option.value))]
}
