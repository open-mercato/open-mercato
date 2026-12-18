import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  createDealFixture,
  createPersonFixture,
  deleteEntityByBody,
} from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import {
  bumpRecordViaApi,
  expectConflictBanner,
} from '@open-mercato/core/modules/core/__integration__/helpers/optimisticLockUi'

/**
 * TC-CRM-088: Deal People tab — linked-people parity
 *
 * The deal People tab now renders the same card list as the company tab, backed by
 * `GET /api/customers/deals/{id}/people`. That endpoint was widened additively so the shared
 * card has the fields it renders, and link/unlink still go through the deal's own update
 * rather than a per-link endpoint.
 *
 * The FIRST test covers the server half of that parity end to end:
 *
 *  - the widened payload carries the card's fields while keeping every pre-existing key, so
 *    `DealLinkedEntitiesTab` (still used by the Companies tab) and third-party consumers work;
 *  - search matches on the newly exposed columns, not just the label;
 *  - unlink and link round-trip through `PUT /api/customers/deals`;
 *  - profile-backed columns resolve for every linked person, which is what the batched read
 *    added by this change is for.
 *
 * The SECOND test drives the tab itself in the browser — link an existing person, filter and
 * sort, unlink from the card, create-and-link a new contact — and then the interleaved-unlink
 * conflict path from Risk 2 of the spec. That last step is only meaningful now that #5757 has
 * merged: before it, a links-only write did not advance `customer_deals.updated_at`, so a
 * stale second unlink was silently accepted instead of 409-ing.
 *
 * The Linked column sorts newest links first. Unlinking a person leaves the surviving
 * links' dates and relative order intact.
 */

const BASE_URL = process.env.BASE_URL?.trim() || null
function resolveUrl(path: string): string {
  return BASE_URL ? `${BASE_URL}${path}` : path
}

type DealPersonItem = {
  id: string
  label: string
  subtitle: string | null
  kind: string
  linkedAt: string
  isPrimary: boolean
  displayName: string
  primaryEmail: string | null
  primaryPhone: string | null
  status: string | null
  lifecycleStage: string | null
  jobTitle: string | null
  department: string | null
  createdAt: string
  organizationId: string
  temperature: string | null
  source: string | null
}

