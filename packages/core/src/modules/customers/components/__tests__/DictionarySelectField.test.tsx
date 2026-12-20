/** @jest-environment jsdom */

import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { DictionaryOptionsUnavailableError } from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import {
  CUSTOMER_DICTIONARIES_MANAGE_HREF,
  CompanySelectField,
  DictionarySelectField,
  createCompanyEditFields,
  createCompanyFormFields,
  createPersonEditFields,
  createPersonFormFields,
  createPersonPersonalDataGroups,
  getCustomerDictionaryManageHref,
  mapCompanyOverviewToFormValues,
  mapPersonOverviewToFormValues,
} from '../formConfig'
import type { CrudCustomField, CrudField } from '@open-mercato/ui/backend/CrudForm'
import { DealFormField } from '../detail/create/DealFormField'
import { CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE } from '../../lib/dictionaries'

const mockEnsureCustomerDictionary = jest.fn()
let capturedFetchOptions: (() => Promise<unknown>) | undefined

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({}),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 'test-scope',
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect', () => ({
  DictionaryOptionsUnavailableError: class DictionaryOptionsUnavailableError extends Error {},
  DictionaryEntrySelect: ({
    id,
    ariaLabelledBy,
    manageHref,
    fetchOptions,
    allowInlineCreate,
    showManage,
  }: {
    id?: string
    ariaLabelledBy?: string
    manageHref?: string
    fetchOptions: () => Promise<unknown>
    allowInlineCreate?: boolean
    showManage?: boolean
  }) => {
    capturedFetchOptions = fetchOptions
    return (
      <>
        <button type="button" role="combobox" aria-expanded={false} id={id} aria-labelledby={ariaLabelledBy} />
        {allowInlineCreate ? <button type="button">Add value</button> : null}
        {showManage ? <a data-testid="manage-link" href={manageHref}>Manage</a> : null}
      </>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ ok: true, result: { items: [] } })),
  apiCallOrThrow: jest.fn(async () => ({ ok: true, result: {} })),
  readApiResultOrThrow: jest.fn(async () => ({ items: [] })),
}))

jest.mock('../detail/hooks/useCustomerDictionary', () => ({
  ensureCustomerDictionary: (...args: unknown[]) => mockEnsureCustomerDictionary(...args),
  invalidateCustomerDictionary: jest.fn(),
}))

jest.mock('../AddressTiles', () => ({
  CustomerAddressTiles: () => null,
}))

jest.mock('../detail/RolesSection', () => ({
  RolesSection: () => null,
}))

const labels = {
  placeholder: 'Select a job title',
  addLabel: 'Add job title',
  dialogTitle: 'Add job title',
  valueLabel: 'Value',
  valuePlaceholder: 'Value',
  labelLabel: 'Label',
  labelPlaceholder: 'Display name shown in UI',
  emptyError: 'Value is required',
  cancelLabel: 'Cancel',
  saveLabel: 'Save',
  errorLoad: 'Failed to load options',
  errorSave: 'Failed to save option',
  loadingLabel: 'Loading',
  manageTitle: 'Manage dictionary',
}

