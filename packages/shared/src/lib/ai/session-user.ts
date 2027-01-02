import type { AuthContext } from '../auth/server'
import type { McpToolContext } from './tool-types'

// Only an in-process read with a verified session binding can carry this
// marker. An ordinary key's userId can also be its creator or acting user.
const verifiedReadUser = Symbol.for('open-mercato.ai.verifiedReadUser')
type ReadAuth = NonNullable<AuthContext> & { [verifiedReadUser]?: string }
type ToolIdentity = Pick<McpToolContext, 'userId' | 'principalApiKeyId' | 'apiKeyId' | 'apiKeyUserId'>

/** Personal data belongs to the interactive user, never to the API key owner. */
export function resolveAiToolUserId(ctx: ToolIdentity): string | null {
  if (!ctx.userId) return null
  if (!ctx.principalApiKeyId && !ctx.apiKeyId && !ctx.userId.startsWith('api_key:')) return ctx.userId
  if (!ctx.principalApiKeyId || !ctx.apiKeyUserId || ctx.apiKeyUserId.startsWith('api_key:')) return null
  if (ctx.apiKeyId && ctx.apiKeyId !== ctx.principalApiKeyId) return null
  if (ctx.userId.startsWith('api_key:') && ctx.userId !== `api_key:${ctx.principalApiKeyId}`) return null
  return ctx.apiKeyUserId
}

/** For the synthetic request runner only. Preserve the key as the ACL subject. */
export function bindVerifiedReadUser(auth: ReadAuth, ctx: ToolIdentity): void {
  if (!auth.isApiKey || !auth.keyId || auth.keyId !== ctx.principalApiKeyId) return
  const userId = resolveAiToolUserId(ctx)
  if (userId && auth.userId === userId && auth.sub === `api_key:${auth.keyId}`) {
    Object.defineProperty(auth, verifiedReadUser, { value: userId })
  }
}

/** Resolve the viewer of a personal read without changing route authorization. */
export function resolveSessionReadUserId(auth: ReadAuth): string | null {
  if (!auth.isApiKey && !auth.sub.startsWith('api_key:')) return auth.sub
  if (!auth.keyId || auth.sub !== `api_key:${auth.keyId}`) return null
  return auth.userId && auth[verifiedReadUser] === auth.userId ? auth.userId : null
}
