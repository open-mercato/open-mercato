import { expect, test, type Page } from '@playwright/test'
import {
  configureTeams,
  createTeamsSandbox,
  installBot,
  loginSandboxUser,
  readMe,
} from './fixtures'

async function openTeamsDialog(page: Page) {
  await page.goto('/backend/profile/communication-channels', { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Connect channel' }).click()
  await page.getByRole('button', { name: 'Connect Microsoft Teams' }).click()
  return page.getByRole('dialog')
}

test.describe('TC-CHANNEL-TEAMS-008: UI paths', () => {
  test('profile dialog, integration setup panel and the preference matrix column', async ({ page, request }) => {
    test.setTimeout(240_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-008a')
    try {
      await configureTeams(request, sandbox)
      await loginSandboxUser(page, sandbox)

      const dialog = await openTeamsDialog(page)
      await expect(dialog.getByTestId('teams-connection-none')).toBeVisible()

      await page.goto('/backend/integrations/channel_teams', { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('teams-setup')).toBeVisible()
      await expect(page.getByTestId('teams-setup-endpoint')).toHaveValue(`https://om.example.test${sandbox.botPath}`)
      await expect(page.getByTestId('teams-setup-links-active')).toHaveText('0')

      await page.goto('/backend/profile/notification-preferences', { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('columnheader', { name: /Microsoft Teams/ })).toBeVisible()
      await expect(page.getByRole('switch', { name: /Microsoft Teams \(This channel is turned off/ }).first()).toBeDisabled()
    } finally {
      await sandbox.dispose()
    }
  })

  test('confirm page links the account, then send test and disconnect', async ({ page, request }) => {
    test.setTimeout(240_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-008b')
    try {
      await configureTeams(request, sandbox)
      const { chat, linkToken } = await installBot(request, sandbox)
      await loginSandboxUser(page, sandbox)

      await page.goto(`/backend/channel_teams/connect?token=${linkToken}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('teams-link-display-name')).toHaveText(chat.userName)
      await page.getByRole('button', { name: 'Confirm connection' }).click()
      await expect(page.getByTestId('teams-link-success')).toBeVisible()

      const dialog = await openTeamsDialog(page)
      await expect(page.getByTestId('teams-connection-active')).toBeVisible()
      await dialog.getByRole('button', { name: 'Send test' }).click()
      await expect(page.getByText('Test message sent. Check your Teams chat.')).toBeVisible()

      await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
      await expect(page.getByText('Disconnect Microsoft Teams?')).toBeVisible()
      await page.getByRole('button', { name: 'Disconnect', exact: true }).last().click()
      await expect(page.getByTestId('teams-connection-none')).toBeVisible()
      expect(await readMe(request, sandbox.token)).toMatchObject({ status: 'none' })
    } finally {
      await sandbox.dispose()
    }
  })
})