describe('DictionarySelectField', () => {
  beforeEach(() => {
    capturedFetchOptions = undefined
    mockEnsureCustomerDictionary.mockReset()
  })

  it('links customer dictionaries to their configuration section by default', () => {
    render(
      <DictionarySelectField
        kind="job-titles"
        value={undefined}
        onChange={() => {}}
        labels={labels}
        showManage
      />,
    )

    expect(screen.getByTestId('manage-link')).toHaveAttribute(
      'href',
      getCustomerDictionaryManageHref('job-titles'),
    )
  })

  it('keeps customer dictionary manage links on the customers configuration page', () => {
    render(
      <DictionarySelectField
        kind="industries"
        value={undefined}
        onChange={() => {}}
        labels={labels}
        showManage
      />,
    )

    expect(screen.getByTestId('manage-link').getAttribute('href')).toContain(
      CUSTOMER_DICTIONARIES_MANAGE_HREF,
    )
    expect(screen.getByTestId('manage-link')).toHaveAttribute(
      'href',
      getCustomerDictionaryManageHref('industries'),
    )
  })

  it('keeps explicit manage links when a caller provides one', () => {
    render(
      <DictionarySelectField
        kind="job-titles"
        value={undefined}
        onChange={() => {}}
        labels={labels}
        manageHref="/custom/manage"
        showManage
      />,
    )

    expect(screen.getByTestId('manage-link')).toHaveAttribute('href', '/custom/manage')
  })

  it('maps the coded organization-required response to an unavailable-options error', async () => {
    const responseError = Object.assign(new Error('Organization context is required'), {
      status: 400,
      code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE,
    })
    mockEnsureCustomerDictionary.mockRejectedValue(responseError)

    render(
      <DictionarySelectField
        kind="job-titles"
        value={undefined}
        onChange={() => {}}
        labels={labels}
      />,
    )

    await expect(capturedFetchOptions?.()).rejects.toBeInstanceOf(DictionaryOptionsUnavailableError)
  })

  it('preserves unclassified 400 failures for the normal error path', async () => {
    const responseError = Object.assign(new Error('Failed to load dictionary entries'), {
      status: 400,
    })
    mockEnsureCustomerDictionary.mockRejectedValue(responseError)

    render(
      <DictionarySelectField
        kind="job-titles"
        value={undefined}
        onChange={() => {}}
        labels={labels}
      />,
    )

    await expect(capturedFetchOptions?.()).rejects.toBe(responseError)
  })

  it('forwards the id to the select trigger', () => {
    render(
      <DictionarySelectField
        id="status"
        kind="deal-statuses"
        value={undefined}
        onChange={() => {}}
        labels={labels}
      />,
    )

    expect(screen.getByRole('combobox')).toHaveAttribute('id', 'status')
  })

  it('names the select from the surrounding DealFormField label', () => {
    render(
      <DealFormField fieldId="status" label="Status">
        <DictionarySelectField
          kind="deal-statuses"
          value={undefined}
          onChange={() => {}}
          labels={labels}
        />
      </DealFormField>,
    )

    expect(screen.getByLabelText('Status')).toBe(screen.getByRole('combobox'))
  })

  it('loads the dictionary of the record organization when one is given (issue #3593)', async () => {
    mockEnsureCustomerDictionary.mockResolvedValue({ entries: [] })
    render(
      <DictionarySelectField
        kind="statuses"
        value={undefined}
        onChange={() => {}}
        labels={labels}
        organizationId="org-of-record"
      />,
    )

    await capturedFetchOptions?.()
    expect(mockEnsureCustomerDictionary).toHaveBeenCalledWith(expect.anything(), 'statuses', 'test-scope', 'org-of-record')
  })

  it('keeps the scope default when no record organization is given', async () => {
    mockEnsureCustomerDictionary.mockResolvedValue({ entries: [] })
    render(
      <DictionarySelectField kind="statuses" value={undefined} onChange={() => {}} labels={labels} />,
    )

    await capturedFetchOptions?.()
    expect(mockEnsureCustomerDictionary).toHaveBeenCalledWith(expect.anything(), 'statuses', 'test-scope', null)
  })
})

