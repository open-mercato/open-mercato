/** @jest-environment node */

import { getZodIssueTranslation } from '@open-mercato/shared/lib/i18n/translate'
import {
  EUDR_MAX_QUANTITY,
  evidenceSubmissionCreateSchema,
  evidenceSubmissionUpdateSchema,
  statementCreateSchema,
  statementUpdateSchema,
} from '../validators'

const SUPPLIER_ID = '11111111-1111-4111-8111-111111111111'
const RECORD_ID = '22222222-2222-4222-8222-222222222222'

const baseSubmissionCreate = {
  supplierEntityId: SUPPLIER_ID,
  commodity: 'coffee' as const,
}

const baseStatementCreate = {
  title: 'Coffee DDS',
  commodity: 'coffee' as const,
}

describe('EUDR quantity numeric(14,3) upper-bound validation (#15055)', () => {
  it.each([0.001, 132.5, 99_999_999_999, EUDR_MAX_QUANTITY, '99999999999', '99999999999.999'])(
    'accepts valid numeric(14,3) quantity %p across submission and statement schemas',
    (value) => {
      const numericExpected = Number(value)
      expect(evidenceSubmissionCreateSchema.parse({ ...baseSubmissionCreate, quantityKg: value }).quantityKg).toBe(numericExpected)
      expect(evidenceSubmissionUpdateSchema.parse({ id: RECORD_ID, quantityKg: value }).quantityKg).toBe(numericExpected)
      expect(statementCreateSchema.parse({ ...baseStatementCreate, quantityKg: value, supplementaryQuantity: value })).toMatchObject({
        quantityKg: numericExpected,
        supplementaryQuantity: numericExpected,
      })
      expect(statementUpdateSchema.parse({ id: RECORD_ID, quantityKg: value, supplementaryQuantity: value })).toMatchObject({
        quantityKg: numericExpected,
        supplementaryQuantity: numericExpected,
      })
    },
  )

  it('keeps accepting null and omitted quantities', () => {
    expect(evidenceSubmissionCreateSchema.parse({ ...baseSubmissionCreate, quantityKg: null }).quantityKg).toBeNull()
    expect(evidenceSubmissionCreateSchema.parse(baseSubmissionCreate).quantityKg).toBeUndefined()
    expect(statementCreateSchema.parse({ ...baseStatementCreate, quantityKg: null, supplementaryQuantity: null })).toMatchObject({
      quantityKg: null,
      supplementaryQuantity: null,
    })
  })

  it.each([
    99_999_999_999.9995,
    100_000_000_000,
    999_999_999_999,
    1_000_000_000_000,
    '100000000000',
    '999999999999',
    '1000000000000',
  ])('rejects over-limit quantity %p with field path and i18n metadata on all schemas', (value) => {
    const cases = [
      { schema: evidenceSubmissionCreateSchema, payload: { ...baseSubmissionCreate, quantityKg: value }, path: ['quantityKg'] },
      { schema: evidenceSubmissionUpdateSchema, payload: { id: RECORD_ID, quantityKg: value }, path: ['quantityKg'] },
      { schema: statementCreateSchema, payload: { ...baseStatementCreate, quantityKg: value }, path: ['quantityKg'] },
      { schema: statementUpdateSchema, payload: { id: RECORD_ID, quantityKg: value }, path: ['quantityKg'] },
      { schema: statementCreateSchema, payload: { ...baseStatementCreate, supplementaryQuantity: value }, path: ['supplementaryQuantity'] },
      { schema: statementUpdateSchema, payload: { id: RECORD_ID, supplementaryQuantity: value }, path: ['supplementaryQuantity'] },
    ] as const

    for (const { schema, payload, path } of cases) {
      const result = schema.safeParse(payload)
      expect(result.success).toBe(false)
      if (result.success) continue
      const issue = result.error.issues.find((entry) => entry.path.join('.') === path.join('.'))
      expect(issue).toBeDefined()
      const translation = getZodIssueTranslation(issue as { message: string; params?: Record<string, unknown> })
      expect(translation).toEqual({
        key: 'eudr.errors.quantityTooLarge',
        fallback: 'Quantity must not exceed 99,999,999,999.999.',
      })
    }
  })

  it.each([0, -1, Number.POSITIVE_INFINITY, '1e309', 'not-a-number', ''])(
    'rejects non-positive or non-finite quantity %p',
    (value) => {
      expect(evidenceSubmissionCreateSchema.safeParse({ ...baseSubmissionCreate, quantityKg: value }).success).toBe(false)
      expect(statementCreateSchema.safeParse({ ...baseStatementCreate, quantityKg: value }).success).toBe(false)
      expect(statementCreateSchema.safeParse({ ...baseStatementCreate, supplementaryQuantity: value }).success).toBe(false)
    },
  )
})
