// Stub the heavy CrudForm import chain so `DealForm.tsx` (a "use client" module
// that pulls in CrudForm + many UI primitives) can be imported in the node test
// environment. We only exercise the pure zod contract exported as `dealFormSchema`,
// mirroring the existing DealForm.validation.test.ts pattern.
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: () => null,
}))

import { dealFormSchema } from '../DealForm'
import { dealCreateSchema, DEAL_DESCRIPTION_MAX_LENGTH } from '../../../data/validators'

describe('dealFormSchema', () => {
  it('rejects an empty title', () => {
    const result = dealFormSchema.safeParse({ title: '' })
    expect(result.success).toBe(false)
    if (!result.success) {
      const titleIssue = result.error.issues.find((issue) => issue.path[0] === 'title')
      expect(titleIssue?.message).toBe('customers.people.detail.deals.titleRequired')
    }
  })

  it('accepts a valid title', () => {
    const result = dealFormSchema.safeParse({ title: 'Copperleaf — Q3 Renewal' })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.title).toBe('Copperleaf — Q3 Renewal')
    }
  })

  it('coerces numeric string valueAmount and probability to numbers', () => {
    const result = dealFormSchema.safeParse({
      title: 'Numeric coercion',
      valueAmount: '1500.50',
      probability: '75',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.valueAmount).toBe(1500.5)
      expect(typeof result.data.valueAmount).toBe('number')
      expect(result.data.probability).toBe(75)
      expect(typeof result.data.probability).toBe('number')
    }
  })

  it('rejects a probability greater than 100', () => {
    const result = dealFormSchema.safeParse({ title: 'Too confident', probability: '101' })
    expect(result.success).toBe(false)
    if (!result.success) {
      const probabilityIssue = result.error.issues.find((issue) => issue.path[0] === 'probability')
      expect(probabilityIssue?.message).toBe('customers.people.detail.deals.probabilityInvalid')
    }
  })

  it.each(['7.5', '7,5', '7.0', '7,0', '12.0000000000000001', '12,0000000000000001', '0.5', '0,5', '33.5', '-5', '150', 'abc', 7.5, 33.5, -1])(
    'rejects non-integer or out-of-range probability %p with probabilityInvalid (#9307)',
    (probability) => {
      const result = dealFormSchema.safeParse({ title: 'Invalid probability', probability })
      expect(result.success).toBe(false)
      if (!result.success) {
        const probabilityIssue = result.error.issues.find((issue) => issue.path[0] === 'probability')
        expect(probabilityIssue?.message).toBe('customers.people.detail.deals.probabilityInvalid')
      }
    },
  )

  it.each([
    { input: '', expected: undefined },
    { input: '0', expected: 0 },
    { input: '33', expected: 33 },
    { input: '100', expected: 100 },
    { input: 0, expected: 0 },
    { input: 33, expected: 33 },
    { input: 100, expected: 100 },
  ])('accepts valid whole-number probability $input (#9307)', ({ input, expected }) => {
    const result = dealFormSchema.safeParse({ title: 'Valid probability', probability: input })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.probability).toBe(expected)
    }
  })

  it('upper-cases a provided valueCurrency and allows it to be empty', () => {
    const upper = dealFormSchema.safeParse({ title: 'Currency casing', valueCurrency: 'usd' })
    expect(upper.success).toBe(true)
    if (upper.success) {
      expect(upper.data.valueCurrency).toBe('USD')
    }

    const empty = dealFormSchema.safeParse({ title: 'Empty currency', valueCurrency: '' })
    expect(empty.success).toBe(true)
    if (empty.success) {
      expect(empty.data.valueCurrency).toBe('')
    }
  })

  it('accepts a description far longer than the previous 4000-character cap', () => {
    const result = dealFormSchema.safeParse({
      title: 'Long description',
      description: 'x'.repeat(20000),
    })
    expect(result.success).toBe(true)
  })

  it('rejects a description past DEAL_DESCRIPTION_MAX_LENGTH', () => {
    const result = dealFormSchema.safeParse({
      title: 'Too long',
      description: 'x'.repeat(DEAL_DESCRIPTION_MAX_LENGTH + 1),
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const descriptionIssue = result.error.issues.find((issue) => issue.path[0] === 'description')
      expect(descriptionIssue?.message).toBe('customers.people.detail.deals.descriptionTooLong')
    }
  })

  it('shares its description limit with the deal API schema', () => {
    const scope = {
      organizationId: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
    }
    const atLimit = 'x'.repeat(DEAL_DESCRIPTION_MAX_LENGTH)

    expect(dealFormSchema.safeParse({ title: 'At limit', description: atLimit }).success).toBe(true)
    expect(dealCreateSchema.safeParse({ ...scope, title: 'At limit', description: atLimit }).success).toBe(true)
    expect(
      dealCreateSchema.safeParse({ ...scope, title: 'Over limit', description: `${atLimit}x` }).success,
    ).toBe(false)
  })

  it('passes personIds and companyIds arrays through', () => {
    const result = dealFormSchema.safeParse({
      title: 'With associations',
      personIds: ['person-1', 'person-2'],
      companyIds: ['company-1'],
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.personIds).toEqual(['person-1', 'person-2'])
      expect(result.data.companyIds).toEqual(['company-1'])
    }
  })
})
