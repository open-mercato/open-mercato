/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import StaffTeamMembersPage from '../page'

const readApiResultOrThrowMock = jest.fn()
let mockSearch = ''

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend/staff/team-members',
  useSearchParams: () => new URLSearchParams(mockSearch),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  apiCall: async () => ({ ok: true, result: { items: [] } }),
}))

type MemberSeed = {
  displayName: string
  teamId?: string
  team: string | null
  email: string
  role: string
  tag: string
  isActive: boolean
  updatedAt: string
}

const memberSeeds: MemberSeed[] = [
  { displayName: 'Zoe', team: 'Alpha', email: 'a@example.com', role: 'Lead', tag: 'south', isActive: true, updatedAt: '2026-01-01T00:00:00.000Z' },
  { displayName: 'Bob', team: 'Alpha', email: 'z@example.com', role: 'Analyst', tag: 'north', isActive: false, updatedAt: '2026-03-01T00:00:00.000Z' },
  { displayName: 'Yan', team: 'Beta', email: 'b@example.com', role: 'Writer', tag: 'west', isActive: true, updatedAt: '2026-02-01T00:00:00.000Z' },
  { displayName: 'Adam', team: 'Beta', email: 'y@example.com', role: 'Buyer', tag: 'east', isActive: false, updatedAt: '2026-04-01T00:00:00.000Z' },
  { displayName: 'Mia', team: null, email: 'm@example.com', role: 'Tester', tag: 'mid', isActive: true, updatedAt: '2026-05-01T00:00:00.000Z' },
]

function mockMembers(seeds: MemberSeed[]) {
  readApiResultOrThrowMock.mockResolvedValue({
    items: seeds.map((seed) => ({
      id: `member-${seed.displayName}`,
      displayName: seed.displayName,
      teamId: seed.teamId ?? (seed.team ? `team-${seed.team}` : null),
      team: seed.team ? { name: seed.team } : null,
      user: { email: seed.email },
      roleNames: [seed.role],
      tags: [seed.tag],
      isActive: seed.isActive,
      updatedAt: seed.updatedAt,
    })),
    total: seeds.length,
    totalPages: 1,
  })
}

const rowNames = ['Alpha', 'Beta', 'Unassigned team', ...memberSeeds.map((seed) => seed.displayName)]

function displayedRows(): string[] {
  return screen.getAllByRole('row').flatMap((row) => {
    const name = rowNames.find((candidate) => within(row).queryByText(candidate))
    return name ? [name] : []
  })
}

async function renderPage() {
  await act(async () => {
    renderWithProviders(<StaffTeamMembersPage />)
  })
  await screen.findByText('Zoe')
}

async function sortBy(header: string, direction: 'ascending' | 'descending') {
  const columnHeader = () => screen.getByRole('columnheader', { name: new RegExp(`^${header}`) })
  for (let clicks = 0; clicks < 3 && columnHeader().getAttribute('aria-sort') !== direction; clicks += 1) {
    await act(async () => {
      fireEvent.click(within(columnHeader()).getByRole('button', { name: new RegExp(`^${header}`) }))
    })
  }
  expect(columnHeader()).toHaveAttribute('aria-sort', direction)
}

describe('team members grouped sorting', () => {
  beforeEach(() => {
    mockSearch = ''
    readApiResultOrThrowMock.mockReset()
    mockMembers(memberSeeds)
  })

  const zoeAndYanFirst = ['Alpha', 'Zoe', 'Bob', 'Beta', 'Yan', 'Adam', 'Unassigned team', 'Mia']
  const bobAndAdamFirst = ['Alpha', 'Bob', 'Zoe', 'Beta', 'Adam', 'Yan', 'Unassigned team', 'Mia']

  it.each([
    { header: 'Name', ascending: bobAndAdamFirst, descending: zoeAndYanFirst },
    { header: 'User', ascending: zoeAndYanFirst, descending: bobAndAdamFirst },
    { header: 'Roles', ascending: bobAndAdamFirst, descending: zoeAndYanFirst },
    { header: 'Tags', ascending: bobAndAdamFirst, descending: zoeAndYanFirst },
    { header: 'Active', ascending: bobAndAdamFirst, descending: zoeAndYanFirst },
    { header: 'Updated', ascending: zoeAndYanFirst, descending: bobAndAdamFirst },
  ])('keeps each team above its members when sorting by $header', async ({ header, ascending, descending }) => {
    await renderPage()

    await sortBy(header, 'ascending')
    await waitFor(() => expect(displayedRows()).toEqual(ascending))

    await sortBy(header, 'descending')
    await waitFor(() => expect(displayedRows()).toEqual(descending))
  })

  it('keeps the team first when the list is filtered to one team', async () => {
    mockSearch = 'teamId=team-Alpha'
    mockMembers(memberSeeds.filter((seed) => seed.team === 'Alpha'))
    await renderPage()
    expect(readApiResultOrThrowMock.mock.calls[0][0]).toContain('teamId=team-Alpha')

    await sortBy('Name', 'ascending')
    await waitFor(() => expect(displayedRows()).toEqual(['Alpha', 'Bob', 'Zoe']))

    await sortBy('Name', 'descending')
    await waitFor(() => expect(displayedRows()).toEqual(['Alpha', 'Zoe', 'Bob']))
  })

  it('keeps two teams with the same name apart', async () => {
    mockMembers(memberSeeds.map((seed) => seed.team === 'Beta' ? { ...seed, team: 'Alpha', teamId: 'team-Beta' } : seed))
    await renderPage()

    await sortBy('Name', 'ascending')
    await waitFor(() => expect(displayedRows()).toEqual(['Alpha', 'Bob', 'Zoe', 'Alpha', 'Adam', 'Yan', 'Unassigned team', 'Mia']))

    await sortBy('Name', 'descending')
    await waitFor(() => expect(displayedRows()).toEqual(['Alpha', 'Zoe', 'Bob', 'Alpha', 'Yan', 'Adam', 'Unassigned team', 'Mia']))
  })
})
