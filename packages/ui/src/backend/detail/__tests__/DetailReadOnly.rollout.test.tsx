/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import {
  ActivitiesSection,
  AddressesSection,
  AttachmentDeleteDialog,
  AttachmentsSection,
  DetailFieldsSection,
  DetailReadOnly,
  InlineTextEditor,
  NotesSection,
  TagsSection,
  useDetailReadOnly,
  type ActivitiesDataAdapter,
  type ActivitySummary,
  type AddressDataAdapter,
  type AddressSummary,
  type CommentSummary,
} from '../index'
import { DocumentStructurePanel } from '../DocumentStructurePanel'
import { AttachmentAssignmentsEditor } from '../AttachmentMetadataDialog'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/customers/people/1',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const apiCallMock = apiCall as jest.MockedFunction<typeof apiCall>

const sampleActivity: ActivitySummary = {
  id: 'act-1',
  activityType: 'call',
  subject: 'Discovery call',
  body: 'Discussed requirements',
  occurredAt: '2026-12-20T10:00:00.000Z',
  createdAt: '2026-12-20T10:00:00.000Z',
  dealId: 'deal-1',
  dealTitle: 'Acme Expansion',
}

const sampleNote: CommentSummary = {
  id: 'note-1',
  body: 'Customer prefers email',
  createdAt: '2026-12-20T10:00:00.000Z',
  authorName: 'Alice',
}

const sampleAddress: AddressSummary = {
  id: 'addr-1',
  name: 'HQ',
  addressLine1: '100 Main St',
  city: 'Warsaw',
  country: 'PL',
  isPrimary: true,
}

const activityTypeLabels = {
  placeholder: 'Select type',
  addLabel: 'Add type',
  addPrompt: 'Add',
  dialogTitle: 'Add type',
  valueLabel: 'Value',
  valuePlaceholder: 'Value',
  labelLabel: 'Label',
  labelPlaceholder: 'Label',
  emptyError: 'Required',
  cancelLabel: 'Cancel',
  saveLabel: 'Save',
  errorLoad: 'Error',
  errorSave: 'Error',
  loadingLabel: 'Loading',
  manageTitle: 'Manage',
}

function createActivityAdapter(items: ActivitySummary[] = [sampleActivity]): ActivitiesDataAdapter {
  return {
    list: jest.fn(async () => items),
    create: jest.fn(async () => {}),
    update: jest.fn(async () => {}),
    delete: jest.fn(async () => {}),
  }
}

function createAddressAdapter(items: AddressSummary[] = [sampleAddress]): AddressDataAdapter {
  return {
    list: jest.fn(async () => items),
    create: jest.fn(async () => ({ id: 'addr-2' })),
    update: jest.fn(async () => {}),
    delete: jest.fn(async () => {}),
  }
}

function ReadOnlyProbe() {
  return <span data-testid="ro-probe">{String(useDetailReadOnly())}</span>
}