// The CrudForm wrapper labels a custom field with a <label id>, and passes that
// id to the field. These selects have to forward it to their trigger, or the
// combobox has no accessible name.
describe('customers form selects are named by their field label', () => {
  const t = (key: string, fallback?: string) => fallback ?? key

  function renderCustomField(fields: CrudField[], id: string) {
    const field = fields.find((entry) => entry.id === id) as CrudCustomField | undefined
    if (!field || field.type !== 'custom') throw new Error(`[internal] no custom field ${id}`)
    return render(<>{field.component({ id, value: undefined, setValue: () => {}, labelId: `label-${id}` })}</>)
  }

  it('forwards the label id from DictionarySelectField to its trigger', () => {
    render(
      <DictionarySelectField kind="job-titles" value={undefined} onChange={() => {}} labels={labels} ariaLabelledBy="label-job" />,
    )

    expect(screen.getByRole('combobox')).toHaveAttribute('aria-labelledby', 'label-job')
  })

  it.each(['jobTitle', 'status', 'lifecycleStage', 'relationshipHealth', 'source'])('names the person form %s select', (id) => {
    renderCustomField(createPersonFormFields(t), id)

    expect(screen.getByRole('combobox')).toHaveAttribute('aria-labelledby', `label-${id}`)
  })

  it.each(['status', 'lifecycleStage', 'relationshipHealth', 'source'])('names the company form %s select', (id) => {
    renderCustomField(createCompanyFormFields(t), id)

    expect(screen.getByRole('combobox')).toHaveAttribute('aria-labelledby', `label-${id}`)
  })

  it('names the company edit industry select', () => {
    renderCustomField(createCompanyEditFields(t), 'industry')

    expect(screen.getByRole('combobox')).toHaveAttribute('aria-labelledby', 'label-industry')
  })

  it('names the person form company select', async () => {
    renderCustomField(createPersonFormFields(t), 'companyEntityId')

    expect(await screen.findByRole('combobox')).toHaveAttribute('aria-labelledby', 'label-companyEntityId')
  })

  it('forwards the label id from CompanySelectField to its trigger', async () => {
    render(
      <CompanySelectField
        value={undefined}
        onChange={() => {}}
        ariaLabelledBy="label-company"
        labels={{
          placeholder: 'Select a company',
          addLabel: 'Add company',
          addPrompt: 'Enter a company',
          dialogTitle: 'Add company',
          inputLabel: 'Name',
          inputPlaceholder: 'Name',
          emptyError: 'Required',
          cancelLabel: 'Cancel',
          saveLabel: 'Save',
          errorLoad: 'Failed to load',
          errorSave: 'Failed to save',
          loadingLabel: 'Loading',
        }}
      />,
    )

    expect(await screen.findByRole('combobox')).toHaveAttribute('aria-labelledby', 'label-company')
  })
})

describe('edit forms pass the record organization to dictionary selects (issue #3593)', () => {
  const t = ((key: string, fallback?: string) => fallback ?? key) as never

  beforeEach(() => {
    capturedFetchOptions = undefined
    mockEnsureCustomerDictionary.mockReset()
    mockEnsureCustomerDictionary.mockResolvedValue({ entries: [] })
  })

  it.each([
    ['company', () => createCompanyEditFields(t)],
    ['person', () => createPersonEditFields(t)],
  ])('the %s status field loads the dictionary of the record organization', async (_label, buildFields) => {
    const statusField = buildFields().find((field) => field.id === 'status')
    expect(statusField?.type).toBe('custom')
    const component = (statusField as { component: (props: Record<string, unknown>) => React.ReactNode }).component
    render(
      <>
        {component({
          id: 'status',
          value: '',
          setValue: () => {},
          values: { organizationId: 'org-of-record' },
        })}
      </>,
    )

    await capturedFetchOptions?.()
    expect(mockEnsureCustomerDictionary).toHaveBeenCalledWith(expect.anything(), 'statuses', 'test-scope', 'org-of-record')
  })

  it('maps the record organization into the edit form values', () => {
    const company = mapCompanyOverviewToFormValues({
      company: { id: 'company-1', displayName: 'Acme', organizationId: 'org-of-record' },
      profile: null,
    } as never)
    const person = mapPersonOverviewToFormValues({
      person: { id: 'person-1', displayName: 'Ada', organizationId: 'org-of-record' },
      profile: null,
    } as never)
    expect(company.organizationId).toBe('org-of-record')
    expect(person.organizationId).toBe('org-of-record')
  })

  it('keeps dictionary selection available without showing dictionary management actions', () => {
    const jobTitleField = createPersonEditFields(t, { canManageDictionaries: false })
      .find((field) => field.id === 'jobTitle')
    if (jobTitleField?.type !== 'custom') throw new Error('[internal] Expected the job title field')

    render(<>{jobTitleField.component({ id: jobTitleField.id, value: '', setValue: jest.fn() })}</>)

    expect(screen.getByRole('combobox')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add value' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Manage' })).not.toBeInTheDocument()
  })

  it('omits the company picker when the editor cannot view companies', () => {
    expect(createPersonEditFields(t, { canViewCompanies: false }).map((field) => field.id))
      .not.toContain('companyEntityId')
    expect(createPersonPersonalDataGroups(t, { canViewCompanies: false })
      .find((group) => group.id === 'companyRole')?.fields).toEqual(['status', 'lifecycleStage', 'relationshipHealth', 'source'])
  })
})
