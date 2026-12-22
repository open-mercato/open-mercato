import { randomBytes } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

const TAGS_SECTION_SELECTOR = '[data-component-handle="section:ui.detail.TagsSection"]'
const BASE_CRM_VIEW_FEATURES = ['customers.people.view', 'customers.companies.view']

async function createTagFixture(
  request: APIRequestContext,
  token: string,
  label: string,
): Promise<{ id: string; label: string }> {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const response = await apiRequest(request, 'POST', '/api/customers/tags', {
    token,
    data: { label, slug },
  })
  expect(response.status(), `POST /api/customers/tags (${label}) should return 201`).toBe(201)
  const payload = await readJsonSafe<{ id?: string; tagId?: string }>(response)
  const id = expectId(payload?.id ?? payload?.tagId, `Created tag ${label} id`)
  return { id, label }
}

async function assignTagFixture(
  request: APIRequestContext,
  token: string,
  tagId: string,
  entityId: string,
): Promise<void> {
  const response = await apiRequest(request, 'POST', '/api/customers/tags/assign', {
    token,
    data: { tagId, entityId },
  })
  expect(response.ok(), `POST /api/customers/tags/assign (${tagId} -> ${entityId}) should succeed`).toBe(true)
}

async function deleteTagIfExists(
  request: APIRequestContext,
  token: string | null,
  tagId: string | null | undefined,
): Promise<void> {
  if (!token || !tagId) return
  try {
    await apiRequest(request, 'DELETE', `/api/customers/tags?id=${encodeURIComponent(tagId)}`, { token })
  } catch {
    // Ignore cleanup failures
  }
}

async function assertRestrictedTagsReadOnly(
  page: Page,
  route: string,
  assignedTagLabel: string,
  roleLabel: string,
): Promise<void> {
  const tagListRequests: string[] = []
  const onRequest = (req: { method: () => string; url: () => string }) => {
    if (req.method() !== 'GET') return
    try {
      const url = new URL(req.url())
      if (url.pathname === '/api/customers/tags') {
        tagListRequests.push(req.url())
      }
    } catch {
      // Ignore non-HTTP URLs
    }
  }

  page.on('request', onRequest)
  try {
    await page.goto(route, { waitUntil: 'domcontentloaded' })
    const tagsSection = page.locator(TAGS_SECTION_SELECTOR).first()
    await expect(tagsSection, `${roleLabel}: TagsSection should render on ${route}`).toBeVisible({ timeout: 30_000 })
    await expect(tagsSection.getByText(assignedTagLabel, { exact: true }), `${roleLabel}: assigned tag should render on ${route}`).toBeVisible({ timeout: 20_000 })

    // Wait for network to settle after chrome readiness, then hover and click the card
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
    await tagsSection.hover()
    await tagsSection.click()
    await page.waitForTimeout(300)

    await expect(tagsSection.locator('input'), `${roleLabel}: no tag input on ${route}`).toHaveCount(0)
    await expect(tagsSection.locator('button'), `${roleLabel}: no edit/remove buttons on ${route}`).toHaveCount(0)
    await expect(tagsSection.locator('svg'), `${roleLabel}: no edit pencil icon on ${route}`).toHaveCount(0)
    expect(tagListRequests, `${roleLabel}: zero GET /api/customers/tags requests on ${route}`).toEqual([])
  } finally {
    page.off('request', onRequest)
  }
}

