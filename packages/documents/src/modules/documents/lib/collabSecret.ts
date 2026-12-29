export const COLLAB_TOKEN_V2_MIN_SECRET_BYTES = 32

export function readV2Secret(env: Record<string, string | undefined> = process.env): string | null {
  const secret = env.DOCUMENTS_COLLAB_JWT_SECRET_V2?.trim()
  if (!secret || new TextEncoder().encode(secret).byteLength < COLLAB_TOKEN_V2_MIN_SECRET_BYTES) {
    return null
  }
  return env.DOCUMENTS_COLLAB_JWT_SECRET?.trim() === secret ? null : secret
}
