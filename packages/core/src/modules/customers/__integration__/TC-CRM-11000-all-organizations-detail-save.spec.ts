import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

type Collection = 'people' | 'deals'
type Fixture = { collection: Collection; id: string; organizationId: string }
type Detail = {
  person?: { id: string; organizationId: string; displayName: string }
  profile?: { firstName: string; lastName: string }
  deal?: { id: string; organizationId: string; title: string; description: string }
}

async function createRecord(
  request: APIRequestContext,
  actor: ScopedActor,
  fixtures: Fixture[],
  collection: Collection,
  organizationId: string,
  data: Record<string, unknown>,
): Promise<Fixture> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', `/api/customers/${collection}`, {
    token: actor.token, selectedOrgId: organizationId, data,
  })
  const body = await readJsonSafe<{ id?: string; entityId?: string; dealId?: string }>(response)
  expect(response.status(), `Create ${collection} fixture in ${organizationId}`).toBe(201)
  const fixture = {
    collection,
    organizationId,
    id: expectId(body?.id ?? body?.entityId ?? body?.dealId, 'Fixture response includes its id'),
  }
  fixtures.push(fixture)
  return fixture
}

async function readRecord(request: APIRequestContext, actor: ScopedActor, fixture: Fixture): Promise<Detail> {
  const response = await apiRequestWithSelectedOrg(
    request, 'GET', `/api/customers/${fixture.collection}/${fixture.id}`,
    { token: actor.token, selectedOrgId: fixture.organizationId },
  )
  expect(response.status(), 'Independent detail reread in the record organization').toBe(200)
  const detail = await readJsonSafe<Detail>(response)
  expect(detail).not.toBeNull()
  const record = fixture.collection === 'people' ? detail?.person : detail?.deal
  expect(record).toMatchObject({ id: fixture.id, organizationId: fixture.organizationId })
  return detail!
}

async function openDealForm(page: Page): Promise<void> {
  const expand = page.getByRole('button', { name: 'Expand form panel', exact: true })
  const details = page.getByRole('button', { name: 'Deal details', exact: true })
  await expect(expand.or(details).first()).toBeVisible()
  if (await expand.isVisible()) await expand.click()
  if (await details.getAttribute('aria-expanded') === 'false') await details.click()
}

test.describe('TC-CRM-11000: All organizations detail edits persist in the record organization', () => {
  for (const collection of ['people', 'deals'] as const) {
    test(`${collection}: saves a real detail edit outside the actor home organization`, async ({ page, request }) => {
      let actor: ScopedActor | null = null
      const fixtures: Fixture[] = []
      const marker = randomUUID()
      const firstName = `Before-${marker}`
      const edited = `After-${marker}`
      const features = [
        'customers.people.view', 'customers.people.manage',
        'customers.deals.view', 'customers.deals.manage',
        'customers.pipelines.view',
      ]
      try {
        actor = await createMultiOrgAdmin(request, { features, label: `crm-11000-${collection}` })
        const otherOrgId = expectId(actor.otherOrgId, 'Actor has a separate fixture organization')
        expect(otherOrgId).not.toBe(actor.homeOrgId)
        const administrator = await getAuthToken(request, 'superadmin')
        await setRoleAclFeatures(request, administrator, {
          roleId: actor.roleId, features, organizations: null,
        })
        const people = []
        for (const organizationId of [actor.homeOrgId, otherOrgId]) {
          people.push(await createRecord(request, actor, fixtures, 'people', organizationId, {
            displayName: `CRM 11000 ${organizationId} ${marker}`, firstName, lastName: 'Scope',
          }))
        }
        const records = collection === 'people' ? people : []
        if (collection === 'deals') {
          for (const person of people) {
            records.push(await createRecord(request, actor, fixtures, 'deals', person.organizationId, {
              title: `Deal ${person.organizationId} ${marker}`,
              description: `Preserve ${marker}`, personIds: [person.id],
            }))
          }
        }
        const [home, target] = records
        const homeBefore = await readRecord(request, actor, home)
        const targetBefore = await readRecord(request, actor, target)
        await actor.openSession(page, { selectedOrgId: otherOrgId, locale: 'en' })
        await page.goto(`/backend/customers/${collection}/${target.id}`)
        const organizationTrigger = page.getByRole('button', { name: /^Organization:/ })
        await organizationTrigger.click()
        await page.getByRole('button', { name: 'All organizations', exact: true }).click()
        await expect(organizationTrigger).toContainText('All organizations')
        await expect.poll(async () => (await page.context().cookies())
          .find((cookie) => cookie.name === 'om_selected_org')?.value).toBe('__all__')
        await page.reload()
        await expect(organizationTrigger).toContainText('All organizations')

        if (collection === 'people') {
          await page.getByRole('button', { name: `First name ${firstName}`, exact: true }).click()
          await page.getByPlaceholder('First name', { exact: true }).fill(edited)
        } else {
          await openDealForm(page)
          await page.getByRole('textbox', { name: /^Title\s*\*?$/ }).fill(edited)
        }
        const saveResponse = page.waitForResponse((response) =>
          new URL(response.url()).pathname === `/api/customers/${collection}`
          && response.request().method() === 'PUT')
        if (collection === 'people') {
          await page.getByPlaceholder('First name', { exact: true }).press('ControlOrMeta+Enter')
        } else {
          await page.getByRole('button', { name: 'Save', exact: true }).click()
        }
        const response = await saveResponse
        expect(response.status(), await response.text()).toBe(200)
        expect(response.request().postDataJSON()).toMatchObject({ id: target.id, organizationId: otherOrgId })
        expect((await response.request().allHeaders()).cookie?.split(';').some((cookie) => cookie.trim() === 'om_selected_org=__all__')).toBe(true)

        const targetAfter = await readRecord(request, actor, target)
        if (collection === 'people') {
          expect(targetAfter.profile).toMatchObject({ firstName: edited, lastName: 'Scope' })
          expect(targetAfter.person?.displayName).toBe(targetBefore.person?.displayName)
        } else {
          expect(targetAfter.deal).toMatchObject({ title: edited, description: targetBefore.deal?.description })
        }
        const homeAfter = await readRecord(request, actor, home)
        expect(homeAfter.person ?? homeAfter.deal).toEqual(homeBefore.person ?? homeBefore.deal)
        expect(homeAfter.profile).toEqual(homeBefore.profile)
        await page.reload()
        await expect(organizationTrigger).toContainText('All organizations')
        if (collection === 'people') {
          await expect(page.getByRole('button', { name: `First name ${edited}`, exact: true })).toBeVisible()
        } else {
          await openDealForm(page)
          await expect(page.getByRole('textbox', { name: /^Title\s*\*?$/ })).toHaveValue(edited)
        }
      } finally {
        if (actor) {
          const cleanupErrors: unknown[] = []
          try {
            for (const fixture of [...fixtures].reverse()) {
              try {
                const response = await apiRequestWithSelectedOrg(
                  request, 'DELETE', `/api/customers/${fixture.collection}?id=${fixture.id}`,
                  { token: actor.token, selectedOrgId: fixture.organizationId },
                )
                expect(response.ok(), `Delete fixture ${fixture.id}: ${response.status()}`).toBe(true)
              } catch (error) {
                cleanupErrors.push(error)
              }
            }
          } finally {
            await actor.cleanup()
          }
          expect(cleanupErrors, 'Every fixture deletion succeeds').toEqual([])
        }
      }
    })
  }
})


