import { documentTemplateCreateSchema } from '../data/validators'
import { renderTemplateTokens } from '../lib/templateFill'
import { clearOmittedOptionalSlotTokens } from '../lib/templateInstantiation'

function measureTokenScan<T>(body: string, operation: () => T) {
  const nativeIndexOf = String.prototype.indexOf
  const nativeStartsWith = String.prototype.startsWith
  let scanWork = 0
  let searches = 0
  let opening = -1
  let previousOpening = -1
  const workLimit = body.length * 6

  const addWork = (amount: number) => {
    scanWork += amount
    if (scanWork > workLimit) throw new Error('[internal] Template token scan exceeded its linear work budget')
  }

  const indexOf = jest.spyOn(String.prototype, 'indexOf').mockImplementation(function (
    this: string,
    needle: string,
    fromIndex = 0,
  ) {
    const result = nativeIndexOf.call(this, needle, fromIndex)
    if (needle === '{{' && this === body) {
      if (searches > 0 && fromIndex <= previousOpening) {
        throw new Error('[internal] Template token scan revisited an opening delimiter')
      }
      searches++
      opening = result
      previousOpening = result
      addWork(2 * Math.max(0, (result < 0 ? body.length : result + needle.length) - fromIndex))
    }
    return result
  })
  const startsWith = jest.spyOn(String.prototype, 'startsWith').mockImplementation(function (
    this: string,
    needle: string,
    position = 0,
  ) {
    if (needle === '}}' && this === body) {
      addWork(2 * Math.max(0, position - opening - 2 + 1) + needle.length)
    }
    return nativeStartsWith.call(this, needle, position)
  })

  try {
    return { result: operation(), scanWork, searches, workLimit }
  } finally {
    startsWith.mockRestore()
    indexOf.mockRestore()
  }
}

const render = (body: string) => renderTemplateTokens(body, [], { now: new Date('2026-01-02T12:00:00Z') })
const omitOptional = (body: string) => clearOmittedOptionalSlotTokens(
  body,
  [{ slot: 'optional', entityType: 'product' }],
  [],
)

const templateSize = 500_000
const completeToken = '{{optional.title}}'
const padding = 'x'.repeat(templateSize - completeToken.length * 256)
const completeBody = completeToken + padding + completeToken.repeat(255)
const unfinishedPrefix = '{{optional.'
const unfinishedBody = unfinishedPrefix + ' '.repeat(templateSize - unfinishedPrefix.length - 1) + 'x'

it.each([
  ['complete', completeBody, padding, { html: padding, unresolvedTokens: ['optional.title'] }],
  ['unterminated', unfinishedBody, unfinishedBody, { html: '', unresolvedTokens: ['invalid-token-syntax'] }],
] as const)('bounds both token-scanning call sites for a %s template at the supported size', (_kind, body, omitted, rendered) => {
  expect(documentTemplateCreateSchema.shape.bodyHtml.safeParse(body).success).toBe(true)
  expect(body).toHaveLength(templateSize)

  const rendering = measureTokenScan(body, () => render(body))
  expect(rendering.result).toEqual(rendered)
  expect(rendering.searches).toBeGreaterThan(0)
  expect(rendering.scanWork).toBeGreaterThanOrEqual(body.length)
  expect(rendering.scanWork).toBeLessThanOrEqual(rendering.workLimit)

  const omission = measureTokenScan(body, () => omitOptional(body))
  expect(omission.result).toBe(omitted)
  expect(omission.searches).toBeGreaterThan(0)
  expect(omission.scanWork).toBeGreaterThanOrEqual(body.length)
  expect(omission.scanWork).toBeLessThanOrEqual(omission.workLimit)
})
