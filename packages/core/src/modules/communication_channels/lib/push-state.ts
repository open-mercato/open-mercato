import { isCredentialCleanupLeaseKey } from './credential-revocation-fence'

/**
 * Channel-state keys owned by the push-delivery lifecycle (Spec C), written by the
 * push register/renew commands rather than the sync cursor. They must survive a
 * sync-cursor replacement so watch/subscription renewal keeps working.
 */
export const PUSH_STATE_KEYS = [
  'pushStatus',
  'watchExpirationMs',
  'pubsubTopic',
  'lastPushError',
  'pushReconcilePending',
] as const

export function isPushStateKey(
  key: string,
  extraPushStateKeys?: readonly string[],
): boolean {
  if (PUSH_STATE_KEYS.some((pushKey) => pushKey === key)) return true
  if (extraPushStateKeys && extraPushStateKeys.includes(key)) return true
  return false
}

/**
 * Replace the channel sync-cursor state with the adapter's freshly decoded cursor
 * while carrying forward the hub-owned push keys (plus any adapter-declared
 * `pushStateKeys`) and active credential-revocation fence keys the cursor does not manage.
 */
export function preservePushState(
  previous: unknown,
  next: Record<string, unknown>,
  extraPushStateKeys?: readonly string[],
): Record<string, unknown> {
  const prev =
    previous && typeof previous === 'object' && !Array.isArray(previous)
      ? (previous as Record<string, unknown>)
      : {}
  const merged: Record<string, unknown> = { ...next }
  const keys = extraPushStateKeys ? [...PUSH_STATE_KEYS, ...extraPushStateKeys] : PUSH_STATE_KEYS
  for (const key of keys) {
    if (!(key in merged) && key in prev) merged[key] = prev[key]
  }
  for (const key of Object.keys(prev)) {
    if (isCredentialCleanupLeaseKey(key) && !(key in merged)) {
      merged[key] = prev[key]
    }
  }
  return merged
}
