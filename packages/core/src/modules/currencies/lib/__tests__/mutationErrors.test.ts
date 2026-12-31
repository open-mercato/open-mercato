/**
 * @jest-environment jsdom
 */
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { surfaceForbiddenMutationError } from '../mutationErrors'

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

const mockTranslate: TranslateFn = (key, fallbackOrParams, maybeParams) => {
  const fallback = typeof fallbackOrParams === 'string' ? fallbackOrParams : undefined
  const params = typeof fallbackOrParams === 'object' ? fallbackOrParams : maybeParams
  const base = fallback ?? key
  if (!params) return base
  return Object.entries(params).reduce(
    (acc, [paramKey, value]) => acc.replaceAll(`{${paramKey}}`, String(value)),
    base,
  )
}

describe('surfaceForbiddenMutationError', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns true without re-flashing when ForbiddenError already carried requiredFeatures', () => {
    const error = new ForbiddenError('Access denied', { requiredFeatures: ['currencies.rates.manage'] })

    expect(surfaceForbiddenMutationError(error, mockTranslate)).toBe(true)
    expect(flash).not.toHaveBeenCalled()
  })

  it('returns true without re-flashing when ForbiddenError already carried requiredRoles', () => {
    const error = new ForbiddenError('Access denied', { requiredRoles: ['admin'] })

    expect(surfaceForbiddenMutationError(error, mockTranslate)).toBe(true)
    expect(flash).not.toHaveBeenCalled()
  })

  it('flashes generic access denied when ForbiddenError has no ACL hints', () => {
    const error = new ForbiddenError('Forbidden')

    expect(surfaceForbiddenMutationError(error, mockTranslate)).toBe(true)
    expect(flash).toHaveBeenCalledWith(
      'Access denied: you do not have permission to perform this action.',
      'error',
    )
  })

  it('flashes missing-features message for plain 403 errors with requiredFeatures', () => {
    const error = Object.assign(new Error('[internal] currencies.exchangeRate.delete failed'), {
      status: 403,
      error: 'Forbidden',
      requiredFeatures: ['currencies.rates.manage'],
    })

    expect(surfaceForbiddenMutationError(error, mockTranslate)).toBe(true)
    expect(flash).toHaveBeenCalledWith(
      'Access denied: you are missing the required permission "currencies.rates.manage". Contact your administrator.',
      'error',
    )
  })

  it('flashes required-roles message for plain 403 errors with requiredRoles', () => {
    const error = Object.assign(new Error('[internal] currencies.delete failed'), {
      status: 403,
      requiredRoles: ['admin'],
    })

    expect(surfaceForbiddenMutationError(error, mockTranslate)).toBe(true)
    expect(flash).toHaveBeenCalledWith(
      'Access denied: this area requires the role "admin". Contact your administrator.',
      'error',
    )
  })

  it('flashes generic access denied for plain 403 errors without ACL hints', () => {
    const error = Object.assign(new Error('[internal] currencies.delete failed'), {
      status: 403,
      error: 'Forbidden',
    })

    expect(surfaceForbiddenMutationError(error, mockTranslate)).toBe(true)
    expect(flash).toHaveBeenCalledWith(
      'Access denied: you do not have permission to perform this action.',
      'error',
    )
  })

  it('returns false for non-403 errors', () => {
    expect(surfaceForbiddenMutationError(Object.assign(new Error('fail'), { status: 500 }), mockTranslate)).toBe(false)
    expect(surfaceForbiddenMutationError(new Error('network error'), mockTranslate)).toBe(false)
    expect(surfaceForbiddenMutationError(null, mockTranslate)).toBe(false)
    expect(flash).not.toHaveBeenCalled()
  })
})
