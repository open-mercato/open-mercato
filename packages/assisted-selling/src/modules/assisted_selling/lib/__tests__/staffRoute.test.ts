/** @jest-environment node */

import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import enDict from '../../i18n/en.json'
import plDict from '../../i18n/pl.json'

let activeDict: Record<string, string> = enDict

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: createFallbackTranslator(activeDict),
  })),
}))

import {
  ASSISTED_SELLING_MESSAGE_MAX_LENGTH,
  assistedSellingMessagePostRequestSchema,
  assistedSellingProposalAuthorRequestSchema,
  assistedSellingThreadListQuerySchema,
  assistedSellingThreadOpenRequestSchema,
} from '../../data/validators'
import { parseProposalIdParam, respondWithStaffRouteError } from '../staffRoute'

const CART_ID = '33333333-3333-4333-8333-333333333333'

function parseError(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  throw new Error('Expected schema.parse to throw')
}

beforeEach(() => {
  jest.clearAllMocks()
  activeDict = enDict
})

describe('respondWithStaffRouteError', () => {
  it('returns localized English message naming 2000-character limit for message body too_big and preserves issues', async () => {
    const err = parseError(() =>
      assistedSellingMessagePostRequestSchema.parse({ body: 'x'.repeat(ASSISTED_SELLING_MESSAGE_MAX_LENGTH + 1) }),
    )

    const response = await respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.message.post')
    expect(response.status).toBe(400)
    const payload = await response.json()
    expect(payload.error).toBe('Message cannot exceed 2000 characters.')
    expect(payload.issues).toEqual([
      expect.objectContaining({
        code: 'too_big',
        origin: 'string',
        maximum: 2000,
        path: ['body'],
      }),
    ])
  })

  it('returns localized Polish message naming 2000-character limit for message body too_big and preserves issues', async () => {
    activeDict = plDict
    const err = parseError(() =>
      assistedSellingMessagePostRequestSchema.parse({ body: 'x'.repeat(ASSISTED_SELLING_MESSAGE_MAX_LENGTH + 1) }),
    )

    const response = await respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.message.post')
    expect(response.status).toBe(400)
    const payload = await response.json()
    expect(payload.error).toBe('Wiadomość może mieć maksymalnie 2000 znaków.')
    expect(payload.issues).toEqual([
      expect.objectContaining({
        code: 'too_big',
        origin: 'string',
        maximum: 2000,
        path: ['body'],
      }),
    ])
  })

  it.each([
    ['en', enDict, 'Message cannot exceed 2000 characters.'],
    ['pl', plDict, 'Wiadomość może mieć maksymalnie 2000 znaków.'],
  ])('returns localized %s message naming 2000-character limit for opening thread message too_big', async (_locale, dict, expectedError) => {
    activeDict = dict
    const err = parseError(() =>
      assistedSellingThreadOpenRequestSchema.parse({
        cartId: CART_ID,
        message: 'x'.repeat(ASSISTED_SELLING_MESSAGE_MAX_LENGTH + 1),
      }),
    )

    const response = await respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.threads.open')
    expect(response.status).toBe(400)
    const payload = await response.json()
    expect(payload.error).toBe(expectedError)
    expect(payload.issues).toEqual([
      expect.objectContaining({
        code: 'too_big',
        origin: 'string',
        maximum: 2000,
        path: ['message'],
      }),
    ])
  })

  it('keeps generic invalidInput error for non-string too_big issues such as pageSize', async () => {
    const err = parseError(() => assistedSellingThreadListQuerySchema.parse({ pageSize: '101' }))

    const response = await respondWithStaffRouteError(err, 'assisted_selling.errors.list_failed', 'assisted_selling.threads.list')
    expect(response.status).toBe(400)
    const payload = await response.json()
    expect(payload.error).toBe('Invalid input')
    expect(payload.issues).toEqual([
      expect.objectContaining({
        code: 'too_big',
        origin: 'number',
        maximum: 100,
        path: ['pageSize'],
      }),
    ])
  })

  it('keeps generic invalidInput error for non-length Zod errors on message payloads', async () => {
    activeDict = plDict
    const err = parseError(() => assistedSellingMessagePostRequestSchema.parse({ body: '   ' }))

    const response = await respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.message.post')
    expect(response.status).toBe(400)
    const payload = await response.json()
    expect(payload.error).toBe('Nieprawidłowe dane wejściowe')
    expect(payload.issues).toEqual([
      expect.objectContaining({
        code: 'too_small',
        path: ['body'],
      }),
    ])
  })

  it('interpolates {max} in the fallback string when dictionary entry is absent', async () => {
    activeDict = {}
    const err = parseError(() =>
      assistedSellingMessagePostRequestSchema.parse({ body: 'x'.repeat(ASSISTED_SELLING_MESSAGE_MAX_LENGTH + 1) }),
    )

    const response = await respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.message.post')
    expect(response.status).toBe(400)
    const payload = await response.json()
    expect(payload.error).toBe('Message cannot exceed 2000 characters.')
  })
})

describe('proposal routes', () => {
  it('answers 400 invalid_proposal_id for a non-uuid proposal id', async () => {
    const error = await parseProposalIdParam({ params: { id: 'not-a-uuid' } }).catch((err: unknown) => err)
    expect(error).toMatchObject({ status: 400, body: { code: 'invalid_proposal_id', error: 'assisted_selling.errors.invalid_proposal_id' } })
    await expect(parseProposalIdParam({ params: Promise.resolve({ id: CART_ID }) })).resolves.toBe(CART_ID)
  })

  it('gives a too-long proposal note the localized limit message', async () => {
    const err = parseError(() =>
      assistedSellingProposalAuthorRequestSchema.parse({
        lines: [{ productId: CART_ID, quantity: '1' }],
        note: 'x'.repeat(ASSISTED_SELLING_MESSAGE_MAX_LENGTH + 1),
        idempotencyKey: 'key-12345678',
      }),
    )

    const response = await respondWithStaffRouteError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.proposal.author')
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('Message cannot exceed 2000 characters.')
  })
})
