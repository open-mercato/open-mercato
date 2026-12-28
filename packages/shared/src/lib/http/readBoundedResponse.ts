import { reportTelemetryError } from '../telemetry/runtime'

function cancelResponseBody(body: { cancel(reason?: unknown): Promise<void> }, reason?: unknown): void {
  void body.cancel(reason).catch((error: unknown) => {
    reportTelemetryError(error, { module: 'http', code: 'http.response_body_cancel_failed' })
  })
}

export class ResponseBodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`[internal] Response body exceeds the ${maxBytes}-byte limit`)
    this.name = 'ResponseBodyTooLargeError'
  }
}

export async function readBoundedResponse(
  response: Response,
  { maxBytes, signal, truncate = false }: { maxBytes: number; signal?: AbortSignal; truncate?: boolean },
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('[internal] Response byte limit must be a non-negative safe integer')
  }

  signal?.throwIfAborted()
  if (!response.body) return new Uint8Array(0)
  if (truncate && maxBytes === 0) {
    cancelResponseBody(response.body)
    return new Uint8Array(0)
  }

  const declaredLength = response.headers.get('content-length')
  const contentEncoding = response.headers.get('content-encoding')?.toLowerCase()
  const hasIdentityEncoding = !contentEncoding || contentEncoding === 'identity'
  if (!truncate && hasIdentityEncoding && declaredLength && /^\d+$/.test(declaredLength) && Number(declaredLength) > maxBytes) {
    cancelResponseBody(response.body)
    throw new ResponseBodyTooLargeError(maxBytes)
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const abort = () => {
    cancelResponseBody(reader, signal?.reason)
  }
  signal?.addEventListener('abort', abort, { once: true })

  try {
    while (true) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      if (value.byteLength === 0) continue

      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        cancelResponseBody(reader)
        if (!truncate) throw new ResponseBodyTooLargeError(maxBytes)
        if (remaining > 0) chunks.push(value.slice(0, remaining))
        total = maxBytes
        break
      }

      chunks.push(value)
      total += value.byteLength
      if (truncate && total === maxBytes) {
        cancelResponseBody(reader)
        break
      }
    }
  } finally {
    signal?.removeEventListener('abort', abort)
    reader.releaseLock()
  }

  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}
