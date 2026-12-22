/** Opaque offset cursor for stored (async / materialised) results: `o<offset>` base64url. */
export function encodeOffsetCursor(offset: number): string {
  return Buffer.from(`o${Math.max(0, Math.floor(offset))}`, 'utf8').toString('base64url')
}

export function decodeOffsetCursor(cursor: string | null | undefined): number {
  if (!cursor) return 0
  try {
    const text = Buffer.from(cursor, 'base64url').toString('utf8')
    const match = /^o(\d{1,9})$/.exec(text)
    return match ? Number(match[1]) : 0
  } catch {
    return 0
  }
}
