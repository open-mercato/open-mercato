import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

const UPLOAD_PATH = '/api/warranty_claims/portal/attachments'
const BOUNDARY = '----om-tc-wc-037'

// The server stops reading and answers 413 as soon as the body passes the
// multipart limit. A client that keeps writing after that point races the
// server closing the connection, so its socket may be reset before the 413 is
// read. Sending exactly one byte past the limit and then waiting leaves nothing
// unread on the server, so the 413 always arrives and is the evidence of the
// size check. The full-stream case is covered separately: a reset there counts
// only once the body has passed the limit, and a reset that cuts the 413 body
// short still has to carry the 413 status line. Every upload uses its own
// connection and stops writing once a response arrives, and it settles only
// after that connection is closed, so an unread body never keeps streaming
// beside the next upload.
export type UploadResult =
  | { kind: 'response'; status: number; body: string }
  | { kind: 'cut'; status: number }
  | { kind: 'closed'; bytesSent: number }

type UploadOptions = {
  baseUrl: string
  bodyBytes: number
  finish: boolean
  maxBytes: number
  idleTimeoutMs?: number
}

function buildMultipartPrefix(method: 'POST' | 'PUT', claimId: string): Buffer {
  const fields = [`--${BOUNDARY}\r\nContent-Disposition: form-data; name="claimId"\r\n\r\n${claimId}\r\n`]
  if (method === 'PUT') {
    fields.push(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="attachmentId"\r\n\r\n${randomUUID()}\r\n`)
  }
  fields.push(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="tc-wc-037.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`)
  return Buffer.from(fields.join(''), 'utf8')
}

export function sendChunkedUpload(
  method: 'POST' | 'PUT',
  cookieHeader: string,
  claimId: string,
  { baseUrl, bodyBytes, finish, maxBytes, idleTimeoutMs = 10_000 }: UploadOptions,
): Promise<UploadResult> {
  const url = new URL(UPLOAD_PATH, baseUrl)
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest
  const prefix = buildMultipartPrefix(method, claimId)
  return new Promise((resolve, reject) => {
    let responded = false
    let responseStatus = 0
    let response: { status: number; body: string } | null = null
    let sent = prefix.length
    const req = send(url, {
      method,
      agent: false,
      headers: {
        cookie: cookieHeader,
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
        'transfer-encoding': 'chunked',
      },
    }, (res) => {
      responded = true
      responseStatus = res.statusCode ?? 0
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ECONNRESET') reject(error)
      })
      res.on('end', () => {
        response = { status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }
        req.destroy()
      })
    })
    req.setTimeout(idleTimeoutMs, () => {
      const configurationHint = !finish && !responded && sent > maxBytes
        ? ` Possible runner/server attachment-limit mismatch: runner multipart ceiling is ${maxBytes} bytes; align OM_ATTACHMENT_MAX_UPLOAD_MB or OPENMERCATO_ATTACHMENT_MAX_UPLOAD_MB between the Playwright runner and app server.`
        : ''
      req.destroy(new Error(`[internal] no response within ${idleTimeoutMs} ms after ${sent} body bytes.${configurationHint}`))
    })
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE' || error.code === 'ECONNRESET') return
      reject(error)
    })
    req.on('close', () => {
      if (response) resolve({ kind: 'response', ...response })
      else if (responded) resolve({ kind: 'cut', status: responseStatus })
      else resolve({ kind: 'closed', bytesSent: sent })
    })
    req.write(prefix)
    const chunkBytes = 256 * 1024
    const writeMore = () => {
      while (sent < bodyBytes) {
        if (req.destroyed || responded) return
        const chunk = Buffer.alloc(Math.min(chunkBytes, bodyBytes - sent), 0x41)
        sent += chunk.length
        if (!req.write(chunk)) {
          req.once('drain', writeMore)
          return
        }
      }
      if (finish && !responded) req.end(`\r\n--${BOUNDARY}--\r\n`)
    }
    writeMore()
  })
}
