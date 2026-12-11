/**
 * Regression coverage for #3807 — the chat route instructs the model to
 * echo `_sessionToken` back in every tool call's arguments (see
 * CHAT_SYSTEM_INSTRUCTIONS in api/chat/route.ts). OpenCode's own tool-call
 * state therefore always carries the live bearer token, independent of the
 * model's compliance with the non-disclosure directive. `redactSessionTokenArg`
 * is the backstop that strips it before the `tool-call` SSE event reaches
 * the browser.
 */

import { redactSessionTokenArg } from '../opencode-handlers'

describe('redactSessionTokenArg', () => {
  it('replaces a present _sessionToken with a redaction marker', () => {
    const result = redactSessionTokenArg({
      code: 'await api.request({ method: "GET", path: "/api/customers/companies" })',
      _sessionToken: 'sess_live_token_value',
    })

    expect(result).toEqual({
      code: 'await api.request({ method: "GET", path: "/api/customers/companies" })',
      _sessionToken: '[redacted]',
    })
  })

  it('leaves input unchanged when no _sessionToken is present', () => {
    const input = { code: 'await api.request({ method: "GET", path: "/api/catalog/products" })' }
    expect(redactSessionTokenArg(input)).toEqual(input)
  })

  it('passes through non-object input unchanged', () => {
    expect(redactSessionTokenArg(undefined)).toBeUndefined()
    expect(redactSessionTokenArg(null)).toBeNull()
    expect(redactSessionTokenArg('raw-string-input')).toBe('raw-string-input')
    const arr = ['a', 'b']
    expect(redactSessionTokenArg(arr)).toBe(arr)
  })
})
