/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { TagsSection, type TagOption, type TagsSectionLabels } from '../TagsSection'

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

const labels: TagsSectionLabels = {
  loading: 'Loading tags…',
  placeholder: 'Type to add tags',
  empty: 'No tags assigned.',
  loadError: 'Failed to load tags.',
  createError: 'Failed to create tag.',
  updateError: 'Failed to update tags.',
  labelRequired: 'Tag name is required.',
  saveShortcut: 'Save',
  cancelShortcut: 'Cancel',
  edit: 'Edit',
  cancel: 'Cancel',
  success: 'Tags updated.',
  saving: 'Saving…',
  autoSaveHint: 'Tags save automatically after each change.',
}

const sampleTags: TagOption[] = [
  { id: 'tag-1', label: 'VIP', color: '#f59e0b' },
  { id: 'tag-2', label: 'Enterprise', color: null },
]

function buildProps(overrides: Partial<React.ComponentProps<typeof TagsSection>> = {}): React.ComponentProps<typeof TagsSection> {
  return {
    title: 'Tags',
    tags: sampleTags,
    loadOptions: jest.fn(async () => sampleTags),
    createTag: jest.fn(async (label: string) => ({ id: `id-${label}`, label })),
    onSave: jest.fn(async () => {}),
    labels,
    ...overrides,
  }
}

function renderWithI18n(props: React.ComponentProps<typeof TagsSection>) {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <TagsSection {...props} />
    </I18nProvider>,
  )
}

describe('TagsSection — canEdit and autoSave gating', () => {
  it('stays read-only in autoSave mode when canEdit is false without calling loadOptions or showing edit affordances', async () => {
    const props = buildProps({ autoSave: true, canEdit: false })
    const { container } = renderWithI18n(props)

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByText('VIP')).toBeInTheDocument()
    expect(screen.getByText('Enterprise')).toBeInTheDocument()
    expect(screen.queryByPlaceholderText(labels.placeholder)).not.toBeInTheDocument()
    expect(screen.queryByText(labels.autoSaveHint!)).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(container.querySelector('svg')).toBeNull()
    expect(props.loadOptions).not.toHaveBeenCalled()
  })

  it('transitions cleanly from read-only to autoSave editing when canEdit flips from false to true', async () => {
    const loadOptions = jest.fn(async () => [
      ...sampleTags,
      { id: 'tag-3', label: 'Priority', color: null },
    ])
    const baseProps = buildProps({ autoSave: true, canEdit: false, loadOptions })
    const { rerender } = renderWithI18n(baseProps)

    expect(screen.queryByPlaceholderText(labels.placeholder)).not.toBeInTheDocument()
    expect(loadOptions).not.toHaveBeenCalled()

    rerender(
      <I18nProvider locale="en" dict={{}}>
        <TagsSection {...baseProps} canEdit />
      </I18nProvider>,
    )

    expect(await screen.findByPlaceholderText(labels.placeholder)).toBeInTheDocument()
    expect(screen.getByText(labels.autoSaveHint!)).toBeInTheDocument()
    await waitFor(() => expect(loadOptions).toHaveBeenCalledTimes(1))
  })

  it('exits edit mode when canEdit flips from true to false in autoSave mode and re-initializes if re-enabled', async () => {
    const loadOptions = jest.fn(async () => sampleTags)
    const baseProps = buildProps({ autoSave: true, canEdit: true, loadOptions })
    const { container, rerender } = renderWithI18n(baseProps)

    expect(await screen.findByPlaceholderText(labels.placeholder)).toBeInTheDocument()
    await waitFor(() => expect(loadOptions).toHaveBeenCalledTimes(1))

    rerender(
      <I18nProvider locale="en" dict={{}}>
        <TagsSection {...baseProps} canEdit={false} />
      </I18nProvider>,
    )

    await waitFor(() => {
      expect(screen.queryByPlaceholderText(labels.placeholder)).not.toBeInTheDocument()
    })
    expect(screen.queryByText(labels.autoSaveHint!)).not.toBeInTheDocument()
    expect(container.querySelector('svg')).toBeNull()
    expect(loadOptions).toHaveBeenCalledTimes(1)

    rerender(
      <I18nProvider locale="en" dict={{}}>
        <TagsSection {...baseProps} canEdit />
      </I18nProvider>,
    )

    expect(await screen.findByPlaceholderText(labels.placeholder)).toBeInTheDocument()
    await waitFor(() => expect(loadOptions).toHaveBeenCalledTimes(2))
  })

  it('hides the hover pencil icon in non-autoSave mode when interaction is disabled', () => {
    const props = buildProps({ autoSave: false, canEdit: false })
    const { container } = renderWithI18n(props)

    const readOnlyBox = screen.getByText('VIP').closest('div.relative')
    expect(readOnlyBox).not.toBeNull()
    expect(readOnlyBox?.getAttribute('role')).toBeNull()
    expect(readOnlyBox?.querySelector('svg')).toBeNull()

    fireEvent.click(readOnlyBox!)
    expect(screen.queryByPlaceholderText(labels.placeholder)).not.toBeInTheDocument()
    expect(props.loadOptions).not.toHaveBeenCalled()
    expect(container.querySelector('button[disabled]')).not.toBeNull()
  })
})
