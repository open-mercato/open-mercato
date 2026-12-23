import { isSafeConversationId, parseSafeConversationId } from '../conversation-id'

describe('conversation-id validation', () => {
  it.each([
    ['', null],
    ['   ', null],
    ['\t\n', null],
    [null, null],
    [undefined, null],
    ['.', null],
    ['..', null],
    [' . ', null],
    [' .. ', null],
    ['%2e', null],
    ['%2E', null],
    ['%2e%2e', null],
    ['%2E%2E', null],
    ['.%2e', null],
    ['%2e.', null],
    ['%252e', null],
    ['%252e%252e', null],
    ['%252E%252E', null],
    ['%25252e%25252e', null],
    ['%20', null],
    ['%20..%20', null],
    ['%00', null],
    ['conv\u0000id', null],
    ['/', null],
    ['\\', null],
    ['../../auth/users', null],
    ['foo/bar', null],
    ['foo\\bar', null],
    ['..%2f..%2fauth%2fusers', null],
    ['%2e%2e%2Fauth', null],
    ['foo%5cbar', null],
    ['foo%5Cbar', null],
    ['%252f', null],
    ['%255c', null],
    ['a'.repeat(129), null],
  ])('rejects invalid conversation id %p', (input, expected) => {
    expect(parseSafeConversationId(input)).toBe(expected)
    expect(isSafeConversationId(input)).toBe(false)
  })

  it.each([
    ['conv-1', 'conv-1'],
    ['  conv-1  ', 'conv-1'],
    ['conv.1', 'conv.1'],
    ['conv_1a2b_deadbeef', 'conv_1a2b_deadbeef'],
    ['550e8400-e29b-41d4-a716-446655440000', '550e8400-e29b-41d4-a716-446655440000'],
    ['a'.repeat(128), 'a'.repeat(128)],
  ])('accepts valid conversation id %p', (input, expected) => {
    expect(parseSafeConversationId(input)).toBe(expected)
    expect(isSafeConversationId(input)).toBe(true)
  })
})