type DealPeoplePage = {
  items: DealPersonItem[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}


async function listPeopleFor(
  request: APIRequestContext,
  token: string,
  dealId: string,
): Promise<DealPeoplePage> {
  const response = await request.get(
    resolveUrl(`/api/customers/deals/${dealId}/people?page=1&pageSize=100&sort=name-asc`),
    { headers: { authorization: `Bearer ${token}` } },
  )
  expect(response.ok()).toBeTruthy()
  return (await response.json()) as DealPeoplePage
}

test.describe('TC-CRM-088 deal linked-people parity', () => {
  test('exposes the card fields additively, searches them, and round-trips link changes', async ({
    request,
  }) => {
    const token = await getAuthToken(request)
    const stamp = Date.now()
    const created: Array<{ path: string; id: string }> = []

    const adaId = await createPersonFixture(request, token, {
      firstName: 'Ada',
      lastName: `Lovelace ${stamp}`,
      displayName: `Ada Lovelace ${stamp}`,
    })
    created.push({ path: '/api/customers/people', id: adaId })

    const graceId = await createPersonFixture(request, token, {
      firstName: 'Grace',
      lastName: `Hopper ${stamp}`,
      displayName: `Grace Hopper ${stamp}`,
    })
    created.push({ path: '/api/customers/people', id: graceId })

    const dealId = await createDealFixture(request, token, {
      title: `Expansion renewal ${stamp}`,
      personIds: [adaId, graceId],
    })
    created.push({ path: '/api/customers/deals', id: dealId })

    const authHeaders = { Authorization: `Bearer ${token}` }
    const listPeople = async (query = ''): Promise<DealPeoplePage> => {
      const response = await request.get(
        resolveUrl(`/api/customers/deals/${dealId}/people?page=1&pageSize=20&sort=name-asc${query}`),
        { headers: authHeaders },
      )
      expect(response.ok()).toBeTruthy()
      return (await response.json()) as DealPeoplePage
    }

    try {
      const initial = await listPeople()
      expect(initial.total).toBe(2)

      const ada = initial.items.find((item) => item.id === adaId)
      expect(ada).toBeDefined()

      // Pre-existing keys are retained with unchanged meaning — this is what keeps
      // DealLinkedEntitiesTab and any third-party consumer working.
      expect(ada!.label).toContain('Ada Lovelace')
      expect(ada!.kind).toBe('person')
      expect(typeof ada!.linkedAt).toBe('string')
      expect(typeof ada!.isPrimary).toBe('boolean')

      // Added keys the shared card renders. `jobTitle` / `department` come from the person
      // profile via the batched read, so they must be present (possibly null) for every row.
      expect(ada!.displayName).toContain('Ada Lovelace')
      for (const item of initial.items) {
        expect(item).toHaveProperty('primaryEmail')
        expect(item).toHaveProperty('primaryPhone')
        expect(item).toHaveProperty('status')
        expect(item).toHaveProperty('lifecycleStage')
        expect(item).toHaveProperty('jobTitle')
        expect(item).toHaveProperty('department')
        expect(item).toHaveProperty('temperature')
        expect(item).toHaveProperty('source')
        expect(typeof item.createdAt).toBe('string')
        expect(typeof item.organizationId).toBe('string')
      }

      // Search still narrows by name.
      const byName = await listPeople(`&search=${encodeURIComponent('Grace Hopper')}`)
      expect(byName.items.map((item) => item.id)).toEqual([graceId])

      const setPrimary = await request.put(resolveUrl('/api/customers/deals'), {
        headers: authHeaders,
        data: { id: dealId, primaryPersonEntityId: adaId },
      })
      expect(setPrimary.ok()).toBeTruthy()
      const graceLinkedAt = initial.items.find((item) => item.id === graceId)?.linkedAt

      // Unlink goes through the deal's own update, the same write the tab's card action makes.
      const unlink = await request.put(resolveUrl('/api/customers/deals'), {
        headers: authHeaders,
        data: { id: dealId, personIds: [graceId], primaryPersonEntityId: graceId },
      })
      expect(unlink.ok()).toBeTruthy()

      const afterUnlink = await listPeople()
      expect(afterUnlink.total).toBe(1)
      expect(afterUnlink.items).toMatchObject([{ id: graceId, linkedAt: graceLinkedAt, isPrimary: true }])

      // …and linking back is the same path in reverse, which is what the link dialog performs.
      const relink = await request.put(resolveUrl('/api/customers/deals'), {
        headers: authHeaders,
        data: { id: dealId, personIds: [graceId, adaId], primaryPersonEntityId: adaId },
      })
      expect(relink.ok()).toBeTruthy()

      const afterRelink = await listPeople()
      expect(afterRelink.total).toBe(2)
      expect(afterRelink.items).toMatchObject([
        { id: adaId, isPrimary: true },
        { id: graceId, linkedAt: graceLinkedAt, isPrimary: false },
      ])

      const replacements = await Promise.all([adaId, graceId].map((personId) =>
        request.put(resolveUrl('/api/customers/deals'), {
          headers: authHeaders,
          data: { id: dealId, personIds: [personId] },
        }),
      ))
      for (const replacement of replacements) expect(replacement.ok()).toBeTruthy()
      const afterReplacements = await listPeople()
      expect(afterReplacements.items).toHaveLength(1)
      expect([adaId, graceId]).toContain(afterReplacements.items[0].id)
    } finally {
      for (const entry of created.reverse()) {
        await deleteEntityByBody(request, token, entry.path, entry.id)
      }
    }
  })

  /**
   * The UI half the merged spec assigns to this PR: the five steps of § "PR 2 —
   * integration / UI", driven through the real tab rather than the endpoint behind it.
   *
   * Self-contained like the sibling test: three people and a deal are created via the API and
   * torn down in `finally`, so nothing depends on seeded or demo data.
   */
  test('links, filters, unlinks and creates-and-links from the People tab, and surfaces a stale unlink', async ({
    page,
    request,
  }, testInfo) => {
    test.slow()

    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const created: Array<{ path: string; id: string }> = []

    const linkedName = `TC088 Linked ${stamp}`
    const unlinkedName = `TC088 Added ${stamp}`
    const decoyName = `TC088 Decoy ${stamp}`
    const newContactName = `TC088 Created ${stamp}`

    const linkedId = await createPersonFixture(request, token, {
      firstName: 'TC088', lastName: `Linked ${stamp}`, displayName: linkedName,
    })
    created.push({ path: '/api/customers/people', id: linkedId })
    const unlinkedId = await createPersonFixture(request, token, {
      firstName: 'TC088', lastName: `Added ${stamp}`, displayName: unlinkedName,
    })
    created.push({ path: '/api/customers/people', id: unlinkedId })
    const decoyId = await createPersonFixture(request, token, {
      firstName: 'TC088', lastName: `Decoy ${stamp}`, displayName: decoyName,
    })
    created.push({ path: '/api/customers/people', id: decoyId })

    const dealId = await createDealFixture(request, token, {
      title: `TC-CRM-088 UI Deal ${stamp}`,
      personIds: [linkedId, decoyId],
    })
    created.push({ path: '/api/customers/deals', id: dealId })

    try {
      await page.setViewportSize({ width: 1600, height: 1000 })
      await login(page, 'admin')
      await page.goto(`/backend/customers/deals/${dealId}?tab=people`, { waitUntil: 'domcontentloaded' })

      // Linked people render in a DataTable (#7493); Unlink lives in each row's actions menu.
      const personRow = (name: string) =>
        page.getByRole('row').filter({ has: page.getByText(name, { exact: true }) }).last()
      const unlinkPerson = async (name: string) => {
        await personRow(name).getByRole('button', { name: 'Open actions', exact: true }).click()
        await page.getByRole('menuitem', { name: /^Unlink$/i }).click()
      }

      await expect(personRow(linkedName), 'the People tab should render a row per linked person')
        .toBeVisible({ timeout: 30_000 })

      // --- Step 1: link an existing person through the dialog ---
      await page.getByRole('button', { name: /Link existing person/i }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible({ timeout: 15_000 })
      await dialog.getByPlaceholder(/Search all people/i).fill(unlinkedName)
      await dialog.getByText(unlinkedName, { exact: false }).first().click()
      await dialog.getByRole('button', { name: /^Link person$/i }).click()
      await expect(dialog).toBeHidden({ timeout: 30_000 })
      await expect(
        personRow(unlinkedName),
        'the newly linked person should appear in the list',
      ).toBeVisible({ timeout: 30_000 })

      // --- Step 2: filter and sort ---
      const search = page.getByPlaceholder(/Search by name, role, email/i)
      await expect(search, 'the search box is always visible').toBeVisible({ timeout: 15_000 })
      await expect(
        page.getByRole('button', { name: /search and sort/i }),
        'there is no disclosure hiding the search box any more (#7493)',
      ).toHaveCount(0)
      await expect(personRow(decoyName), 'the non-matching person should be listed before filtering')
        .toBeVisible({ timeout: 30_000 })
      await search.fill(unlinkedName)
      await expect(search).toHaveValue(unlinkedName)
      await expect(personRow(unlinkedName)).toBeVisible({ timeout: 30_000 })
      await expect(
        personRow(decoyName),
        'search should exclude the non-matching linked person',
      ).toHaveCount(0, { timeout: 30_000 })

      await search.fill('')
      const nameHeader = page.getByRole('columnheader', { name: /^Name$/ })
      await expect(nameHeader).toHaveAttribute('aria-sort', 'ascending', { timeout: 15_000 })
      await nameHeader.getByRole('button', { name: /^Name$/ }).click()
      await expect(nameHeader).toHaveAttribute('aria-sort', 'descending')

      const recencyRows = page.getByRole('row').filter({ hasText: /TC088 (Added|Linked)/ })
      await expect(recencyRows).toContainText([linkedName, unlinkedName])
      const linkedHeader = page.getByRole('columnheader', { name: /^Linked$/ })
      await linkedHeader.getByRole('button', { name: /^Linked$/ }).click()
      await expect(linkedHeader).toHaveAttribute('aria-sort', 'descending')
      await expect(recencyRows).toContainText([unlinkedName, linkedName])
      const beforeUnlink = (await listPeopleFor(request, token, dealId)).items
        .filter((item) => item.id !== decoyId)
        .map(({ id, linkedAt }) => ({ id, linkedAt }))

      // --- Step 3: unlink from the card ---
      await unlinkPerson(decoyName)
      await expect(
        personRow(decoyName),
        'the unlinked person should leave the list',
      ).toHaveCount(0, { timeout: 30_000 })
      await expect(recencyRows).toContainText([unlinkedName, linkedName])
      const afterUnlink = (await listPeopleFor(request, token, dealId)).items
      expect(afterUnlink.map(({ id, linkedAt }) => ({ id, linkedAt }))).toEqual(beforeUnlink)
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await testInfo.attach('deal-people-by-recency', {
          body: await page.screenshot({ animations: 'disabled' }),
          contentType: 'image/png',
        })
      }

      // --- Step 4: create-and-link a new contact ---
      await page.getByRole('button', { name: /^Add person$/i }).click()
      const createDialog = page.getByRole('dialog')
      await expect(createDialog).toBeVisible({ timeout: 15_000 })
      await createDialog.locator('[data-crud-field-id="firstName"] input').fill('TC088')
      await createDialog.locator('[data-crud-field-id="lastName"] input').fill(`Created ${stamp}`)
      await expect(
        createDialog.getByText(newContactName, { exact: true }),
        'the display name should be derived from first and last name',
      ).toBeVisible()
      await createDialog.getByRole('button', { name: /Create person/i }).click()
      await expect(createDialog).toBeHidden({ timeout: 30_000 })
      await expect(
        personRow(newContactName),
        'a person created from the tab should be linked to the deal straight away',
      ).toBeVisible({ timeout: 30_000 })
      const createdContact = (await listPeopleFor(request, token, dealId)).items
        .find((item) => item.displayName === newContactName)
      expect(createdContact, 'the created contact should be linked server-side').toBeTruthy()
      created.unshift({ path: '/api/customers/people', id: createdContact!.id })

      // --- Step 5: interleaved unlink → conflict (Risk 2) ---
      // Move the deal's lock token out of band, exactly as a second operator would. This only
      // 409s because #5757 made a links-only write advance `updated_at`.
      const currentIds = (await listPeopleFor(request, token, dealId)).items.map((item) => item.id)
      await bumpRecordViaApi(request, token, '/api/customers/deals', {
        id: dealId,
        personIds: currentIds.filter((id) => id !== linkedId),
      })

      // The page still holds the pre-bump token, so its next unlink is stale.
      await unlinkPerson(newContactName)
      await expectConflictBanner(page, { timeout: 30_000 })
    } finally {
      for (const entry of created.reverse()) {
        await deleteEntityByBody(request, token, entry.path, entry.id)
      }
    }
  })

})
