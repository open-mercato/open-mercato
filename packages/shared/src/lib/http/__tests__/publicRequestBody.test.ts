import {
  PublicRequestBodyTooLargeError,
  readPublicRequestJson,
  readPublicRequestText,
} from '../publicRequestBody'

function textRequest(body: string, headers?: HeadersInit): Request {
  return new Request('http://localhost', { method: 'POST', body, headers })
}

describe('public request body', () => {
  it('accepts UTF-8 text at the exact byte limit', async () => {
    await expect(readPublicRequestText(textRequest('é'), 2)).resolves.toBe('é')
  })

  it('enforces the actual byte limit without a declared length', async () => {
    await expect(readPublicRequestText(textRequest('é'), 1)).rejects.toBeInstanceOf(PublicRequestBodyTooLargeError)
  })

  it('enforces the declared byte limit before consuming the body', async () => {
    const request = textRequest('ok', { 'content-length': '2' })
    await expect(readPublicRequestText(request, 1)).rejects.toBeInstanceOf(PublicRequestBodyTooLargeError)
    expect(request.bodyUsed).toBe(false)
  })

  it('parses JSON with the same semantics as Request.json', async () => {
    await expect(readPublicRequestJson(textRequest('{"name":"Café"}'))).resolves.toEqual({ name: 'Café' })
    await expect(readPublicRequestJson(textRequest('{'))).rejects.toBeInstanceOf(SyntaxError)
  })
})
