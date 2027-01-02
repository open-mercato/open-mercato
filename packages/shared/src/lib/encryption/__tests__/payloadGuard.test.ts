import { encryptWithAesGcm } from '../aes'
import { containsEncryptedPayloadShape, inspectRequestForEncryptedPayload } from '../payloadGuard'

const key = Buffer.alloc(32, 55).toString('base64')

describe('Encrypted payload request guard (#14953)', () => {
  const v1Envelope = encryptWithAesGcm('org-a-secret', key).raw
  const v2Envelope = encryptWithAesGcm('org-a-secret', key, {
    version: 'v2',
    aad: { tenantId: 't1', entityId: 'customers:customer_entity', field: 'description', recordId: 'r1' },
  }).raw
  const emptyV1Envelope = encryptWithAesGcm('', key).raw

  describe('containsEncryptedPayloadShape', () => {
    it.each([
      ['v1 top-level', { description: v1Envelope }],
      ['v2 top-level', { description: v2Envelope }],
      ['empty plaintext v1', { description: emptyV1Envelope }],
      ['whitespace-padded v1', { description: `  ${v1Envelope}\n` }],
      ['whitespace-padded v2', { description: `\t${v2Envelope} ` }],
      ['nested custom fields', { customFields: { secret: v1Envelope } }],
      ['array element', { items: [{ notes: [v2Envelope] }] }],
    ])('detects %s', (_label, payload) => {
      expect(containsEncryptedPayloadShape(payload)).toBe(true)
    })

    it.each([
      ['normal prose', { description: 'Acme Corp description' }],
      ['URL ending with v1', { url: 'https://api.example.com/v1' }],
      ['colon-separated text ending with v1', { note: 'foo:bar:baz:v1' }],
      ['short forged v1 shape', { note: 'aaaa:bbbb:cccc:v1' }],
      ['primitives and null', { count: 42, active: true, empty: null }],
    ])('ignores %s', (_label, payload) => {
      expect(containsEncryptedPayloadShape(payload)).toBe(false)
    })

    it('handles circular object graphs safely', () => {
      const circular: Record<string, unknown> = { name: 'safe' }
      circular.self = circular
      expect(containsEncryptedPayloadShape(circular)).toBe(false)
    })
  })

  describe('inspectRequestForEncryptedPayload', () => {
    it.each(['POST', 'PUT', 'PATCH'])('rejects %s JSON body containing a copied v1 or v2 envelope', async (method) => {
      for (const envelope of [v1Envelope, v2Envelope]) {
        const req = new Request('http://localhost/api/customers/companies', {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ displayName: 'Attacker Co', description: envelope }),
        })
        await expect(inspectRequestForEncryptedPayload(req, method)).resolves.toBe(true)
      }
    })

    it('catches JSON unicode-escape smuggling (\\u003av1)', async () => {
      const smuggled = v1Envelope.replace(':v1', '\\u003av1')
      const req = new Request('http://localhost/api/customers/companies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: `{"description":"${smuggled}"}`,
      })
      await expect(inspectRequestForEncryptedPayload(req, 'POST')).resolves.toBe(true)
    })

    it('rejects URL-encoded form submissions containing a copied envelope', async () => {
      const body = new URLSearchParams({ description: v1Envelope }).toString()
      const req = new Request('http://localhost/api/example', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      })
      await expect(inspectRequestForEncryptedPayload(req, 'POST')).resolves.toBe(true)
    })

    it('rejects text fields in multipart/form-data while ignoring file uploads', async () => {
      const form = new FormData()
      form.append('description', v1Envelope)
      const req = new Request('http://localhost/api/example', { method: 'POST', body: form })
      await expect(inspectRequestForEncryptedPayload(req, 'POST')).resolves.toBe(true)

      const fileForm = new FormData()
      fileForm.append('name', 'normal.txt')
      fileForm.append('file', new Blob([v1Envelope], { type: 'application/octet-stream' }), 'dump.txt')
      const fileReq = new Request('http://localhost/api/attachments', { method: 'POST', body: fileForm })
      await expect(inspectRequestForEncryptedPayload(fileReq, 'POST')).resolves.toBe(false)
    })

    it('preserves the request body stream for normal requests', async () => {
      const payload = { displayName: 'Normal Co', description: 'Just plain text' }
      const req = new Request('http://localhost/api/customers/companies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      await expect(inspectRequestForEncryptedPayload(req, 'POST')).resolves.toBe(false)
      await expect(req.json()).resolves.toEqual(payload)
    })

    it('skips GET and DELETE requests', async () => {
      const getReq = new Request('http://localhost/api/customers/companies', { method: 'GET' })
      await expect(inspectRequestForEncryptedPayload(getReq, 'GET')).resolves.toBe(false)
      const delReq = new Request('http://localhost/api/customers/companies', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: v1Envelope }),
      })
      await expect(inspectRequestForEncryptedPayload(delReq, 'DELETE')).resolves.toBe(false)
    })

    it('blocks node-budget padding attacks, spoofed content-types, and nested JSON string smuggling without false-positiving on URNs', async () => {
      const padding = Array.from({ length: 21_000 }, () => ({}))
      const paddedBody = JSON.stringify({ _pad: padding, customFields: { note: v1Envelope } })
      const paddedReq = new Request('http://localhost/api/customers/companies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: paddedBody,
      })
      await expect(inspectRequestForEncryptedPayload(paddedReq, 'POST')).resolves.toBe(true)
      expect(containsEncryptedPayloadShape(JSON.parse(paddedBody))).toBe(true)

      for (const ct of ['text/json', 'application/octet-stream']) {
        const spoofedReq = new Request('http://localhost/api/custom/route', {
          method: 'POST',
          headers: { 'content-type': ct },
          body: JSON.stringify({ description: v1Envelope }),
        })
        await expect(inspectRequestForEncryptedPayload(spoofedReq, 'POST')).resolves.toBe(true)
      }

      const nestedJsonReq = new Request('http://localhost/api/customers/companies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rawJson: JSON.stringify({ email: v1Envelope }) }),
      })
      await expect(inspectRequestForEncryptedPayload(nestedJsonReq, 'POST')).resolves.toBe(true)

      const urnReq = new Request('http://localhost/api/integrations/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ref: 'arn-aws-services-01:resource-group:account-identifier-12345:v1' }),
      })
      await expect(inspectRequestForEncryptedPayload(urnReq, 'POST')).resolves.toBe(false)
    })

    it('blocks spoofed binary Content-Types, >2MB multipart/escaped streams, and multi-KB chunk-spanning envelopes without ReDoS', async () => {
      // Spoofed image/png carrying JSON with a copied v1 ciphertext
      const spoofedImageReq = new Request('http://localhost/api/custom/route', {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: JSON.stringify({ email: v1Envelope }),
      })
      await expect(inspectRequestForEncryptedPayload(spoofedImageReq, 'POST')).resolves.toBe(true)

      // Real PNG binary payload is skipped quickly
      const realPngReq = new Request('http://localhost/api/attachments', {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
      })
      await expect(inspectRequestForEncryptedPayload(realPngReq, 'POST')).resolves.toBe(false)

      // >2MB multipart body with a 2.1MB file part followed by a small text field carrying a v1 ciphertext
      const boundary = '----om-test-boundary-14953'
      const bigFileBytes = 'X'.repeat(2_100_000)
      const multipartBody =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="big.bin"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n` +
        `${bigFileBytes}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="note"\r\n\r\n` +
        `${v1Envelope}\r\n` +
        `--${boundary}--\r\n`
      const bigMultipartReq = new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: multipartBody,
      })
      await expect(inspectRequestForEncryptedPayload(bigMultipartReq, 'POST')).resolves.toBe(true)

      // >2MB JSON body with unicode-escaped v1 marker
      const escapedV1 = v1Envelope.replace(':v1', '\\u003av1')
      const bigEscapedJson = `{"pad":"${'a'.repeat(2_100_000)}","email":"${escapedV1}"}`
      const bigEscapedReq = new Request('http://localhost/api/customers/companies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bigEscapedJson,
      })
      await expect(inspectRequestForEncryptedPayload(bigEscapedReq, 'POST')).resolves.toBe(true)

      // >1KB envelope split across stream chunks
      const longV1 = encryptWithAesGcm('S'.repeat(1200), key).raw
      const encoder = new TextEncoder()
      const fullPayload = `{"pad":"${'b'.repeat(2_100_000)}","secret":"${longV1}"}`
      const splitPoint = fullPayload.length - 400
      const chunkedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(fullPayload.slice(0, splitPoint)))
          controller.enqueue(encoder.encode(fullPayload.slice(splitPoint)))
          controller.close()
        },
      })
      const chunkedReq = new Request('http://localhost/api/customers/companies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: chunkedStream,
        duplex: 'half',
      } as RequestInit)
      await expect(inspectRequestForEncryptedPayload(chunkedReq, 'POST')).resolves.toBe(true)

      // Zero-backtracking linear time check on 2MB adversarial non-matching input
      const adversarial = `${'A'.repeat(2_000_000)}==:v`
      const t0 = performance.now()
      const advReq = new Request('http://localhost/api/customers/companies', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: adversarial,
      })
      await expect(inspectRequestForEncryptedPayload(advReq, 'POST')).resolves.toBe(false)
      expect(performance.now() - t0).toBeLessThan(150)
    })

    it('blocks Round 3 edge cases: \\u0031 / \\/ / %31 streaming escapes, spoofed multipart boundary/filename headers, and text/csv BM prefix', async () => {
      // >2MB JSON with \u0031 version escape and \/ slash escape
      const escapedDigitV1 = v1Envelope.replace(':v1', ':v\\u0031')
      const reqDigit = new Request('http://localhost/api/customers/companies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: `{"pad":"${'a'.repeat(2_100_000)}","email":"${escapedDigitV1}"}`,
      })
      await expect(inspectRequestForEncryptedPayload(reqDigit, 'POST')).resolves.toBe(true)

      // Envelope guaranteed to contain '/' escaped as '\/' in >2MB JSON
      let slashEnvelope = v1Envelope
      for (let i = 0; i < 64 && !slashEnvelope.includes('/'); i += 1) {
        slashEnvelope = encryptWithAesGcm(`slash-probe-${i}`, key).raw
      }
      if (slashEnvelope.includes('/')) {
        const escapedSlash = slashEnvelope.replaceAll('/', '\\/')
        const reqSlash = new Request('http://localhost/api/customers/companies', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: `{"pad":"${'a'.repeat(2_100_000)}","email":"${escapedSlash}"}`,
        })
        await expect(inspectRequestForEncryptedPayload(reqSlash, 'POST')).resolves.toBe(true)
      }

      // >2MB urlencoded with %31 escape
      const reqPct = new Request('http://localhost/api/form', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `pad=${'a'.repeat(2_100_000)}&email=${v1Envelope.replace(':v1', ':v%31')}`,
      })
      await expect(inspectRequestForEncryptedPayload(reqPct, 'POST')).resolves.toBe(true)

      // Multipart with decoy x-boundary parameter before real boundary
      const realBoundary = 'real-boundary-14953'
      const decoyBoundaryBody =
        `--${realBoundary}\r\n` +
        `Content-Disposition: form-data; name="email"\r\n\r\n` +
        `${v1Envelope}\r\n` +
        `--${realBoundary}--\r\n`
      const decoyBoundaryReq = new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; x-boundary=fake; boundary=${realBoundary}` },
        body: decoyBoundaryBody,
      })
      await expect(inspectRequestForEncryptedPayload(decoyBoundaryReq, 'POST')).resolves.toBe(true)

      const quotedDecoyBoundaryReq = new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; x-note="; boundary=fake"; boundary=${realBoundary}` },
        body: decoyBoundaryBody,
      })
      await expect(inspectRequestForEncryptedPayload(quotedDecoyBoundaryReq, 'POST')).resolves.toBe(true)

      // WHATWG MIME Sniffing §4.4 boundary edge cases (interior space, unclosed quote, trailing junk, mid-value quote, empty duplicate)
      const spacedBody =
        `-- real\r\nContent-Disposition: form-data; name="email"\r\n\r\n${v1Envelope}\r\n-- real--\r\n`
      await expect(inspectRequestForEncryptedPayload(new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=" real"' },
        body: spacedBody,
      }), 'POST')).resolves.toBe(true)

      for (const ct of [
        `multipart/form-data; boundary="${realBoundary}`,
        `multipart/form-data; boundary="${realBoundary}"junk`,
        `multipart/form-data; x-a=foo"bar; x-b="; boundary=fake"; boundary=${realBoundary}`,
        `multipart/form-data; boundary=; boundary=${realBoundary}`,
      ]) {
        await expect(inspectRequestForEncryptedPayload(new Request('http://localhost/api/upload', {
          method: 'POST',
          headers: { 'content-type': ct },
          body: decoyBoundaryBody,
        }), 'POST')).resolves.toBe(true)
      }

      // Duplicate Content-Disposition headers and backslash-quote desync fail closed
      const dupDispBody =
        `--${realBoundary}\r\n` +
        `Content-Disposition: form-data; name="email"; filename="a.txt"\r\n` +
        `Content-Disposition: form-data; name="email"\r\n\r\n` +
        `${v1Envelope}\r\n` +
        `--${realBoundary}--\r\n`
      await expect(inspectRequestForEncryptedPayload(new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${realBoundary}` },
        body: dupDispBody,
      }), 'POST')).resolves.toBe(true)

      const backslashQuoteBody =
        `--${realBoundary}\r\n` +
        `Content-Disposition: form-data; name="email\\"; x-note="; filename=x"\r\n\r\n` +
        `${v1Envelope}\r\n` +
        `--${realBoundary}--\r\n`
      await expect(inspectRequestForEncryptedPayload(new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${realBoundary}` },
        body: backslashQuoteBody,
      }), 'POST')).resolves.toBe(true)

      // WHATWG token validation, non-obs-fold headers, and SP/HTAB after '=' in Content-Disposition
      for (const ct of [
        `multipart/form-data; boundary =fake; boundary=${realBoundary}`,
        `multipart/form-data; boundary\t=fake; boundary=${realBoundary}`,
        `multipart/form-data; boundary="a\x7fb"; boundary=${realBoundary}`,
      ]) {
        await expect(inspectRequestForEncryptedPayload(new Request('http://localhost/api/upload', {
          method: 'POST',
          headers: { 'content-type': ct },
          body: decoyBoundaryBody,
        }), 'POST')).resolves.toBe(true)
      }

      for (const body of [
        `--${realBoundary}\r\nContent-Disposition: form-data; name="email"\r\n X-Foo: ; filename="a.txt"\r\n\r\n${v1Envelope}\r\n--${realBoundary}--\r\n`,
        `--${realBoundary}\r\nContent-Disposition: form-data; name="email"; filename="a.txt"\r\n Content-Disposition: form-data; name="email"\r\n\r\n${v1Envelope}\r\n--${realBoundary}--\r\n`,
        `--${realBoundary}\r\nContent-Disposition: form-data; name="email"; x= "a; filename=b"\r\n\r\n${v1Envelope}\r\n--${realBoundary}--\r\n`,
      ]) {
        await expect(inspectRequestForEncryptedPayload(new Request('http://localhost/api/upload', {
          method: 'POST',
          headers: { 'content-type': `multipart/form-data; boundary=${realBoundary}` },
          body,
        }), 'POST')).resolves.toBe(true)
      }

      // Multipart with fake filename= inside an unrelated header or quoted parameter value
      const fakeFilenameBody =
        `--${realBoundary}\r\n` +
        `Content-Disposition: form-data; name="email"; x-note="; filename=x"\r\n` +
        `X-Bypass: a; filename=x\r\n\r\n` +
        `${v1Envelope}\r\n` +
        `--${realBoundary}--\r\n`
      const fakeFilenameReq = new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${realBoundary}` },
        body: fakeFilenameBody,
      })
      await expect(inspectRequestForEncryptedPayload(fakeFilenameReq, 'POST')).resolves.toBe(true)

      // Multipart with >64KB X-Pad header fails closed
      const hugeHeaderBody =
        `--${realBoundary}\r\n` +
        `Content-Disposition: form-data; name="email"\r\n` +
        `X-Pad: ${'P'.repeat(70_000)}\r\n\r\n` +
        `${v1Envelope}\r\n` +
        `--${realBoundary}--\r\n`
      const hugeHeaderReq = new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${realBoundary}` },
        body: hugeHeaderBody,
      })
      await expect(inspectRequestForEncryptedPayload(hugeHeaderReq, 'POST')).resolves.toBe(true)

      // text/csv starting with "BM" must not be misclassified as a binary BMP
      const bmCsvReq = new Request('http://localhost/api/import', {
        method: 'POST',
        headers: { 'content-type': 'text/csv' },
        body: `BM,col2\n1,${v1Envelope}\n`,
      })
      await expect(inspectRequestForEncryptedPayload(bmCsvReq, 'POST')).resolves.toBe(true)
    })

    it('scans preamble for boundary-spoofed JSON smuggling and streams >26MB multipart uploads to EOF without skipping trailing text parts', async () => {
      const boundary = '----RealMultipartBoundary'
      // 1. Spoofed multipart Content-Type with a non-matching boundary wrapping JSON body
      const spoofedJsonReq = new Request('http://localhost/api/checkout/links', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=never-matches`,
        },
        body: JSON.stringify({ cf_note: v1Envelope }),
      })
      await expect(inspectRequestForEncryptedPayload(spoofedJsonReq, 'POST')).resolves.toBe(true)

      // 2. Spoofed Content-Type with oversize Content-Length header must NOT bypass scanning
      const spoofedOversizeHeaderReq = new Request('http://localhost/api/checkout/links', {
        method: 'POST',
        headers: {
          'content-type': 'multipart/form-data',
          'content-length': String(30 * 1024 * 1024),
        },
        body: JSON.stringify({ cf_note: v1Envelope }),
      })
      await expect(inspectRequestForEncryptedPayload(spoofedOversizeHeaderReq, 'POST')).resolves.toBe(true)

      // 3. Large >26MB multipart file upload followed by an attacker-supplied encrypted text field is still caught
      const prefix = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      )
      const suffix = Buffer.from(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="cf_note"\r\n\r\n${v1Envelope}\r\n--${boundary}--\r\n`,
      )
      const largeMultipart = Buffer.concat([prefix, Buffer.alloc(27 * 1024 * 1024, 0x61), suffix])
      const largeReq = new Request('http://localhost/api/attachments', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(largeMultipart.length),
        },
        body: largeMultipart,
      })
      await expect(inspectRequestForEncryptedPayload(largeReq, 'POST')).resolves.toBe(true)

      // 4. Mid-line closing delimiter "--x--" inside JSON spoof must NOT terminate scanning
      const midlineJsonSpoof = new Request('http://localhost/api/checkout/links', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=x' },
        body: JSON.stringify({ a: '--x--', cf_note: v1Envelope }),
      })
      await expect(inspectRequestForEncryptedPayload(midlineJsonSpoof, 'POST')).resolves.toBe(true)

      // 5. Mid-line "--x--" inside a real multipart text part must NOT skip subsequent parts
      const midlineMultipart =
        `--x\r\nContent-Disposition: form-data; name="tags"\r\n\r\nfoo--x--bar\r\n` +
        `--x\r\nContent-Disposition: form-data; name="cf_note"\r\n\r\n${v1Envelope}\r\n` +
        `--x--\r\n`
      const midlineMultipartReq = new Request('http://localhost/api/attachments', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=x' },
        body: midlineMultipart,
      })
      await expect(inspectRequestForEncryptedPayload(midlineMultipartReq, 'POST')).resolves.toBe(true)

      // 6. Epilogue trailing data after a real closing delimiter "--x--" is still scanned
      const epilogueMultipart =
        `--x\r\nContent-Disposition: form-data; name="tags"\r\n\r\nhello\r\n` +
        `--x--\r\n${v1Envelope}`
      const epilogueReq = new Request('http://localhost/api/attachments', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=x' },
        body: epilogueMultipart,
      })
      await expect(inspectRequestForEncryptedPayload(epilogueReq, 'POST')).resolves.toBe(true)

      // 7. Boundary followed by streamed spaces must not stall or buffer O(N^2)
      let chunksSent = 0
      const lwspStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksSent === 0) {
            chunksSent += 1
            controller.enqueue(new TextEncoder().encode('--x' + ' '.repeat(16_384)))
            return
          }
          if (chunksSent < 16) {
            chunksSent += 1
            controller.enqueue(new TextEncoder().encode(' '.repeat(16_384)))
            return
          }
          controller.enqueue(new TextEncoder().encode(v1Envelope))
          controller.close()
        },
      })
      const lwspReq = new Request('http://localhost/api/attachments', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=x' },
        body: lwspStream,
        duplex: 'half',
      } as RequestInit)
      const t0 = Date.now()
      await expect(inspectRequestForEncryptedPayload(lwspReq, 'POST')).resolves.toBe(true)
      expect(Date.now() - t0).toBeLessThan(1000)

      // 8. Chunked upload without Content-Length held open one byte past the multipart ceiling
      // must return control immediately so the route's streaming 413 guard can respond.
      const prevMaxMb = process.env.OM_ATTACHMENT_MAX_UPLOAD_MB
      process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = '1'
      try {
        const ceiling = 2 * 1024 * 1024 // 1 MiB + 1 MiB overhead
        const chunkedPrefix = Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="claimId"\r\n\r\n12345\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        )
        let bytesEmitted = 0
        let streamClosed = false
        const openEndedStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (bytesEmitted === 0) {
              bytesEmitted += chunkedPrefix.byteLength
              controller.enqueue(chunkedPrefix)
              return
            }
            if (bytesEmitted <= ceiling) {
              const step = Math.min(256 * 1024, ceiling + 1 - bytesEmitted)
              bytesEmitted += step
              controller.enqueue(new Uint8Array(step).fill(0x41))
              return
            }
            // Deliberately never call controller.close() (simulating finish: false waiting for 413)
          },
          cancel() {
            streamClosed = true
          },
        })
        const chunkedReq = new Request('http://localhost/api/warranty_claims/portal/attachments', {
          method: 'POST',
          headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
          body: openEndedStream,
          duplex: 'half',
        } as RequestInit)
        const t1 = Date.now()
        await expect(inspectRequestForEncryptedPayload(chunkedReq, 'POST')).resolves.toBe(false)
        expect(Date.now() - t1).toBeLessThan(1000)
        expect(bytesEmitted).toBe(ceiling + 1)
        void streamClosed
        await chunkedReq.body?.cancel().catch(() => {})
      } finally {
        if (prevMaxMb === undefined) delete process.env.OM_ATTACHMENT_MAX_UPLOAD_MB
        else process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = prevMaxMb
      }
    })
  })
})
