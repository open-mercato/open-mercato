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
  })
})
