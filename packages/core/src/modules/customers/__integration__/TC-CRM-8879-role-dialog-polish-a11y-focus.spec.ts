import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'staff'] }

test.describe('TC-CRM-8879: Role assignment dialog Polish copy, spacing, ARIA, and focus restore', () => {
  test('verifies spacing above empty people box, Polish plural/badge copy, ARIA attributes, and focus restore on Escape', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(token)
    const stamp = Date.now()
    const roleTypeIds: string[] = []
    let companyId: string | null = null
    let userId: string | null = null
    let teamMemberId: string | null = null

    try {
      const rt1Res = await apiRequest(request, 'POST', '/api/customers/dictionaries/person-company-roles', {
        token,
        data: { value: `qa_8879_r1_${stamp}`, label: `QA Rola 1 ${stamp}` },
      })
      expect(rt1Res.status()).toBe(201)
      const rt1Id = expectId((await readJsonSafe<{ id?: string }>(rt1Res))?.id, 'rt1Id')
      roleTypeIds.push(rt1Id)

      const rt2Res = await apiRequest(request, 'POST', '/api/customers/dictionaries/person-company-roles', {
        token,
        data: { value: `qa_8879_r2_${stamp}`, label: `QA Rola 2 ${stamp}` },
      })
      expect(rt2Res.status()).toBe(201)
      const rt2Id = expectId((await readJsonSafe<{ id?: string }>(rt2Res))?.id, 'rt2Id')
      roleTypeIds.push(rt2Id)

      const rt3Res = await apiRequest(request, 'POST', '/api/customers/dictionaries/person-company-roles', {
        token,
        data: { value: `qa_8879_r3_${stamp}`, label: `QA Rola 3 ${stamp}` },
      })
      expect(rt3Res.status()).toBe(201)
      const rt3Id = expectId((await readJsonSafe<{ id?: string }>(rt3Res))?.id, 'rt3Id')
      roleTypeIds.push(rt3Id)

      userId = await createUserFixture(request, token, {
        email: `qa-8879-${stamp}@example.com`,
        password: 'QaValid1!Pass',
        organizationId,
        roles: ['employee'],
        name: `AccountName ${stamp}`,
      })
      const tmRes = await apiRequest(request, 'POST', '/api/staff/team-members', {
        token,
        data: { displayName: `RosterName ${stamp}`, userId },
      })
      expect(tmRes.status()).toBe(201)
      teamMemberId = expectId((await readJsonSafe<{ id?: string }>(tmRes))?.id, 'teamMemberId')

      companyId = await createCompanyFixture(request, token, `QA 8879 Company ${stamp}`)

      // Pre-assign two roles to the same person so the 3rd role tests Polish plural badge & incumbent copy
      for (const roleType of [`qa_8879_r1_${stamp}`, `qa_8879_r2_${stamp}`]) {
        const assignRes = await apiRequest(request, 'POST', `/api/customers/companies/${encodeURIComponent(companyId)}/roles`, {
          token,
          data: { roleType, userId },
        })
        expect(assignRes.status()).toBe(201)
      }

      await login(page, 'admin')
      await page.context().addCookies([
        { name: 'locale', value: 'pl', url: page.url() },
      ])

      await page.goto(`/backend/customers/companies-v2/${encodeURIComponent(companyId)}?tab=people`)

      // Verify positive vertical gap between role cards section and empty People box
      const roleCard = page.getByText(`QA Rola 1 ${stamp}`, { exact: true }).first()
      await expect(roleCard).toBeVisible({ timeout: 20_000 })
      const sections = page.locator('[data-company-empty-people] > div')
      await expect(sections).toHaveCount(2)
      const gap = await sections.evaluateAll(([roles, empty]) =>
        empty.getBoundingClientRect().top - roles.getBoundingClientRect().bottom,
      )
      expect(gap).toBeGreaterThan(0)

      // Open Choose person on role 3 and verify ARIA, Polish plural copy, and focus restore on Escape
      const role3Card = page.getByText(`QA Rola 3 ${stamp}`, { exact: true }).locator("..")
      const triggerButton = role3Card.getByRole('button')
      await triggerButton.focus()
      await triggerButton.click()

      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      const describedBy = await dialog.getAttribute('aria-describedby')
      expect(describedBy).toBeTruthy()
      await expect(dialog).toContainText('Każda rola ma jedną przypisaną osobę.')

      const memberBtn = dialog.getByRole('button', { name: new RegExp(`RosterName ${stamp}`) })
      await expect(memberBtn).toBeVisible({ timeout: 15_000 })
      await expect(memberBtn).toHaveAttribute('aria-pressed', 'false')
      await expect(memberBtn).toContainText('Przypisane role:')
      await expect(memberBtn).not.toContainText('Ma już rolę:')

      await memberBtn.click()
      await expect(memberBtn).toHaveAttribute('aria-pressed', 'true')

      // Escape closes dialog and restores focus to trigger button (not document.body)
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(triggerButton).toBeFocused()

    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
      await deleteStaffEntityIfExists(request, token, '/api/staff/team-members', teamMemberId)
      await deleteUserIfExists(request, token, userId)
      for (const id of roleTypeIds) {
        await apiRequest(request, 'DELETE', `/api/customers/dictionaries/person-company-roles/${encodeURIComponent(id)}`, {
          token,
        }).catch(() => {})
      }
    }
  })
})