test('TC-CRM-11000: a restricted All organizations actor cannot read or change a foreign deal', async ({ request }) => {
  const features = ['customers.people.view', 'customers.people.manage', 'customers.deals.view', 'customers.deals.manage', 'customers.pipelines.view']
  const owner = await createMultiOrgAdmin(request, { features, label: 'crm-11000-owner' })
  const fixtures: Fixture[] = []
  let restricted: ScopedActor | null = null
  try {
    const organizationId = expectId(owner.otherOrgId, 'Owner has another organization')
    const marker = randomUUID()
    const person = await createRecord(request, owner, fixtures, 'people', organizationId, {
      displayName: `Restricted scope ${marker}`, firstName: 'Restricted', lastName: 'Scope',
    })
    const deal = await createRecord(request, owner, fixtures, 'deals', organizationId, {
      title: `Preserved ${marker}`, description: `Owner only ${marker}`, personIds: [person.id],
    })
    const before = await readRecord(request, owner, deal)
    restricted = await createMinimalRoleUser(request, { features, label: 'crm-11000-restricted' })
    expect(restricted.homeOrgId).not.toBe(organizationId)
    const deniedRead = await apiRequestWithSelectedOrg(request, 'GET', `/api/customers/deals/${deal.id}`, {
      token: restricted.token, selectedOrgId: '__all__',
    })
    expect([403, 404]).toContain(deniedRead.status())
    const deniedWrite = await apiRequestWithSelectedOrg(request, 'PUT', '/api/customers/deals', {
      token: restricted.token, selectedOrgId: '__all__',
      data: { id: deal.id, organizationId, title: `Forbidden ${marker}` },
    })
    expect([403, 404]).toContain(deniedWrite.status())
    expect(await readRecord(request, owner, deal)).toEqual(before)
  } finally {
    const cleanupErrors: unknown[] = []
    try {
      if (restricted) {
        try { await restricted.cleanup() } catch (error) { cleanupErrors.push(error) }
      }
      for (const fixture of [...fixtures].reverse()) {
        try {
          const response = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/${fixture.collection}?id=${fixture.id}`, {
            token: owner.token, selectedOrgId: fixture.organizationId,
          })
          expect(response.ok(), `Delete fixture ${fixture.id}: ${response.status()}`).toBe(true)
        } catch (error) { cleanupErrors.push(error) }
      }
    } finally {
      await owner.cleanup()
    }
    expect(cleanupErrors, 'Every scoped fixture is cleaned up').toEqual([])
  }
})
