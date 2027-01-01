import {
  containsEmbeddedEncryptedPayloadShape,
  containsEncryptedPayloadShape,
} from '@open-mercato/shared/lib/encryption/inputGuard'
import { NextRequest } from 'next/server'

const MAX_TEXT_BYTES = 16 * 1024 * 1024
const MAX_PART_HEADER_BYTES = 64 * 1024

export type CiphertextInputFailure = 'ciphertext' | 'too_large' | 'invalid'
export type CiphertextInputGuard = {
  failure: () => CiphertextInputFailure | null
  request: () => NextRequest
}

function containsCiphertextValue(input: unknown): boolean {
  const pending: unknown[] = [input]
  const seen = new WeakSet<object>()
  while (pending.length > 0) {
    const value = pending.pop()
    if (typeof value === 'string') {
      if (containsEncryptedPayloadShape(value) || containsEmbeddedEncryptedPayloadShape(value)) return true
      try {
        const parsed: unknown = JSON.parse(value)
        if (parsed !== value) pending.push(parsed)
      } catch {
        continue
      }
    } else if (value && typeof value === 'object') {
      if (seen.has(value)) continue
      seen.add(value)
      for (const entry of Object.values(value)) pending.push(entry)
    }
  }
  return false
}

function isFilePart(headers: string): boolean {
  const dispositions = headers.replace(/\r\n[\t ]+/g, ' ').split('\r\n').filter((line) => /^content-disposition\s*:/i.test(line))
  if (dispositions.length !== 1) return false
  const parameterPattern = /;\s*([^\s=;]+)\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^;\s]*)/g
  let parameter: RegExpExecArray | null
  while ((parameter = parameterPattern.exec(dispositions[0])) !== null) {
    if (/^filename\*?$/i.test(parameter[1])) return true
  }
  return false
}

function guardDecodedMethods(
  target: Request,
  source: Request,
  reject: (failure: CiphertextInputFailure) => never,
  inspectText: boolean,
): void {
  const readJson = source.json.bind(source)
  const readFormData = source.formData.bind(source)
  const readText = source.text.bind(source)
  const clone = source.clone.bind(source)
  Object.defineProperties(target, {
    json: { configurable: true, value: async () => {
      const value: unknown = await readJson()
      if (containsCiphertextValue(value)) reject('ciphertext')
      return value
    } },
    formData: { configurable: true, value: async () => {
      const data = await readFormData()
      for (const value of data.values()) {
        if (typeof value === 'string' && containsCiphertextValue(value)) reject('ciphertext')
      }
      return data
    } },
    text: { configurable: true, value: async () => {
      const value = await readText()
      if (inspectText && containsCiphertextValue(value)) reject('ciphertext')
      return value
    } },
    clone: { configurable: true, value: () => {
      const cloned = clone()
      guardDecodedMethods(cloned, cloned, reject, inspectText)
      return cloned
    } },
  })
}

type NextStreamingRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]> & { duplex: 'half' }

function guardedStreamingRequest(request: NextRequest, body: ReadableStream<Uint8Array>, reject: (failure: CiphertextInputFailure) => never): NextRequest {
  const requestInit: NextStreamingRequestInit = {
    method: request.method,
    headers: new Headers(request.headers),
    body,
    duplex: 'half',
  }
  const guarded = new NextRequest(request.url, requestInit)
  guardDecodedMethods(guarded, guarded, reject, false)
  return guarded
}

function guardOpaqueBody(request: NextRequest, reject: (failure: CiphertextInputFailure) => never): NextRequest {
  if (!request.body) return request
  let candidate: boolean | undefined
  let totalBytes = 0
  let chunks: Uint8Array[] = []
  const decoder = new TextDecoder()
  const body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (candidate !== false) {
        const firstToken = /[^\t\n\r \uFEFF]/.exec(decoder.decode(chunk, { stream: true }))
        if (candidate === undefined && firstToken) candidate = /^[\[{"]$/.test(firstToken[0])
        if (candidate === false) chunks = []
        else {
          totalBytes += chunk.byteLength
          if (totalBytes > MAX_TEXT_BYTES) reject('too_large')
          chunks.push(chunk.slice())
        }
      }
      controller.enqueue(chunk)
    },
    flush() {
      if (candidate === false) return
      let value: unknown
      try {
        value = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)))
      } catch {
        return
      }
      if (containsCiphertextValue(value)) reject('ciphertext')
    },
  }))
  return guardedStreamingRequest(request, body, reject)
}

