import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { sendChunkedUpload } from '../__integration__/uploadStreamProbe'

const RUNNER_LIMIT_BYTES = 4096

async function withUploadServer(
  serverLimitBytes: number,
  run: (baseUrl: string, receivedBytes: () => number) => Promise<void>,
) {
  let receivedBytes = 0
  const server = createServer((request, response) => {
    request.on('data', (chunk: Buffer) => {
      receivedBytes += chunk.length
      if (receivedBytes > serverLimitBytes && !response.headersSent) {
        response.writeHead(413, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: 'Multipart request exceeds the maximum upload size.' }))
      }
    })
  })
  await new Promise<Server>((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('[internal] test server did not bind a TCP port')
    await run(`http://127.0.0.1:${address.port}`, () => receivedBytes)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

describe('portal upload stream probe', () => {
  test.each(['POST', 'PUT'] as const)('%s preserves the complete 413 response when runner and server limits match', async (method) => {
    await withUploadServer(RUNNER_LIMIT_BYTES, async (baseUrl, receivedBytes) => {
      const result = await sendChunkedUpload(method, '', randomUUID(), {
        baseUrl,
        bodyBytes: RUNNER_LIMIT_BYTES + 1,
        finish: false,
        maxBytes: RUNNER_LIMIT_BYTES,
        idleTimeoutMs: 250,
      })
      expect(result).toEqual({
        kind: 'response',
        status: 413,
        body: JSON.stringify({ ok: false, error: 'Multipart request exceeds the maximum upload size.' }),
      })
      expect(receivedBytes()).toBe(RUNNER_LIMIT_BYTES + 1)
    })
  })

  test.each(['POST', 'PUT'] as const)('%s diagnoses a higher server ceiling within the existing idle bound', async (method) => {
    await withUploadServer(RUNNER_LIMIT_BYTES * 2, async (baseUrl, receivedBytes) => {
      await expect(sendChunkedUpload(method, '', randomUUID(), {
        baseUrl,
        bodyBytes: RUNNER_LIMIT_BYTES + 1,
        finish: false,
        maxBytes: RUNNER_LIMIT_BYTES,
        idleTimeoutMs: 250,
      })).rejects.toThrow('runner/server attachment-limit mismatch')
      expect(receivedBytes()).toBe(RUNNER_LIMIT_BYTES + 1)
    })
  })
})
