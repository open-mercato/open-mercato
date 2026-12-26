import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'

export const WEBHOOK_SECRET_ROTATION_GRACE_ENV_VAR = 'OM_WEBHOOKS_SECRET_ROTATION_GRACE_MS'
export const DEFAULT_WEBHOOK_SECRET_ROTATION_GRACE_MS = 24 * 60 * 60 * 1000 // 24 hours

export type ResolveSecretRotationGraceOptions = {
  env?: Readonly<Record<string, string | undefined>>
}

export function resolveWebhookSecretRotationGraceMs(
  options?: ResolveSecretRotationGraceOptions,
): number {
  const env = options?.env ?? process.env
  return parseNumberWithDefault(
    env[WEBHOOK_SECRET_ROTATION_GRACE_ENV_VAR],
    DEFAULT_WEBHOOK_SECRET_ROTATION_GRACE_MS,
    { integer: true, min: 0 },
  )
}

export function isWebhookPreviousSecretWithinGraceWindow(
  previousSecretSetAt: Date | null | undefined,
  nowMs: number = Date.now(),
  graceMs: number = resolveWebhookSecretRotationGraceMs(),
): boolean {
  if (!previousSecretSetAt) return false
  const setAtMs = previousSecretSetAt.getTime()
  if (!Number.isFinite(setAtMs)) return false
  const ageMs = nowMs - setAtMs
  return ageMs >= 0 && ageMs < graceMs
}
