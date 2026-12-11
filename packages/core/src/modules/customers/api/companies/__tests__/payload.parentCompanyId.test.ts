import { companyUpdateSchema } from '../../../data/validators'
import { normalizeCompanyProfilePayload } from '../payload'

const companyId = 'a1111111-1111-4111-8111-111111111111'
const parentId = 'b2222222-2222-4222-8222-222222222222'
const translate = (key: string) => key

describe('company parent update payload', () => {
  it.each([parentId, null])('accepts a nested parent value of %s', (value) => {
    const normalized = normalizeCompanyProfilePayload({ id: companyId, profile: { parentCompanyId: value } }, translate)
    expect(companyUpdateSchema.parse(normalized)).toEqual({ id: companyId, parentCompanyId: value })
  })

  it.each([
    { flat: null, nested: parentId },
    { flat: parentId, nested: null },
  ])('uses the explicit flat value $flat when the nested value is $nested', ({ flat, nested }) => {
    const normalized = normalizeCompanyProfilePayload({
      id: companyId,
      parentCompanyId: flat,
      profile: { parentCompanyId: nested },
    }, translate)
    expect(companyUpdateSchema.parse(normalized)).toEqual({ id: companyId, parentCompanyId: flat })
  })

  it('keeps an omitted parent out of an unrelated profile update', () => {
    const normalized = normalizeCompanyProfilePayload({ id: companyId, profile: { taxId: '1234' } }, translate)
    expect(companyUpdateSchema.parse(normalized)).toEqual({ id: companyId, taxId: '1234' })
  })
})
