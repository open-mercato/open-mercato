/**
 * @jest-environment jsdom
 */
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import enDict from '../../../i18n/en.json'
import plDict from '../../../i18n/pl.json'
import { ActivityCard } from '../ActivityCard'
import type { InteractionSummary } from '../types'

// The email-card actions are exercised by their own/integration tests; stub them
// here so ActivityCard's unit tests don't need a Next router / mutation provider.
jest.mock('../EmailCardActions', () => ({
  EmailCardActions: () => null,
}))

function createActivity(overrides: Partial<InteractionSummary> = {}): InteractionSummary {
  return {
    id: 'activity-1',
    interactionType: 'call',
    title: 'Discovery call',
    body: 'Discussed roadmap, pricing, and next steps for rollout.',
    status: 'done',
    scheduledAt: null,
    occurredAt: '2026-04-10T09:30:00.000Z',
    priority: null,
    authorUserId: 'user-1',
    ownerUserId: null,
    appearanceIcon: null,
    appearanceColor: null,
    source: 'manual',
    entityId: 'company-1',
    dealId: null,
    organizationId: null,
    tenantId: null,
    authorName: 'Jane Doe',
    authorEmail: 'jane@example.com',
    dealTitle: null,
    customValues: null,
    createdAt: '2026-04-10T09:30:00.000Z',
    updatedAt: '2026-04-10T09:30:00.000Z',
    duration: 32,
    location: 'Remote',
    participants: [{ userId: 'participant-1', name: 'Sarah Mitchell', status: 'accepted' }],
    ...overrides,
  }
}

it('formats the card date and time using the app locale', () => {
  const localTimestamp = new Date(2036, 10, 10, 16, 5).toISOString()
  const activity = createActivity({ occurredAt: localTimestamp })
  renderWithProviders(<ActivityCard activity={activity} />, { locale: 'pl', dict: plDict })

  expect(screen.getByText('10 lis')).toBeInTheDocument()
  expect(screen.getByText('16:05')).toBeInTheDocument()
})

describe('ActivityCard', () => {
  it('renders call details, AI actions, and participant direction', () => {
    renderWithProviders(<ActivityCard activity={createActivity()} />)

    expect(screen.getByText('Discovery call (32 min)')).toBeInTheDocument()
    expect(screen.getByText('Remote')).toBeInTheDocument()
    expect(screen.getByText('Discussed roadmap, pricing, and next steps for rollout.')).toBeInTheDocument()
    expect(screen.getByText('Jane Doe')).toBeInTheDocument()
    expect(screen.getByText('with')).toBeInTheDocument()
    expect(screen.getByText('Sarah Mitchell')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Summarize/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Action items/i })).toBeDisabled()
  })

  it('uses email recipient wording for email activities', () => {
    renderWithProviders(
      <ActivityCard
        activity={createActivity({
          id: 'activity-2',
          interactionType: 'email',
          title: 'Proposal follow-up',
          duration: null,
          participants: [{ userId: 'participant-2', email: 'buyer@example.com' }],
        })}
      />,
    )

    expect(screen.getByText('to')).toBeInTheDocument()
    expect(screen.getByText('buyer@example.com')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Show email/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Sentiment/i })).toBeDisabled()
  })

  it.each(['planned', 'in_progress', 'waiting', 'follow_up_custom'])(
    'shows the Mark done affordance for open status %s',
    (status) => {
      renderWithProviders(<ActivityCard activity={createActivity({ status })} />)
      expect(screen.getByRole('button', { name: /Mark done/i })).toBeInTheDocument()
    },
  )

  it.each(['done', 'canceled'])('hides the Mark done affordance for terminal status %s', (status) => {
    renderWithProviders(<ActivityCard activity={createActivity({ status })} />)
    expect(screen.queryByRole('button', { name: /Mark done/i })).not.toBeInTheDocument()
  })

  it('hides the delete menu item when no onDelete handler is supplied', async () => {
    renderWithProviders(<ActivityCard activity={createActivity()} onOpen={jest.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open actions' }))

    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /Delete activity/i })).not.toBeInTheDocument()
  })

  it('deletes through the overflow menu and forwards the activity without opening the card', async () => {
    const onDelete = jest.fn()
    const onOpen = jest.fn()
    const activity = createActivity()
    renderWithProviders(<ActivityCard activity={activity} onOpen={onOpen} onDelete={onDelete} />)

    expect(screen.queryByRole('button', { name: /Delete activity/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Delete activity/i }))

    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(activity))
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('opens the edit dialog from the overflow menu Edit item', async () => {
    const onOpen = jest.fn()
    const activity = createActivity()
    renderWithProviders(<ActivityCard activity={activity} onOpen={onOpen} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))

    expect(onOpen).toHaveBeenCalledWith(activity)
  })

  it.each([
    { locale: 'en', dict: enDict as Record<string, string>, label: 'Canceled' },
    { locale: 'pl', dict: plDict as Record<string, string>, label: 'Anulowana' },
  ])('labels a canceled activity and strikes its title through ($locale)', ({ locale, dict, label }) => {
    renderWithProviders(<ActivityCard activity={createActivity({ status: 'canceled' })} />, { locale, dict })

    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Discovery call (32 min)' })).toHaveClass('line-through')
  })

  it.each(['planned', 'done', 'completed'])('does not show the canceled label for status %s', (status) => {
    renderWithProviders(<ActivityCard activity={createActivity({ status })} />)

    expect(screen.queryByText('Canceled')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Discovery call (32 min)' })).not.toHaveClass('line-through')
  })
})

it.each([
  { locale: 'en', dict: enDict, label: 'Unknown date' },
  { locale: 'pl', dict: plDict, label: 'Nieznana data' },
])('ActivityCard preserves unknown dates ($locale)', ({ locale, dict, label }) => {
  const activity = createActivity({ occurredAt: null, scheduledAt: null, createdAt: '2035-01-01T12:34:00.000Z' })
  renderWithProviders(<ActivityCard activity={activity} />, { locale, dict })
  expect(screen.getByText(label)).toBeInTheDocument()
  expect(screen.queryByText('2035')).not.toBeInTheDocument()
  expect(screen.queryByText(/12:34/)).not.toBeInTheDocument()
})