async function exercisePermittedTagEditing(
  page: Page,
  route: string,
  opts: {
    assignedTagLabel: string
    existingAssignableTagId: string
    existingAssignableTagLabel: string
    newTagLabel: string
    onCreatedTagId: (id: string) => void
  },
): Promise<void> {
  const { assignedTagLabel, existingAssignableTagId, existingAssignableTagLabel, newTagLabel, onCreatedTagId } = opts

  const tagsLoadResponsePromise = page.waitForResponse(
    (res) => {
      if (res.request().method() !== 'GET') return false
      try {
        return new URL(res.url()).pathname === '/api/customers/tags'
      } catch {
        return false
      }
    },
    { timeout: 30_000 },
  )

  await page.goto(route, { waitUntil: 'domcontentloaded' })
  const tagsLoadResponse = await tagsLoadResponsePromise
  expect(tagsLoadResponse.status(), `GET /api/customers/tags should return 200 on ${route}`).toBe(200)

  const tagsSection = page.locator(TAGS_SECTION_SELECTOR).first()
  const input = tagsSection.locator('input').first()
  await expect(input, `Permitted role should see tag input on ${route}`).toBeVisible({ timeout: 20_000 })
  await expect(tagsSection.getByText(assignedTagLabel, { exact: true })).toBeVisible({ timeout: 15_000 })

  // 1. Assign an existing tag from the matching suggestion and verify persistence across reload
  const suggestionLookupPromise = page.waitForResponse(
    (res) => {
      if (res.request().method() !== 'GET') return false
      try {
        const url = new URL(res.url())
        return url.pathname === '/api/customers/tags' && url.searchParams.get('search') === existingAssignableTagLabel
      } catch {
        return false
      }
    },
    { timeout: 20_000 },
  )
  await input.click()
  await input.fill(existingAssignableTagLabel)
  const suggestionLookupRes = await suggestionLookupPromise
  expect(suggestionLookupRes.ok(), `Tag suggestion lookup should succeed on ${route}`).toBe(true)

  const suggestion = tagsSection.getByRole('button', { name: existingAssignableTagLabel, exact: true })
  await expect(suggestion, `Existing tag suggestion should appear on ${route}`).toBeVisible({ timeout: 15_000 })

  const assignExistingPromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/customers/tags/assign',
    { timeout: 20_000 },
  )
  await suggestion.click()
  const assignExistingRes = await assignExistingPromise
  expect(assignExistingRes.ok(), `Assign existing tag should succeed on ${route}`).toBe(true)
  const assignExistingPayload = assignExistingRes.request().postDataJSON() as { tagId?: string } | null
  expect(assignExistingPayload?.tagId, `Assign existing tag should use fixture tag id on ${route}`).toBe(existingAssignableTagId)
  await expect(tagsSection.getByRole('button', { name: `Remove ${existingAssignableTagLabel}`, exact: true })).toBeVisible({ timeout: 10_000 })

  // 2. Create and assign a brand-new tag
  const createTagPromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/customers/tags',
    { timeout: 20_000 },
  )
  const assignNewPromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/customers/tags/assign',
    { timeout: 20_000 },
  )
  await input.fill(newTagLabel)
  await input.press('Enter')
  const [createTagRes, assignNewRes] = await Promise.all([createTagPromise, assignNewPromise])
  expect(createTagRes.status(), `POST /api/customers/tags should return 201 on ${route}`).toBe(201)
  const createdBody = await createTagRes.json().catch(() => null) as { id?: string; tagId?: string } | null
  const createdId = createdBody?.id ?? createdBody?.tagId
  if (typeof createdId === 'string' && createdId.length > 0) {
    onCreatedTagId(createdId)
  }
  expect(assignNewRes.ok(), `Assign newly created tag should succeed on ${route}`).toBe(true)
  await expect(tagsSection.getByText(newTagLabel, { exact: true })).toBeVisible({ timeout: 10_000 })

  // Reload and confirm both newly assigned tags persisted
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(tagsSection.locator('input').first()).toBeVisible({ timeout: 20_000 })
  await expect(tagsSection.getByText(assignedTagLabel, { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(tagsSection.getByText(existingAssignableTagLabel, { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(tagsSection.getByText(newTagLabel, { exact: true })).toBeVisible({ timeout: 15_000 })

  // 3. Remove the newly created tag and verify removal persists across reload
  const unassignPromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/customers/tags/unassign',
    { timeout: 20_000 },
  )
  await tagsSection.getByRole('button', { name: `Remove ${newTagLabel}`, exact: true }).click()
  const unassignRes = await unassignPromise
  expect(unassignRes.ok(), `Unassign tag should succeed on ${route}`).toBe(true)
  await expect(tagsSection.getByText(newTagLabel, { exact: true })).toHaveCount(0, { timeout: 10_000 })

  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(tagsSection.locator('input').first()).toBeVisible({ timeout: 20_000 })
  await expect(tagsSection.getByText(assignedTagLabel, { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(tagsSection.getByText(existingAssignableTagLabel, { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(tagsSection.getByText(newTagLabel, { exact: true })).toHaveCount(0)
}

/**
 * TC-CRM-12871: Verify browser-level TagsSection RBAC gating on legacy
 * `/backend/customers/people/{id}` and `/backend/customers/companies/{id}`:
 * - Restricted roles (no activities, activities.view-only, activities.manage-only)
 *   render assigned tags read-only with zero `GET /api/customers/tags` requests.
 * - Permitted roles (activities.view + activities.manage) load tag options and
 *   persist assign, create, and remove changes across reloads.
 */
test.describe('TC-CRM-12871: customers TagsSection RBAC gating on person and company pages', () => {
  test('gates tag fetching and editing by activities.view + activities.manage permissions', async ({ browser, request }) => {
    test.setTimeout(180_000)

    const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`
    let adminToken: string | null = null
    let personId: string | null = null
    let companyId: string | null = null
    const createdTagIds: string[] = []
    const actors: ScopedActor[] = []

    try {
      adminToken = await getAuthToken(request, 'admin')

      const assignedTag = await createTagFixture(request, adminToken, `qa-assigned-${suffix}`)
      createdTagIds.push(assignedTag.id)
      const assignableTag = await createTagFixture(request, adminToken, `qa-assignable-${suffix}`)
      createdTagIds.push(assignableTag.id)

      companyId = await createCompanyFixture(request, adminToken, `QA Tags RBAC Co ${suffix}`)
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'TagsRbac',
        lastName: suffix,
        displayName: `QA Tags RBAC Person ${suffix}`,
        companyEntityId: companyId,
      })

      await assignTagFixture(request, adminToken, assignedTag.id, personId)
      await assignTagFixture(request, adminToken, assignedTag.id, companyId)

      const personRoute = `/backend/customers/people/${personId}`
      const companyRoute = `/backend/customers/companies/${companyId}`

      const restrictedCases: Array<{ label: string; features: string[] }> = [
        {
          label: 'no-activities',
          features: [...BASE_CRM_VIEW_FEATURES],
        },
        {
          label: 'activities-view-only',
          features: [...BASE_CRM_VIEW_FEATURES, 'customers.activities.view'],
        },
        {
          label: 'activities-manage-only',
          features: [...BASE_CRM_VIEW_FEATURES, 'customers.activities.manage'],
        },
      ]

      for (const restrictedCase of restrictedCases) {
        const actor = await createMinimalRoleUser(request, {
          label: `tags-${restrictedCase.label}`,
          features: restrictedCase.features,
        })
        actors.push(actor)

        const context = await browser.newContext()
        try {
          const page = await context.newPage()
          await actor.openSession(page, { locale: 'en' })
          await assertRestrictedTagsReadOnly(page, personRoute, assignedTag.label, restrictedCase.label)
          await assertRestrictedTagsReadOnly(page, companyRoute, assignedTag.label, restrictedCase.label)
        } finally {
          await context.close()
        }
      }

      const permittedActor = await createMinimalRoleUser(request, {
        label: 'tags-view-and-manage',
        features: [...BASE_CRM_VIEW_FEATURES, 'customers.activities.view', 'customers.activities.manage'],
      })
      actors.push(permittedActor)

      const permittedContext = await browser.newContext()
      try {
        const page = await permittedContext.newPage()
        await permittedActor.openSession(page, { locale: 'en' })

        await exercisePermittedTagEditing(page, personRoute, {
          assignedTagLabel: assignedTag.label,
          existingAssignableTagId: assignableTag.id,
          existingAssignableTagLabel: assignableTag.label,
          newTagLabel: `qa-new-person-${suffix}`,
          onCreatedTagId: (id) => createdTagIds.push(id),
        })

        await exercisePermittedTagEditing(page, companyRoute, {
          assignedTagLabel: assignedTag.label,
          existingAssignableTagId: assignableTag.id,
          existingAssignableTagLabel: assignableTag.label,
          newTagLabel: `qa-new-company-${suffix}`,
          onCreatedTagId: (id) => createdTagIds.push(id),
        })
      } finally {
        await permittedContext.close()
      }
    } finally {
      for (const actor of actors) {
        await actor.cleanup().catch(() => {})
      }
      for (const tagId of createdTagIds) {
        await deleteTagIfExists(request, adminToken, tagId)
      }
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
    }
  })
})