describe('Shared detail sections — DetailReadOnly rollout', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('exports DetailReadOnly from detail/index and enforces monotonic nesting', () => {
    renderWithProviders(
      <DetailReadOnly readOnly>
        <DetailReadOnly readOnly={false}>
          <ReadOnlyProbe />
        </DetailReadOnly>
      </DetailReadOnly>,
      { dict: {} },
    )
    expect(screen.getByTestId('ro-probe')).toHaveTextContent('true')
  })

  it('enforces readOnly prop and DetailReadOnly on InlineTextEditor (including renderActions) and DetailFieldsSection', () => {
    const onSave = jest.fn(async () => {})
    const { rerender } = renderWithProviders(
      <DetailFieldsSection
        readOnly
        fields={[
          {
            key: 'email',
            kind: 'text',
            label: 'Primary email',
            value: 'alice@example.com',
            emptyLabel: 'None',
            onSave,
          },
          {
            key: 'custom',
            kind: 'custom',
            label: 'Custom',
            emptyLabel: 'None',
            render: () => (
              <InlineTextEditor
                label="Custom code"
                value="ABC-1"
                emptyLabel="None"
                onSave={onSave}
                renderActions={<button type="button">Generate</button>}
              />
            ),
          },
        ]}
      />,
      { dict: {} },
    )

    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull()
    fireEvent.click(screen.getByText('alice@example.com'))
    expect(screen.queryByRole('textbox')).toBeNull()

    rerender(
      <DetailFieldsSection
        readOnly={false}
        fields={[
          {
            key: 'email',
            kind: 'text',
            label: 'Primary email',
            value: 'alice@example.com',
            emptyLabel: 'None',
            onSave,
          },
          {
            key: 'custom',
            kind: 'custom',
            label: 'Custom',
            emptyLabel: 'None',
            render: () => (
              <InlineTextEditor
                label="Custom code"
                value="ABC-1"
                emptyLabel="None"
                onSave={onSave}
                renderActions={<button type="button">Generate</button>}
              />
            ),
          },
        ]}
      />,
    )

    expect(screen.getAllByRole('button', { name: 'Edit' }).length).toBe(2)
    expect(screen.getByRole('button', { name: 'Generate' })).toBeInTheDocument()
  })

  it('enforces DetailReadOnly on shared ActivitiesSection and keeps editable mode working', async () => {
    const onActionChange = jest.fn()
    const { rerender } = renderWithProviders(
      <DetailReadOnly readOnly>
        <ActivitiesSection
          entityId="ent-1"
          addActionLabel="Log activity"
          emptyState={{ title: 'No activities', actionLabel: 'Log activity' }}
          onActionChange={onActionChange}
          dataAdapter={createActivityAdapter()}
          activityTypeLabels={activityTypeLabels}
          loadActivityOptions={jest.fn(async () => [])}
        />
      </DetailReadOnly>,
      { dict: {} },
    )

    expect(await screen.findByText('Discovery call')).toBeInTheDocument()
    await waitFor(() => {
      expect(onActionChange).toHaveBeenLastCalledWith(null)
    })
    expect(screen.queryByRole('button', { name: 'Edit activity' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete activity' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Acme Expansion' })).toBeInTheDocument()

    fireEvent.click(screen.getByText('Discovery call'))
    expect(screen.queryByRole('dialog')).toBeNull()

    rerender(
      <DetailReadOnly readOnly={false}>
        <ActivitiesSection
          entityId="ent-1"
          addActionLabel="Log activity"
          emptyState={{ title: 'No activities', actionLabel: 'Log activity' }}
          onActionChange={onActionChange}
          dataAdapter={createActivityAdapter()}
          activityTypeLabels={activityTypeLabels}
          loadActivityOptions={jest.fn(async () => [])}
        />
      </DetailReadOnly>,
    )

    expect(await screen.findByRole('button', { name: 'Edit activity' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete activity' })).toBeInTheDocument()
    await waitFor(() => {
      expect(onActionChange).toHaveBeenLastCalledWith(expect.objectContaining({ onClick: expect.any(Function) }))
    })
  })

  it('hides empty-state create action in ActivitiesSection when readOnly is true', async () => {
    renderWithProviders(
      <ActivitiesSection
        entityId="ent-1"
        readOnly
        addActionLabel="Log activity"
        emptyState={{ title: 'No activities yet', actionLabel: 'Create activity' }}
        dataAdapter={createActivityAdapter([])}
        activityTypeLabels={activityTypeLabels}
        loadActivityOptions={jest.fn(async () => [])}
      />,
      { dict: {} },
    )

    expect(await screen.findByText('No activities yet')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create activity' })).toBeNull()
  })

  it('enforces DetailReadOnly on NotesSection, TagsSection, and AddressesSection', async () => {
    const notesAction = jest.fn()
    const addressesAction = jest.fn()
    const tagsLoad = jest.fn(async () => [])

    renderWithProviders(
      <DetailReadOnly readOnly>
        <NotesSection
          entityId="ent-1"
          emptyLabel="None"
          addActionLabel="Add note"
          emptyState={{ title: 'No notes', actionLabel: 'Add note' }}
          onActionChange={notesAction}
          dataAdapter={{
            list: jest.fn(async () => [sampleNote]),
            create: jest.fn(async () => ({ id: 'note-2' })),
            update: jest.fn(async () => {}),
            delete: jest.fn(async () => {}),
          }}
        />
        <TagsSection
          title="Tags"
          tags={[{ id: 't1', label: 'VIP' }]}
          loadOptions={tagsLoad}
          createTag={jest.fn(async (label) => ({ id: label, label }))}
          onSave={jest.fn(async () => {})}
          labels={{
            loading: 'Loading',
            placeholder: 'Add tags',
            empty: 'Empty',
            loadError: 'Err',
            createError: 'Err',
            updateError: 'Err',
            labelRequired: 'Req',
            saveShortcut: 'Save',
            cancelShortcut: 'Cancel',
          }}
        />
        <AddressesSection
          entityId="ent-1"
          emptyLabel="No addresses"
          addActionLabel="Add address"
          emptyState={{ title: 'No addresses', actionLabel: 'Add address' }}
          onActionChange={addressesAction}
          dataAdapter={createAddressAdapter()}
        />
      </DetailReadOnly>,
      { dict: {} },
    )

    expect(await screen.findByText('Customer prefers email')).toBeInTheDocument()
    expect(await screen.findByText('HQ')).toBeInTheDocument()
    expect(screen.getByText('VIP')).toBeInTheDocument()

    await waitFor(() => {
      expect(notesAction).toHaveBeenLastCalledWith(null)
      expect(addressesAction).toHaveBeenLastCalledWith(null)
    })

    expect(screen.queryByRole('button', { name: 'Add note' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit address' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete address' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(tagsLoad).not.toHaveBeenCalled()
  })

  it('enforces DetailReadOnly on AttachmentsSection, AttachmentAssignmentsEditor, AttachmentDeleteDialog, and DocumentStructurePanel', async () => {
    apiCallMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/attachments?')) {
        return {
          ok: true,
          status: 200,
          result: {
            items: [
              {
                id: 'att-1',
                fileName: 'contract.pdf',
                fileSize: 2048,
                mimeType: 'application/pdf',
                partitionCode: 'private',
                url: '/api/attachments/file/att-1',
              },
            ],
            page: 1,
          },
        } as never
      }
      if (url.startsWith('/api/attachments/structure/')) {
        return {
          ok: true,
          status: 200,
          result: {
            extraction: { id: 'ext-1', status: 'completed', pageCount: 2, sectionCount: 1 },
            outline: [],
          },
        } as never
      }
      return { ok: true, status: 200, result: {} } as never
    })

    const onDeleteConfirm = jest.fn()

    renderWithProviders(
      <DetailReadOnly readOnly>
        <AttachmentsSection entityId="customers:customer_entity" recordId="ent-1" />
        <AttachmentAssignmentsEditor
          value={[{ type: 'customers.person', id: 'p-1', label: 'Alice' }]}
          onChange={jest.fn()}
          labels={{
            title: 'Assignments',
            description: 'Linked records',
            type: 'Type',
            id: 'Record ID',
            href: 'Link',
            label: 'Label',
            add: 'Add assignment',
            remove: 'Remove',
          }}
        />
        <AttachmentDeleteDialog
          open
          onOpenChange={jest.fn()}
          fileName="contract.pdf"
          onConfirm={onDeleteConfirm}
        />
        <DocumentStructurePanel attachmentId="att-1" canManage />
      </DetailReadOnly>,
      { dict: {} },
    )

    const downloadLink = await screen.findByRole('link', { name: 'contract.pdf' })
    expect(downloadLink).toHaveAttribute('href', expect.stringContaining('att-1'))
    expect(screen.queryByRole('button', { name: 'Choose files' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete attachment' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add assignment' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()

    expect(await screen.findByTestId('document-structure-panel')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Re-extract' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Extract structure' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()
  })
})
