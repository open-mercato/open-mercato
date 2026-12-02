/** @jest-environment node */

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({}))
jest.mock('../AddressTiles', () => ({ CustomerAddressTiles: () => null }))
jest.mock('../detail/RolesSection', () => ({ RolesSection: () => null }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
  useOptionalLocale: () => undefined,
}))

import {
  buildCompanyEditPayload,
  buildCompanyPayload,
  createCompanyEditFields,
  createCompanyEditGroups,
  createCompanyEditSchema,
  createCompanyFormSchema,
  createCompanyHierarchyGroup,
  createCompanyParentField,
  mapCompanyOverviewToFormValues,
  type CompanyOverview,
  type Translator,
} from '../formConfig'
import { buildCompanyParentSearchUrl } from '../CompanyParentField'
import { normalizeCompanyProfilePayload } from '../../api/companies/payload'

const t: Translator = (_key, fallback) => fallback ?? _key
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
const PARENT_ID = '66666666-6666-4666-8666-666666666666'

function parseEdit(values: Record<string, unknown>) {
  const parsed = createCompanyEditSchema().safeParse({ id: COMPANY_ID, displayName: 'Acme', ...values })
  if (!parsed.success) throw new Error(parsed.error.message)
  return parsed.data as Parameters<typeof buildCompanyEditPayload>[0]
}

describe('company parent form wiring', () => {
  it('exposes the parent picker in its own hierarchy group without renaming existing groups', () => {
    expect(createCompanyParentField(t)).toMatchObject({ id: 'parentCompanyId', type: 'custom' })
    expect(createCompanyHierarchyGroup(t)).toMatchObject({ id: 'hierarchy', fields: ['parentCompanyId'] })
    expect(createCompanyEditFields(t).some((field) => field.id === 'parentCompanyId')).toBe(true)
    expect(createCompanyEditGroups(t).map((group) => group.id)).toEqual(['details', 'roles', 'profile', 'hierarchy', 'notes', 'customFields'])
  })

  it('sends the selected parent on create and omits it when empty', () => {
    const withParent = createCompanyFormSchema().parse({ displayName: 'Child', parentCompanyId: PARENT_ID })
    expect(buildCompanyPayload(withParent as never).parentCompanyId).toBe(PARENT_ID)
    const withoutParent = createCompanyFormSchema().parse({ displayName: 'Child', parentCompanyId: null })
    expect(buildCompanyPayload(withoutParent as never)).not.toHaveProperty('parentCompanyId')
  })

  it('rejects a parent value that is not a company id', () => {
    expect(createCompanyFormSchema().safeParse({ displayName: 'Child', parentCompanyId: 'acme' }).success).toBe(false)
  })

  it('sends the parent on edit and null when the picker is cleared', () => {
    expect(buildCompanyEditPayload(parseEdit({ parentCompanyId: PARENT_ID })).parentCompanyId).toBe(PARENT_ID)
    expect(buildCompanyEditPayload(parseEdit({ parentCompanyId: null })).parentCompanyId).toBeNull()
  })

  it('leaves the parent out of an edit payload when the form never loaded it', () => {
    expect(buildCompanyEditPayload(parseEdit({}))).not.toHaveProperty('parentCompanyId')
  })

  it('hydrates the picker from the company detail profile', () => {
    const overview = {
      company: { id: COMPANY_ID, displayName: 'Acme' },
      profile: { id: 'profile-1', parentCompanyId: PARENT_ID },
      customFields: {},
    } as unknown as CompanyOverview
    expect(mapCompanyOverviewToFormValues(overview).parentCompanyId).toBe(PARENT_ID)
    expect(mapCompanyOverviewToFormValues({ ...overview, profile: null }).parentCompanyId).toBeNull()
  })

  it('accepts the parent in the detail-page profile round trip', () => {
    const translate = (_key: string, fallback?: string) => fallback ?? _key
    expect(normalizeCompanyProfilePayload({ id: COMPANY_ID, profile: { parentCompanyId: PARENT_ID } }, translate)).toEqual({
      id: COMPANY_ID,
      parentCompanyId: PARENT_ID,
    })
  })

  it('searches companies by name through the list endpoint', () => {
    expect(buildCompanyParentSearchUrl('acme sp')).toBe('/api/customers/companies?pageSize=20&sortField=name&sortDir=asc&search=acme+sp')
    expect(buildCompanyParentSearchUrl('')).toBe('/api/customers/companies?pageSize=20&sortField=name&sortDir=asc')
  })
})
