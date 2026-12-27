/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'

const apiCallOrThrowMock = jest.fn(async (..._args: unknown[]) => ({ ok: true, response: new Response(), result: {} }))
const readApiResultOrThrowMock = jest.fn(async (..._args: unknown[]): Promise<unknown> => ({ items: [] }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

const mockChrome: { isReady: boolean; payload: { grantedFeatures?: string[] } | null } = {
  isReady: true,
  payload: { grantedFeatures: [] },
}

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => mockChrome,
}))

import { TagsSection, type TagOption } from '../TagsSection'

const assignedTags: TagOption[] = [
  { id: 'tag-1', label: 'VIP', color: '#f59e0b' },
]

function renderTagsSection(overrides: Partial<React.ComponentProps<typeof TagsSection>> = {}) {
  const props: React.ComponentProps<typeof TagsSection> = {
    entityId: 'person-1',
    tags: assignedTags,
    ...overrides,
  }
  return render(
    <I18nProvider locale="en" dict={{}}>
      <TagsSection {...props} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  mockChrome.isReady = true
  mockChrome.payload = { grantedFeatures: [] }
  apiCallOrThrowMock.mockReset()
  apiCallOrThrowMock.mockResolvedValue({ ok: true, response: new Response(), result: {} })
  readApiResultOrThrowMock.mockReset()
  readApiResultOrThrowMock.mockResolvedValue({
    items: [
      { id: 'tag-1', label: 'VIP', color: '#f59e0b' },
      { id: 'tag-2', label: 'Priority', color: '#10b981' },
    ],
  })
})

describe('customers TagsSection — feature gating', () => {
  test.each([
    { label: 'viewer without activities permissions', ready: true, grants: ['customers.people.view', 'customers.interactions.view'] },
    { label: 'view-only activities permission', ready: true, grants: ['customers.activities.view'] },
    { label: 'manage-only activities permission', ready: true, grants: ['customers.activities.manage'] },
    { label: 'chrome still loading', ready: false, grants: ['customers.activities.*'] },
  ])('renders read-only without calling /api/customers/tags for $label', async ({ ready, grants }) => {
    mockChrome.isReady = ready
    mockChrome.payload = { grantedFeatures: grants }

    const { container } = renderTagsSection()

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByText('VIP')).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('Type to add tags')).not.toBeInTheDocument()
    expect(screen.queryByText('Tags save automatically after each change.')).not.toBeInTheDocument()
    expect(container.querySelector('svg')).toBeNull()
    expect(readApiResultOrThrowMock).not.toHaveBeenCalled()
  })

  it('loads tag options and edits normally when user has both customers.activities.view and customers.activities.manage', async () => {
    mockChrome.isReady = true
    mockChrome.payload = { grantedFeatures: ['customers.activities.view', 'customers.activities.manage'] }

    const onChange = jest.fn()
    renderTagsSection({ onChange })

    const input = await screen.findByPlaceholderText('Type to add tags')
    expect(screen.getByText('Tags save automatically after each change.')).toBeInTheDocument()
    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/tags?pageSize=100',
        undefined,
        expect.objectContaining({ errorMessage: 'Failed to load tags.' }),
      )
    })

    await act(async () => {
      fireEvent.change(input, { target: { value: 'Priority' } })
      fireEvent.keyDown(input, { key: 'Enter' })
    })

    await waitFor(() => {
      expect(apiCallOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/tags/assign',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ tagId: 'tag-2', entityId: 'person-1' }),
        }),
        expect.objectContaining({ errorMessage: 'Failed to assign tag.' }),
      )
    })
    expect(onChange).toHaveBeenCalled()
  })

  it('supports wildcard grants such as customers.activities.* and transitions when chrome becomes ready', async () => {
    mockChrome.isReady = false
    mockChrome.payload = { grantedFeatures: ['customers.activities.*'] }

    const { rerender } = renderTagsSection()
    expect(readApiResultOrThrowMock).not.toHaveBeenCalled()
    expect(screen.queryByPlaceholderText('Type to add tags')).not.toBeInTheDocument()

    mockChrome.isReady = true
    rerender(
      <I18nProvider locale="en" dict={{}}>
        <TagsSection entityId="person-1" tags={assignedTags} />
      </I18nProvider>,
    )

    expect(await screen.findByPlaceholderText('Type to add tags')).toBeInTheDocument()
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(1))
  })

  it('honors explicit canEdit={false} and readOnly={true} overrides even for authorized users', async () => {
    mockChrome.isReady = true
    mockChrome.payload = { grantedFeatures: ['customers.activities.*'] }

    const { rerender } = renderTagsSection({ canEdit: false })
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByPlaceholderText('Type to add tags')).not.toBeInTheDocument()
    expect(readApiResultOrThrowMock).not.toHaveBeenCalled()

    rerender(
      <I18nProvider locale="en" dict={{}}>
        <TagsSection entityId="person-1" tags={assignedTags} readOnly />
      </I18nProvider>,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByPlaceholderText('Type to add tags')).not.toBeInTheDocument()
    expect(readApiResultOrThrowMock).not.toHaveBeenCalled()
  })
})
