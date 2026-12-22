import { createApiKeyAuthCache } from '@open-mercato/shared/lib/auth/apiKeyAuthCache'

type Grants = { roles: string[]; isSuperAdmin: boolean }

let cache: ReturnType<typeof createApiKeyAuthCache> | undefined
let ttl = 0
let generation = 0

export function invalidateStaffAuth(userId?: string) {
  generation++
  if (userId) cache?.invalidateByKeyId(userId)
  else cache?.clear()
}

export async function resolveStaffGrants(
  token: string | undefined,
  userId: string,
  load: () => Promise<Grants>,
): Promise<Grants> {
  const configured = Number(process.env.OM_STAFF_AUTH_TTL_MS)
  const duration = Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, 30_000) : 0
  if (duration !== ttl) {
    ttl = duration
    cache = ttl ? createApiKeyAuthCache({ successTtlMs: ttl }) : undefined
  }
  if (!token || !cache) return load()

  const current = cache
  const revision = generation
  const hit = current.get(token)
  if (hit?.keyId === userId && Array.isArray(hit.roles) && typeof hit.isSuperAdmin === 'boolean') {
    return { roles: [...hit.roles], isSuperAdmin: hit.isSuperAdmin }
  }

  const expiresAt = Date.now() + ttl
  const grants = await load()
  if (generation === revision) {
    current.setSuccess(token, { keyId: userId, roles: [...grants.roles], isSuperAdmin: grants.isSuperAdmin }, expiresAt)
  }
  return grants
}
