import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const MEMBERS_PATH = '/api/staff/team-members'
const TEAMS_PATH = '/api/staff/teams'

test('TC-STAFF-060: sorting keeps each team header above its members', async ({ page, request }) => {
  test.slow()
  const token = await getAuthToken(request, 'admin')
  const stamp = Date.now()
  const teamIds: string[] = []
  const memberIds: string[] = []

  const create = async (path: string, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', path, { token, data })
    expect(response.status(), `POST ${path} should return 201`).toBe(201)
    return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `POST ${path} should return an id`)
  }

  const alphaTeam = `QA Alpha ${stamp}`
  const betaTeam = `QA Beta ${stamp}`
  const member = (name: string) => `${name} ${stamp}`

  try {
    for (const { team, members } of [
      { team: alphaTeam, members: ['Adam', 'Zoe'] },
      { team: betaTeam, members: ['Bob', 'Yan'] },
    ]) {
      const teamId = await create(TEAMS_PATH, { name: team, isActive: true })
      teamIds.push(teamId)
      for (const name of members) {
        memberIds.push(await create(MEMBERS_PATH, { displayName: member(name), teamId, isActive: true }))
      }
    }

    const names = [alphaTeam, betaTeam, ...['Adam', 'Zoe', 'Bob', 'Yan'].map(member)]
    const displayedNames = async () => {
      const rowTexts = await page.locator('tbody tr').allInnerTexts()
      return rowTexts.map((text) => names.find((name) => text.includes(name)) ?? text)
    }
    const nameHeader = page.getByRole('columnheader', { name: 'Name', exact: true })

    await login(page, 'admin')
    await page.goto(`/backend/staff/team-members?search=${stamp}`, { waitUntil: 'commit' })

    await expect(nameHeader).toHaveAttribute('aria-sort', 'ascending')
    await expect.poll(displayedNames).toEqual([
      alphaTeam, member('Adam'), member('Zoe'), betaTeam, member('Bob'), member('Yan'),
    ])

    await nameHeader.getByRole('button').click()
    await expect(nameHeader).toHaveAttribute('aria-sort', 'descending')
    await expect.poll(displayedNames).toEqual([
      alphaTeam, member('Zoe'), member('Adam'), betaTeam, member('Yan'), member('Bob'),
    ])

    await page.goto(`/backend/staff/team-members?search=${stamp}&teamId=${encodeURIComponent(teamIds[1])}`, { waitUntil: 'commit' })
    await expect.poll(displayedNames).toEqual([betaTeam, member('Bob'), member('Yan')])
  } finally {
    for (const memberId of memberIds) await deleteGeneralEntityIfExists(request, token, MEMBERS_PATH, memberId)
    for (const teamId of teamIds) await deleteGeneralEntityIfExists(request, token, TEAMS_PATH, teamId)
  }
})
