/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { z } from 'zod'
import { ComponentOverrideProvider } from '@open-mercato/ui/backend/injection/ComponentOverrideProvider'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CompanyDetailHeader } from '../CompanyDetailHeader'
import { COMPANY_DETAIL_HEADER_AVATAR_COMPONENT_ID } from '../DetailHeaderAvatar'
import { RELATIONSHIP_HEALTH_DEFAULTS } from '../../../lib/relationshipHealthConstants'

const invalidateCustomerDictionaryMock = jest.fn()
const mockSendObjectMessageDialog = jest.fn()
const mockMonitor = { ...RELATIONSHIP_HEALTH_DEFAULTS[1], label: 'Watch closely' }

jest.mock('@open-mercato/ui/backend/messages', () => ({
  SendObjectMessageDialog: (props: Record<string, unknown>) => {
    mockSendObjectMessageDialog(props)
    return <button type="button">Send message</button>
  },
}))

jest.mock('../hooks/useCustomerDictionary', () => ({
  useCustomerDictionary: jest.fn((kind: string) => ({
    data: kind === 'relationship_health'
      ? { map: { monitor: mockMonitor } }
      : null,
  })),
  invalidateCustomerDictionary: (...args: unknown[]) => invalidateCustomerDictionaryMock(...args),
}))

jest.mock('../CompanyTagsDialog', () => ({
  CompanyTagsDialog: ({ open }: { open: boolean }) => (
    open ? <div>company-tags-dialog</div> : null
  ),
}))

