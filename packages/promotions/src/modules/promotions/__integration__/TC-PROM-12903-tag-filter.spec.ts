import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createPromotionFixture, deletePromotionIfExists } from './helpers'

export const integrationMeta = { dependsOnModules: ['auth', 'directory'] }

test('typed promotion tags filter real list rows and removing the chip restores them', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const marker = randomUUID()
  const tag = `tag-${marker}`
  const ids: string[] = []
  try {
    for (const [name, tags] of [[`${marker} selected`, [tag]], [`${marker} other`, [`other-${marker}`]]] as const) {
      const fixture = await createPromotionFixture(request, token, { name, tags: [...tags] })
      ids.push(fixture.id)
    }
    await login(page, 'admin')
    await page.goto('/backend/promotions')
    await page.getByPlaceholder('Search promotions...', { exact: true }).fill(marker)
    await expect(page.getByText(`${marker} selected`, { exact: true })).toBeVisible()
    await expect(page.getByText(`${marker} other`, { exact: true })).toBeVisible()
    await page.getByRole('button', { name: /^Filters/ }).click()
    const input = page.getByRole('group', { name: 'Tags' }).getByRole('textbox')
    await input.fill(tag)
    await input.press('Enter')
    const responsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.request().method() === 'GET' && url.pathname === '/api/promotions' && url.searchParams.get('tags') === tag
    })
    await page.getByRole('button', { name: 'Apply', exact: true }).first().click()
    const response = await responsePromise
    expect(response.status()).toBe(200)
    const filtered = await readJsonSafe<{ items: Array<{ id: string }> }>(await response.text())
    expect(filtered?.items.map((item) => item.id)).toEqual([ids[0]])
    await expect(page.getByText(`${marker} other`, { exact: true })).not.toBeVisible()
    await page.getByRole('button', { name: `Tags: ${tag} ×`, exact: true }).click()
    await expect(page.getByText(`${marker} selected`, { exact: true })).toBeVisible()
    await expect(page.getByText(`${marker} other`, { exact: true })).toBeVisible()
  } finally {
    for (const id of ids.reverse()) await deletePromotionIfExists(request, token, id)
  }
})
