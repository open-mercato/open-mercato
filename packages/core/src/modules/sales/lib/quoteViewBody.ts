import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sales').child({ component: 'quote-view-body' })

export const QUOTE_VIEW_BODY_LIMIT_BYTES = 8 * 1024

export type BoundedJsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'too_large' }

function declaredContentLength(req: Request): number | null {
  const raw = req.headers.get('content-length')
  if (raw === null) return null
  const parsed = Number(raw.trim())
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function parseJson(text: string): unknown {
  if (!text.trim()) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export async function readBoundedJsonBody(
  req: Request,
  limitBytes: number = QUOTE_VIEW_BODY_LIMIT_BYTES,
): Promise<BoundedJsonBodyResult> {
  const declared = declaredContentLength(req)
  if (declared !== null && declared > limitBytes) return { ok: false, reason: 'too_large' }
  if (!req.body) return { ok: true, value: undefined }
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    received += value.byteLength
    if (received > limitBytes) {
      await reader.cancel().catch((error: unknown) => {
        logger.debug('sales.quote_view.body_cancel_failed', { err: error })
      })
      return { ok: false, reason: 'too_large' }
    }
    chunks.push(value)
  }
  const buffer = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    buffer.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, value: parseJson(new TextDecoder().decode(buffer)) }
}
