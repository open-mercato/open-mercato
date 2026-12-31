export function normalizeEmailFromBody(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || !('email' in body)) return undefined

  const email = body.email
  if (typeof email !== 'string') return undefined

  const normalized = email.trim().toLowerCase()
  return normalized || undefined
}

export async function readNormalizedEmailFromJsonRequest(req: Request): Promise<string | undefined> {
  try {
    return normalizeEmailFromBody(await req.clone().json())
  } catch {
    return undefined
  }
}
