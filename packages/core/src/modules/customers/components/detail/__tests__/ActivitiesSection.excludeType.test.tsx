/**
 * @jest-environment jsdom
 *
 * Guards issue #4372: the profile activity timeline hides tasks by default,
 * but the hidden type must be configurable — `excludeInteractionType` prop
 * overrides it and `null` disables the exclusion entirely.
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ActivitiesSection } from '../ActivitiesSection'

let mockCanDeleteActivity = true

jest.mock('../hooks/useActivityDeleteAccess', () => ({
  useActivityDeleteAccess: () => () => mockCanDeleteActivity,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

const requestedUrls: string[] = []
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: async (url: string) => {
    requestedUrls.push(url)
    return { items: [] }
  },
  apiCallOrThrow: async () => ({}),
}))

function renderSection(excludeInteractionType?: string | null) {
  return render(
    <ActivitiesSection
      entityId="entity-1"
      useCanonicalInteractions
      addActionLabel="Add"
      emptyState={{ title: 'No activities', actionLabel: 'Add' }}
      {...(excludeInteractionType !== undefined ? { excludeInteractionType } : {})}
      runGuardedMutation={(operation) => operation()}
    />,
  )
}

async function interactionsRequest(): Promise<URLSearchParams> {
  await waitFor(() => {
    expect(requestedUrls.some((url) => url.startsWith('/api/customers/interactions?'))).toBe(true)
  })
  const url = requestedUrls.find((entry) => entry.startsWith('/api/customers/interactions?')) as string
  return new URLSearchParams(url.split('?')[1])
}

describe('ActivitiesSection excludeInteractionType', () => {
  beforeEach(() => {
    requestedUrls.length = 0
  })

  it('hides tasks by default', async () => {
    renderSection()
    const params = await interactionsRequest()
    expect(params.get('excludeInteractionType')).toBe('task')
  })

  it('hides the configured type instead when overridden', async () => {
    renderSection('note')
    const params = await interactionsRequest()
    expect(params.get('excludeInteractionType')).toBe('note')
  })

  it.each([null, ''])('disables exclusion when the prop is %p', async (excludeInteractionType) => {
    renderSection(excludeInteractionType)
    const params = await interactionsRequest()
    expect(params.has('excludeInteractionType')).toBe(false)
  })

  it('lifts the exclusion while the configured type filter is active', async () => {
    renderSection('note')
    expect((await interactionsRequest()).get('excludeInteractionType')).toBe('note')
    const chip = screen.getByRole('button', { name: /^note$/i })

    requestedUrls.length = 0
    fireEvent.click(chip)
    const filteredParams = await interactionsRequest()
    expect(filteredParams.get('type')).toBe('note')
    expect(filteredParams.has('excludeInteractionType')).toBe(false)

    requestedUrls.length = 0
    fireEvent.click(chip)
    const resetParams = await interactionsRequest()
    expect(resetParams.has('type')).toBe(false)
    expect(resetParams.get('excludeInteractionType')).toBe('note')
  })
})