function guardMultipartBody(
  request: NextRequest,
  boundary: string,
  reject: (failure: CiphertextInputFailure) => never,
): NextRequest {
  const initialBoundary = Buffer.from(`--${boundary}\r\n`)
  const initialClosingBoundary = Buffer.from(`--${boundary}--`)
  const partBoundary = Buffer.from(`\r\n--${boundary}`)
  const headerEnd = Buffer.from('\r\n\r\n')
  let state: 'initial' | 'headers' | 'body' | 'done' = 'initial'
  let buffered: Buffer = Buffer.alloc(0)
  let filePart = false
  let totalTextBytes = 0
  let fieldChunks: Buffer[] = []
  let initialOffset = 0

  const findInitialMarker = (marker: Buffer) => {
    let cursor = 0
    for (;;) {
      const index = buffered.indexOf(marker, cursor)
      if (index < 0) return -1
      if (initialOffset + index === 0 || (index >= 2 && buffered[index - 2] === 13 && buffered[index - 1] === 10)) return index
      cursor = index + 1
    }
  }

  const appendField = (bytes: Buffer) => {
    if (filePart || bytes.length === 0) return
    totalTextBytes += bytes.length
    if (totalTextBytes > MAX_TEXT_BYTES) reject('too_large')
    fieldChunks.push(Buffer.from(bytes))
  }

  const finishField = () => {
    if (!filePart && containsCiphertextValue(Buffer.concat(fieldChunks).toString('utf8'))) reject('ciphertext')
    fieldChunks = []
  }

  const inspect = (chunk: Uint8Array) => {
    buffered = Buffer.concat([buffered, Buffer.from(chunk)])
    for (;;) {
      if (state === 'done') {
        buffered = Buffer.alloc(0)
        return
      }
      if (state === 'initial') {
        const index = findInitialMarker(initialBoundary)
        const closingIndex = findInitialMarker(initialClosingBoundary)
        if (closingIndex >= 0 && (index < 0 || closingIndex < index)) {
          state = 'done'
          buffered = Buffer.alloc(0)
          return
        }
        if (index < 0) {
          const discarded = Math.max(0, buffered.length - initialBoundary.length - 2)
          initialOffset += discarded
          buffered = buffered.subarray(discarded)
          return
        }
        buffered = buffered.subarray(index + initialBoundary.length)
        state = 'headers'
      }
      if (state === 'headers') {
        const index = buffered.indexOf(headerEnd)
        if (index < 0) {
          if (buffered.length > MAX_PART_HEADER_BYTES) reject('too_large')
          return
        }
        if (index > MAX_PART_HEADER_BYTES) reject('too_large')
        filePart = isFilePart(buffered.subarray(0, index).toString('latin1'))
        buffered = buffered.subarray(index + headerEnd.length)
        state = 'body'
      }
      if (state === 'body') {
        const index = buffered.indexOf(partBoundary)
        if (index < 0) {
          const consumed = Math.max(0, buffered.length - partBoundary.length - 2)
          appendField(buffered.subarray(0, consumed))
          buffered = buffered.subarray(consumed)
          return
        }
        if (buffered.length < index + partBoundary.length + 2) {
          appendField(buffered.subarray(0, index))
          buffered = buffered.subarray(index)
          return
        }
        const suffix = buffered.subarray(index + partBoundary.length, index + partBoundary.length + 2).toString('latin1')
        if (suffix !== '\r\n' && suffix !== '--') {
          const consumed = index + partBoundary.length
          appendField(buffered.subarray(0, consumed))
          buffered = buffered.subarray(consumed)
          continue
        }
        appendField(buffered.subarray(0, index))
        finishField()
        buffered = buffered.subarray(index + partBoundary.length + 2)
        state = suffix === '--' ? 'done' : 'headers'
      }
    }
  }

  const originalBody = request.body
  if (!originalBody) return request
  const guardedBody = originalBody.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      inspect(chunk)
      controller.enqueue(chunk)
    },
    flush() {
      if (state === 'body') {
        appendField(buffered)
        finishField()
      }
      if (state !== 'done') reject('invalid')
    },
  }))
  return guardedStreamingRequest(request, guardedBody, reject)
}

export async function prepareCiphertextInputGuard(request: NextRequest): Promise<CiphertextInputGuard> {
  let failure: CiphertextInputFailure | null = null
  let guardedRequest = request
  const guard = { failure: () => failure, request: () => guardedRequest }
  const reject = (reason: CiphertextInputFailure): never => {
    failure = reason
    throw new Error('[internal] Request body rejected by ciphertext input guard')
  }
  for (const value of new URL(request.url).searchParams.values()) {
    if (containsCiphertextValue(value)) {
      failure = 'ciphertext'
      return guard
    }
  }

  const contentType = request.headers.get('content-type') ?? ''
  if (/multipart\/form-data/i.test(contentType)) {
    const boundary = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
    const value = boundary?.[1] ?? boundary?.[2]
    if (value) guardedRequest = guardMultipartBody(request, value, reject)
    else failure = 'invalid'
    return guard
  }
  if (contentType && !/json|^text\/|application\/x-www-form-urlencoded/i.test(contentType)) {
    guardedRequest = guardOpaqueBody(request, reject)
    return guard
  }

  const contentLength = Number(request.headers.get('content-length'))
  if (contentLength > MAX_TEXT_BYTES) {
    failure = 'too_large'
    return guard
  }
  const cloned = request.clone()
  const reader = cloned.body?.getReader()
  if (!reader) return guard
  const decoder = new TextDecoder()
  const chunks: string[] = []
  let totalBytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > MAX_TEXT_BYTES) {
        failure = 'too_large'
        return guard
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    const text = chunks.join('')
    if (containsCiphertextValue(text)) failure = 'ciphertext'
    if (/application\/x-www-form-urlencoded/i.test(contentType)) {
      for (const value of new URLSearchParams(text).values()) {
        if (containsCiphertextValue(value)) failure = 'ciphertext'
      }
    }
  } catch {
    failure ??= 'invalid'
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  return guard
}
