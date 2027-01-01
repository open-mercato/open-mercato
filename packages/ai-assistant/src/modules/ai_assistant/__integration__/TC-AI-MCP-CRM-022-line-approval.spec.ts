import { test as base, expect } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, deleteRoleIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deletePendingActionInDb, resolveIntegrationMcpMutationMode } from './helpers/aiAssistantFixtures'
import { deleteSessionKeysInDb, issueSessionToken, startMcpHttpServer, type McpHttpServerHandle } from './helpers/mcpHttpServer'
import {
  ACTIONS_PATH, APPROVER_FEATURES, PENDING_ACTIONS_PAGE, REQUESTER_FEATURES,
  createScopedUser, createServerApiKey, deleteDeal, deleteScopedUser, loginAsScopedUser, readPendingAction,
  uniqueStamp, type ScopedUserFixture,
} from './helpers/mcpFixtures'

export const integrationMeta = {
  description: 'Review localized deal amounts from HTTP MCP and refuse a stale second proposal',
  dependsOnModules: ['customers', 'api_keys'],
}

const previewFields = {
  en: ['Name', 'Quantity', 'Unit price', '12.3 EUR', 'Deal value source', 'Calculated from lines', 'Line item action', 'Create'],
  pl: ['Nazwa', 'Ilość', 'Cena jednostkowa', '12,3 EUR', 'Źródło wartości szansy sprzedaży', 'Obliczona z pozycji', 'Działanie na pozycji', 'Utworzenie'],
} as const

// Bootstrap the real CLI outside the browser scenario's default timeout.
const test = base.extend<{ mcp: { admin: string; server: McpHttpServerHandle; secret: string } }>({
  mcp: [async ({ request }, use, testInfo) => {
    testInfo.skip(resolveIntegrationMcpMutationMode() !== 'approval', 'requires approval mode')
    const admin = await getAuthToken(request, 'admin')
    const roleId = await createRoleFixture(request, admin, { name: `MCP price ${uniqueStamp()}` })
    let keyId: string | null = null
    try {
      await setRoleAclFeatures(request, admin, { roleId, features: REQUESTER_FEATURES, organizations: null })
      const key = await createServerApiKey(request, admin, roleId)
      keyId = key.id
      const server = await startMcpHttpServer(key.secret, { mutationMode: 'approval', useRequestLanguage: true })
      try {
        await use({ admin, server, secret: key.secret })
      } finally {
        await server.stop()
      }
    } finally {
      await deleteEntityIfExists(request, admin, '/api/api_keys/keys', keyId)
      await deleteRoleIfExists(request, admin, roleId)
    }
  }, { timeout: 220_000 }],
})

test('TC-AI-MCP-CRM-022: localized prices and stale consent on the same deal', async ({ request, page, baseURL, mcp }) => {
  if (!baseURL) throw new Error('Missing Playwright base URL')
  const { admin, server, secret } = mcp
  const title = `MCP price ${uniqueStamp()}`
  let proposer: ScopedUserFixture | null = null
  let reviewer: ScopedUserFixture | null = null
  let dealId: string | null = null
  const actions: string[] = []
  try {
    proposer = await createScopedUser(request, admin, { label: 'price-requester', features: REQUESTER_FEATURES })
    const session = await issueSessionToken(request, proposer.token)
    reviewer = await createScopedUser(request, admin, { label: 'price-approver', features: APPROVER_FEATURES })
    dealId = await createDealFixture(request, admin, { title, valueCurrency: 'EUR', status: 'open' })
    await loginAsScopedUser(page, reviewer)

    // Both proposals review the same unmodified deal. Only the second may be applied.
    for (const locale of ['en', 'pl'] as const) {
      const name = `Service ${locale}`
      const result = await server.callTool(secret, 'customers.manage_deal_line_item', {
        _sessionToken: session, action: 'create', dealId, valueMode: 'line_items',
        line: { name, quantity: '2', unitPrice: { amount: '12.30', currencyCode: 'EUR' } },
      }, locale)
      expect(result.isError).toBe(false)
      const { pendingActionId } = z.object({ pendingActionId: z.string().uuid() }).parse(result.payload)
      actions.push(pendingActionId)
      await page.context().addCookies([{ name: 'locale', value: locale, url: baseURL }])
      await page.goto(`${PENDING_ACTIONS_PAGE}/${pendingActionId}`, { waitUntil: 'domcontentloaded' })
      const table = page.getByRole('table')
      for (const cell of [name, '2', ...previewFields[locale]]) {
        await expect(table.getByText(cell, { exact: true })).toBeVisible()
      }
    }

    const [earlier, approved] = actions
    const approve = page.getByRole('button', { name: 'Zatwierdź', exact: true })
    await approve.click()
    await expect(page.getByText('Akcja AI zatwierdzona.', { exact: true }).first()).toBeVisible()
    await expect(approve).toBeHidden()
    expect((await readPendingAction(request, reviewer.token, approved)).body?.status).toBe('confirmed')

    const stale = await apiRequest(request, 'POST', `${ACTIONS_PATH}/${earlier}/confirm`, {
      token: reviewer.token, data: {},
    })
    expect(stale.status()).toBe(412)
    expect(await readJsonSafe(stale)).toMatchObject({ code: 'stale_version' })

    const lines = await apiRequest(request, 'GET', `/api/customers/deal-line-items?dealId=${dealId}`, { token: admin })
    expect(lines.status()).toBe(200)
    expect(await readJsonSafe(lines)).toMatchObject({
      items: [{ name: 'Service pl', lineTotal: { amount: '24.6', currencyCode: 'EUR' } }],
    })
    const deals = await apiRequest(request, 'GET', `/api/customers/deals?search=${encodeURIComponent(title)}`, { token: admin })
    expect(deals.status()).toBe(200)
    expect(await readJsonSafe(deals)).toMatchObject({
      items: [{ id: dealId, value_amount: '24.6', value_currency: 'EUR', value_mode: 'line_items' }],
    })
  } finally {
    for (const id of actions) await deletePendingActionInDb(id)
    await deleteDeal(request, admin, dealId)
    if (proposer) await deleteSessionKeysInDb([proposer.userId], getTokenScope(admin).tenantId)
    await deleteScopedUser(request, admin, proposer)
    await deleteScopedUser(request, admin, reviewer)
  }
})
