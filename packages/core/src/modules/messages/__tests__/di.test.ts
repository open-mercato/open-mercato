/** @jest-environment node */
import { createContainer } from 'awilix'
import { register } from '../di'
import { createMessageAuditRedactionProvider } from '../lib/auditRedaction'

jest.mock('../lib/auditRedaction', () => ({
  createMessageAuditRedactionProvider: jest.fn(() => ({
    loadContext: jest.fn(),
    redactEntry: jest.fn(),
  })),
}))

test('resolves one audit provider per request container without sharing caller scope', () => {
  const firstRequest = createContainer()
  const secondRequest = createContainer()
  register(firstRequest)
  register(secondRequest)

  const firstProvider = firstRequest.resolve('actionLogRedactionProvider.messages')
  const secondProvider = secondRequest.resolve('actionLogRedactionProvider.messages')

  expect(firstRequest.resolve('actionLogRedactionProvider.messages')).toBe(firstProvider)
  expect(secondProvider).not.toBe(firstProvider)
  expect(createMessageAuditRedactionProvider).toHaveBeenNthCalledWith(1, firstRequest)
  expect(createMessageAuditRedactionProvider).toHaveBeenNthCalledWith(2, secondRequest)
})