describe('CompanyDetailHeader', () => {
  beforeEach(() => {
    invalidateCustomerDictionaryMock.mockReset()
    mockSendObjectMessageDialog.mockReset()
  })

  it.each([
    [' MONITOR ', 'old_value', 'Watch closely', false],
    [null, 'monitor', 'Watch closely', true],
    ['  ', 'historical_token', 'historical_token', true],
  ] as const)('shows company health %s with the correct source', (native, legacy, label, hinted) => {
    renderWithProviders(
      <CompanyDetailHeader
        data={{
          company: { id: 'company-1', displayName: 'Acme', relationshipHealth: native },
          profile: null, customFields: { relationship_health: legacy }, tags: [], comments: [],
          activities: [], interactions: [], deals: [], todos: [], people: [],
        }}
        onTagsChange={jest.fn()}
        tagsSectionControllerRef={{ current: null }}
        onSave={jest.fn()}
        onDelete={jest.fn(async () => undefined)}
        isDirty={false}
        isSaving={false}
      />,
      { dict: { 'customers.relationshipHealth.notReconciled': 'Not reconciled' } },
    )
    const badge = screen.getByText(label)
    expect(badge).toBeVisible()
    if (label === mockMonitor.label) {
      expect(badge).toHaveStyle({ color: mockMonitor.color })
      expect(badge.querySelector('[data-slot="badge-leading-icon"] svg')).toBeInTheDocument()
    }
    expect(Boolean(screen.queryByText(/Not reconciled/))).toBe(hinted)
    expect(screen.queryByText('old_value')).toBeNull()
  })

  it('passes the overview and heading to a replacement company logo', () => {
    const data = {
      company: { id: 'company-1', displayName: '' },
      profile: null, customFields: {}, tags: [], comments: [], activities: [],
      interactions: [], deals: [], todos: [], people: [],
    }
    const propsSchema = z.object({ data: z.unknown(), displayName: z.string() })
    const replacement = jest.fn((_props: unknown) => <span role="img" aria-label="Custom company logo" />)
    renderWithProviders(
      <ComponentOverrideProvider overrides={[{
        target: { componentId: COMPANY_DETAIL_HEADER_AVATAR_COMPONENT_ID },
        priority: 0, replacement, propsSchema,
      }]}>
        <CompanyDetailHeader
          data={data}
          onTagsChange={jest.fn()}
          tagsSectionControllerRef={{ current: null }}
          onSave={jest.fn()}
          onDelete={jest.fn(async () => undefined)}
          isDirty={false}
          isSaving={false}
        />
      </ComponentOverrideProvider>,
    )

    const props = propsSchema.parse(replacement.mock.calls[0][0])
    expect(props.data).toBe(data)
    expect(props.displayName).toBe('Untitled')
    expect(screen.getByRole('heading', { name: props.displayName })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Custom company logo' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument()
  })

  it('opens the company record tags dialog from the edit tags action', () => {
    renderWithProviders(
      <CompanyDetailHeader
        data={{
          company: {
            id: 'company-1',
            displayName: 'Acme Corp',
            organizationId: 'org-1',
            status: null,
            lifecycleStage: null,
            source: null,
            temperature: null,
            renewalQuarter: null,
          },
          profile: null,
          customFields: {},
          tags: [],
          comments: [],
          activities: [],
          interactions: [],
          deals: [],
          todos: [],
          people: [],
          viewer: null,
        }}
        onTagsChange={jest.fn()}
        tagsSectionControllerRef={{ current: null }}
        onSave={jest.fn()}
        onDelete={jest.fn(async () => undefined)}
        isDirty={false}
        isSaving={false}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Edit tags' }))

    expect(screen.getByText('company-tags-dialog')).toBeInTheDocument()
  })

  it('renders the object history trigger in the header action cluster', () => {
    renderWithProviders(
      <CompanyDetailHeader
        data={{
          company: {
            id: 'company-1',
            displayName: 'Acme Corp',
            organizationId: 'org-1',
            status: null,
            lifecycleStage: null,
            source: null,
            temperature: null,
            renewalQuarter: null,
          },
          profile: null,
          customFields: {},
          tags: [],
          comments: [],
          activities: [],
          interactions: [],
          deals: [],
          todos: [],
          people: [],
          viewer: null,
        }}
        onTagsChange={jest.fn()}
        tagsSectionControllerRef={{ current: null }}
        onSave={jest.fn()}
        onDelete={jest.fn(async () => undefined)}
        isDirty={false}
        isSaving={false}
      />,
    )

    expect(screen.getByRole('button', { name: 'audit_logs.version_history.title' })).toBeInTheDocument()
  })

  it('renders the send-message trigger in the header action cluster', () => {
    renderWithProviders(
      <CompanyDetailHeader
        actions={<button type="button">Extension action</button>}
        data={{
          company: {
            id: 'company-1',
            displayName: 'Acme Corp',
            organizationId: 'org-1',
            primaryEmail: 'hello@acme.test',
            status: null,
            lifecycleStage: null,
            source: null,
            temperature: null,
            renewalQuarter: null,
          },
          profile: null,
          customFields: {},
          tags: [],
          comments: [],
          activities: [],
          interactions: [],
          deals: [],
          todos: [],
          people: [],
          viewer: null,
        }}
        onTagsChange={jest.fn()}
        tagsSectionControllerRef={{ current: null }}
        onSave={jest.fn()}
        onDelete={jest.fn(async () => undefined)}
        isDirty={false}
        isSaving={false}
      />,
    )

    expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Extension action' }).parentElement).toBe(screen.getByRole('button', { name: 'Send message' }).parentElement)
    expect(mockSendObjectMessageDialog).toHaveBeenCalledWith(expect.objectContaining({
      object: expect.objectContaining({
        entityModule: 'customers',
        entityType: 'company',
        entityId: 'company-1',
      }),
      buttonVariant: 'outline',
      buttonSize: 'icon',
    }))
  })

  it('shows company write controls only when the viewer can manage the company', () => {
    const onDelete = jest.fn(async () => undefined)

    const header = (
      <CompanyDetailHeader
        data={{
          company: {
            id: 'company-1',
            displayName: 'Acme Corp',
            organizationId: 'org-1',
            status: null,
            lifecycleStage: null,
            source: null,
            temperature: null,
            renewalQuarter: null,
          },
          profile: null,
          customFields: {},
          tags: [],
          comments: [],
          activities: [],
          interactions: [],
          deals: [],
          todos: [],
          people: [],
          viewer: null,
        }}
        onTagsChange={jest.fn()}
        tagsSectionControllerRef={{ current: null }}
        onSave={jest.fn()}
        onDelete={onDelete}
        isDirty
        isSaving={false}
      />
    )

    const { rerender } = renderWithProviders(header)

    fireEvent.click(screen.getByRole('button', { name: 'Delete company' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Edit tags' })).toBeEnabled()

    rerender(React.cloneElement(header, { canManageCompany: false }))

    expect(screen.queryByRole('button', { name: 'Delete company' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit tags' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument()
  })

  it('disables delete and save when record access denies editing', () => {
    renderWithProviders(
      <CompanyDetailHeader
        data={{
          company: {
            id: 'company-1',
            displayName: 'Acme Corp',
            organizationId: 'org-1',
            status: null,
            lifecycleStage: null,
            source: null,
            temperature: null,
            renewalQuarter: null,
          },
          profile: null,
          customFields: {},
          tags: [],
          comments: [],
          activities: [],
          interactions: [],
          deals: [],
          todos: [],
          people: [],
          viewer: null,
        }}
        onTagsChange={jest.fn()}
        tagsSectionControllerRef={{ current: null }}
        onSave={jest.fn()}
        onDelete={jest.fn(async () => undefined)}
        isDirty
        isSaving={false}
        canEdit={false}
      />,
    )

    expect(screen.queryByRole('button', { name: 'Delete company' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit tags' })).not.toBeInTheDocument()
  })
})
