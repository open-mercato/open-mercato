/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { extensionSpotChildId } from '@open-mercato/shared/modules/widgets/extension-points'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import { E } from '#generated/entities.ids.generated'
import CreateCompanyPage from '../page'
import type { CrudFormProps } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import type { CompanyFormValues } from '../../../../../components/formConfig'

type CapturedCrudFormProps = CrudFormProps<CompanyFormValues>

const pushMock = jest.fn()

const capturedCrudFormProps: CapturedCrudFormProps[] = []

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
  useSearchParams: () => ({ get: () => null }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CapturedCrudFormProps) => {
    capturedCrudFormProps.push(props)
    return <div data-testid="crud-form" />
  },
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1' }),
  useOrganizationScopeVersion: () => 0,
}))

async function renderCreatePage(): Promise<CapturedCrudFormProps> {
  capturedCrudFormProps.length = 0
  renderWithProviders(<CreateCompanyPage />)
  await waitFor(() => expect(capturedCrudFormProps).toHaveLength(1))
  return capturedCrudFormProps[0]
}

describe('company create page injection host', () => {
  beforeEach(() => jest.clearAllMocks())

  it('returns the created ID and waits for lifecycle completion before navigating', async () => {
    jest.mocked(createCrud).mockResolvedValue({ result: { id: 'new-company' }, response: {} as Response })
    const props = await renderCreatePage()
    const values: CompanyFormValues = { displayName: 'Example Company' }

    const result = await props.onSubmit?.(values)

    expect(result).toEqual({ resourceId: 'new-company' })
    expect(pushMock).not.toHaveBeenCalled()
    expect(typeof props.successRedirect).toBe('function')
    if (typeof props.successRedirect !== 'function') throw new Error('[internal] Missing success redirect resolver')
    expect(props.successRedirect(values, result)).toBe('/backend/customers/companies-v2/new-company')
    expect(pushMock).not.toHaveBeenCalled()
    expect(createCrud).toHaveBeenCalledTimes(1)
  })

  it('binds the canonical company CrudForm spot declared by the module', async () => {
    const props = await renderCreatePage()

    expect(props.injectionSpotId).toBe(extensionPoints.hosts.companyForm.spotId)
    expect(props.injectionSpotId).toBe('crud-form:customers.company')
  })

  it('does not fall back to the spot derived from the first entity id', async () => {
    const props = await renderCreatePage()

    expect(typeof props.injectionSpotId).toBe('string')
    expect(props.injectionSpotId).not.toBe('crud-form:customers.customer_entity')
  })

  it('bridges the previously auto-derived legacy spot id so its widgets keep rendering', async () => {
    const props = await renderCreatePage()

    expect(props.legacyInjectionSpotId).toBe('crud-form:customers.customer_entity')
  })

  it('exposes the same field-widget slot that the company edit surface exposes', async () => {
    const props = await renderCreatePage()

    expect(extensionSpotChildId(props.injectionSpotId as string, 'fields')).toBe(
      'crud-form:customers.company:fields',
    )
  })

  it('keeps the existing entity ids so custom fields resolve unchanged', async () => {
    const props = await renderCreatePage()

    expect(props.entityIds).toEqual([
      E.customers.customer_entity,
      E.customers.customer_company_profile,
    ])
  })
})
