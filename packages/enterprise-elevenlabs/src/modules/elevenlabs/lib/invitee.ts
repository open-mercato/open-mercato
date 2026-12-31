import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { constantTimeEquals } from './route-keys'

export type InviteeKind = 'user' | 'api_key' | 'link'

/**
 * Who may answer a conversation. `user` and `api_key` name the principal; `link` creates a signed,
 * single-use accept link (only the SHA-256 of its nonce is stored). Omitted, the invitee is the caller.
 */
export const inviteeInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), userId: z.uuid().optional() }),
  z.object({ kind: z.literal('api_key'), apiKeyId: z.uuid() }),
  z.object({ kind: z.literal('link') }),
])
export type InviteeInput = z.infer<typeof inviteeInputSchema>

export type ResolvedInvitee =
  | { kind: 'user'; ref: string }
  | { kind: 'api_key'; ref: string }
  | { kind: 'link'; ref: string; linkToken: string }

export type InviteeCaller =
  | { kind: 'user'; userId: string }
  | { kind: 'api_key'; apiKeyId: string; ownerUserId: string | null }
  | { kind: 'workflow'; actingUserId: string }
  | { kind: 'agent_token'; agentUserId: string; onBehalfOfUserId: string | null }

const LINK_NONCE_BYTES = 32
const LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

export function isValidLinkTokenShape(token: string | null | undefined): boolean {
  const trimmed = token?.trim() ?? ''
  return trimmed.length > 0 && LINK_TOKEN_PATTERN.test(trimmed)
}

export function generateLinkToken(): string {
  return randomBytes(LINK_NONCE_BYTES).toString('base64url')
}

export function hashLinkToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export class InviteeUnresolvedError extends Error {
  readonly code = 'invitee_required'
  constructor() {
    super('[internal] invitee_required: the conversation needs an explicit invitee')
    this.name = 'InviteeUnresolvedError'
  }
}

/**
 * Resolves the invitee bound at start. A workflow without an explicit invitee gets a link (the
 * acting user is the workflow owner, not the person to call); every other caller defaults to itself.
 */
export function resolveInvitee(input: InviteeInput | undefined, caller: InviteeCaller | null): ResolvedInvitee {
  const effective: InviteeInput | undefined = input
    ?? (caller?.kind === 'user'
      ? { kind: 'user', userId: caller.userId }
      : caller?.kind === 'api_key'
        ? { kind: 'api_key', apiKeyId: caller.apiKeyId }
        : caller?.kind === 'workflow'
          ? { kind: 'link' }
          : undefined)
  if (!effective) throw new InviteeUnresolvedError()
  if (effective.kind === 'link') {
    const linkToken = generateLinkToken()
    return { kind: 'link', ref: hashLinkToken(linkToken), linkToken }
  }
  if (effective.kind === 'api_key') return { kind: 'api_key', ref: effective.apiKeyId }
  const userId = effective.userId ?? (caller?.kind === 'user' ? caller.userId : null)
  if (!userId) throw new InviteeUnresolvedError()
  return { kind: 'user', ref: userId }
}

/** What the request presents: its auth (if any) and the link token (if any). */
export type InviteePresentation = {
  auth: { sub: string; tenantId: string | null; isApiKey?: boolean; keyId?: string } | null
  linkToken: string | null
}

export type InviteeCheck = { ok: true } | { ok: false; reason: 'unauthenticated' | 'forbidden' }

/**
 * The request may act on the conversation only as its bound invitee. A link token is compared by
 * hash in constant time; user and API-key invitees must also belong to the conversation's tenant.
 */
export function checkInvitee(
  conversation: { tenantId: string; inviteeKind: string; inviteeRef: string },
  presented: InviteePresentation,
): InviteeCheck {
  if (conversation.inviteeKind === 'link') {
    const token = presented.linkToken?.trim() ?? ''
    if (!token) return { ok: false, reason: 'unauthenticated' }
    if (!LINK_TOKEN_PATTERN.test(token)) return { ok: false, reason: 'forbidden' }
    return constantTimeEquals(hashLinkToken(token), conversation.inviteeRef) ? { ok: true } : { ok: false, reason: 'forbidden' }
  }
  const auth = presented.auth
  if (!auth) return { ok: false, reason: 'unauthenticated' }
  if (auth.tenantId !== conversation.tenantId) return { ok: false, reason: 'forbidden' }
  if (conversation.inviteeKind === 'api_key') {
    return auth.isApiKey === true && typeof auth.keyId === 'string' && constantTimeEquals(auth.keyId, conversation.inviteeRef)
      ? { ok: true }
      : { ok: false, reason: 'forbidden' }
  }
  if (conversation.inviteeKind === 'user') {
    return auth.isApiKey !== true && constantTimeEquals(auth.sub, conversation.inviteeRef)
      ? { ok: true }
      : { ok: false, reason: 'forbidden' }
  }
  return { ok: false, reason: 'forbidden' }
}
