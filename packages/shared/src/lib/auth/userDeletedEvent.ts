import { z } from 'zod'

export type AuthUserDeletedEventPayload = {
  id: string
  tenantId: string
  organizationId: string | null
}

const rawAuthUserDeletedSchema = z.object({
  id: z.string().trim().min(1).optional(),
  userId: z.string().trim().min(1).optional(),
  tenantId: z.string().trim().min(1).optional(),
  organizationId: z.string().trim().min(1).nullable().optional(),
})

/**
 * Parses an `auth.user.deleted` event payload safely.
 *
 * Prefers `id` (the canonical field emitted by `auth.users.delete`) and falls
 * back to legacy `userId` only when `id` is absent. Returns `null` when either
 * the user id or `tenantId` is missing so subscribers fail closed without
 * issuing unscoped deletes.
 */
export function readAuthUserDeletedPayload(payload: unknown): AuthUserDeletedEventPayload | null {
  const parsed = rawAuthUserDeletedSchema.safeParse(payload)
  if (!parsed.success) return null
  const id = parsed.data.id ?? parsed.data.userId
  const tenantId = parsed.data.tenantId
  if (!id || !tenantId) return null
  return {
    id,
    tenantId,
    organizationId: parsed.data.organizationId ?? null,
  }
}
