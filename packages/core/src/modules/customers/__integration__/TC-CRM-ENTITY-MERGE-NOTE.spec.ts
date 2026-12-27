import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'audit_logs', 'auth'] }

type Kind = 'people' | 'companies'
type PreviewRecord = { id: string; updatedAt: string; fields: Record<string, unknown>; customFields: Record<string, unknown> }
type Preview = { left: PreviewRecord; right: PreviewRecord; preflight: { choices: Array<{ key: string; left: Array<{ id: string; updatedAt: string }>; right: Array<{ id: string; updatedAt: string }> }> } }
type MergeNote = { id: string; title: string | null; body: string | null; bodyFormat: string | null; interactionType: string; status: string }

const NOTE_SOURCE_LABEL = '(source)'
const NOTE_SURVIVOR_LABEL = '(previous survivor value)'

async function createRecord(request: APIRequestContext, token: string, kind: Kind, data: Record<string, unknown>, owned: string[]) {
  const response = await apiRequest(request, 'POST', `/api/customers/${kind}`, { token, data })
  expect(response.ok(), await response.text()).toBeTruthy()
  const body = await readJsonSafe<{ id?: string; entityId?: string }>(response)
  const id = body?.id ?? body?.entityId
  expect(id).toBeTruthy()
  owned.push(id!)
  return id!
}

async function preview(request: APIRequestContext, token: string, kind: Kind, left: string, right: string): Promise<Preview> {
  const response = await apiRequest(request, 'GET', `/api/customers/${kind}/merge?left=${left}&right=${right}`, { token })
  expect(response.status(), await response.text()).toBe(200)
  return (await readJsonSafe<Preview>(response))!
}

function mergeBody(value: Preview, overrides: { values?: Record<string, unknown>; customFields?: Record<string, unknown> } = {}) {
  const choices: Record<string, unknown> = {}
  for (const choice of value.preflight.choices) {
    choices[choice.key] = {
      side: 'left',
      left: choice.left.map(({ id, updatedAt }) => ({ id, updatedAt })),
      right: choice.right.map(({ id, updatedAt }) => ({ id, updatedAt })),
    }
  }
  return {
    leftId: value.left.id, rightId: value.right.id, survivorId: value.left.id, sourceId: value.right.id,
    survivorUpdatedAt: value.left.updatedAt, sourceUpdatedAt: value.right.updatedAt,
    values: { ...value.left.fields, ...overrides.values },
    customFields: { ...value.left.customFields, ...overrides.customFields },
    primaryAddressId: null, confirmations: [], choices,
  }
}

async function listNotes(request: APIRequestContext, token: string, entityId: string): Promise<MergeNote[]> {
  const response = await apiRequest(request, 'GET', `/api/customers/interactions?entityId=${entityId}&interactionType=note&pageSize=100`, { token })
  expect(response.status(), await response.text()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  return (body?.items ?? []).map((item) => ({
    id: String(item.id),
    title: (item.title ?? null) as string | null,
    body: (item.body ?? null) as string | null,
    bodyFormat: (item.bodyFormat ?? null) as string | null,
    interactionType: String(item.interactionType),
    status: String(item.status),
  }))
}

async function cleanup(request: APIRequestContext, token: string, kind: Kind, ids: string[]) {
  for (const id of ids) {
    const response = await apiRequest(request, 'DELETE', `/api/customers/${kind}?id=${id}`, { token })
    expect([200, 204, 404]).toContain(response.status())
  }
}

async function mergeAndFindNote(request: APIRequestContext, token: string, kind: Kind, survivorId: string, sourceId: string, overrides: Parameters<typeof mergeBody>[1] = {}, headers?: Record<string, string>) {
  const before = (await listNotes(request, token, survivorId)).length
  const payload = mergeBody(await preview(request, token, kind, survivorId, sourceId), overrides)
  const response = await apiRequest(request, 'POST', `/api/customers/${kind}/merge`, { token, data: payload, headers })
  expect(response.status(), await response.text()).toBe(200)
  const notes = await listNotes(request, token, survivorId)
  expect(notes.length).toBe(before + 1)
  const note = notes.find((candidate) => candidate.title?.includes(sourceId))
  expect(note, 'merge note referencing the source id in its title').toBeTruthy()
  expect(note!.interactionType).toBe('note')
  expect(note!.status).toBe('done')
  expect(note!.bodyFormat).toBe('text')
  return { note: note!, title: note!.title!, body: note!.body ?? '', notesBefore: before }
}

async function expectNoHorizontalOverflow(page: Page, header: Locator) {
  const viewport = page.viewportSize()!
  const headerBox = (await header.boundingBox())!
  expect(headerBox.x + headerBox.width).toBeLessThanOrEqual(viewport.width)
  const overflow = await header.evaluate((element) => {
    let node: HTMLElement | null = element as HTMLElement
    while (node && node !== document.body) {
      if (node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX === 'visible' && node.clientWidth > 0) return node.tagName
      node = node.parentElement
    }
    return document.documentElement.scrollWidth > document.documentElement.clientWidth ? 'HTML' : null
  })
  expect(overflow).toBeNull()
}

async function openNoteTimeline(page: Page, token: string, kind: Kind, id: string) {
  await setAuthSessionCookies(page, token, { locale: 'en' })
  const query = kind === 'people' ? 'tab=activities&zone=activity' : 'tab=activity-log'
  await page.goto(`/backend/customers/${kind}-v2/${id}?${query}`)
  const noteFilter = page.getByRole('button', { name: 'Note 1', exact: true })
  await expect(noteFilter).toBeVisible()
  await noteFilter.click()
  await expect(noteFilter).toHaveAttribute('aria-pressed', 'true')
}

test.describe('TC-CRM-ENTITY-MERGE-NOTE: merge snapshot note', () => {
  test('person merge writes exactly one interaction note listing every differing value with its side', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: string[] = []
    try {
      const survivorId = await createRecord(request, token, 'people', {
        firstName: `SurvFirst${stamp}`, lastName: 'SameLast', displayName: `SurvFirst${stamp} SameLast`,
        jobTitle: `SurvJob${stamp}`, primaryEmail: `surv-${stamp}@example.com`, description: `SameDesc${stamp}`,
      }, owned)
      const sourceId = await createRecord(request, token, 'people', {
        firstName: `SrcFirst${stamp}`, lastName: 'SameLast', displayName: `SrcFirst${stamp} SameLast`,
        jobTitle: `SrcJob${stamp}`, primaryEmail: `src-${stamp}@example.com`, description: `SameDesc${stamp}`,
      }, owned)
      const view = await preview(request, token, 'people', survivorId, sourceId)
      const { title, body } = await mergeAndFindNote(request, token, 'people', survivorId, sourceId, {
        values: { jobTitle: view.right.fields.jobTitle },
      })
      expect(title).toBe(`Merged from SrcFirst${stamp} SameLast (${sourceId})`)
      expect(body, 'the header lives in the title only').not.toContain('Merged from')
      expect(body.split('\n')[0]).toBe('Values not kept:')
      expect(body).toContain(`- First name: SrcFirst${stamp} ${NOTE_SOURCE_LABEL}`)
      expect(body).toContain(`- Job title: SurvJob${stamp} ${NOTE_SURVIVOR_LABEL}`)
      expect(body).toContain(`- Email: src-${stamp}@example.com ${NOTE_SOURCE_LABEL}`)
      expect(body).not.toContain('Last name')
      expect(body).not.toContain(`SameDesc${stamp}`)
      expect(body).not.toContain('Deleted during merge')
      expect(body).not.toMatch(/- Department:/)
    } finally {
      await cleanup(request, token, 'people', owned)
    }
  })

  test('person merge lists a differing custom field in the note', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: string[] = []
    try {
      const survivorId = await createRecord(request, token, 'people', { firstName: 'Cf', lastName: `Surv${stamp}`, displayName: `Cf Surv${stamp}`, cf_preferred_pronouns: `surv-${stamp}` }, owned)
      const sourceId = await createRecord(request, token, 'people', { firstName: 'Cf', lastName: `Surv${stamp}`, displayName: `Cf Src${stamp}`, cf_preferred_pronouns: `src-${stamp}` }, owned)
      const { body } = await mergeAndFindNote(request, token, 'people', survivorId, sourceId)
      expect(body).toMatch(new RegExp(`- (cf_)?preferred_pronouns: src-${stamp} \\(source\\)`))
    } finally {
      await cleanup(request, token, 'people', owned)
    }
  })

  test('company merge writes exactly one note with company-specific fields', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: string[] = []
    try {
      const survivorId = await createRecord(request, token, 'companies', {
        displayName: `SurvCo ${stamp}`, legalName: `Surv Legal ${stamp}`, domain: `surv-${stamp}.example.com`, industry: 'SameIndustry',
      }, owned)
      const sourceId = await createRecord(request, token, 'companies', {
        displayName: `SrcCo ${stamp}`, legalName: `Src Legal ${stamp}`, domain: `src-${stamp}.example.com`, industry: 'SameIndustry',
      }, owned)
      const { title, body } = await mergeAndFindNote(request, token, 'companies', survivorId, sourceId)
      expect(title).toBe(`Merged from SrcCo ${stamp} (${sourceId})`)
      expect(body).toContain(`- Display name: SrcCo ${stamp} ${NOTE_SOURCE_LABEL}`)
      expect(body).toContain(`- Legal name: Src Legal ${stamp} ${NOTE_SOURCE_LABEL}`)
      expect(body).toContain(`- Domain: src-${stamp}.example.com ${NOTE_SOURCE_LABEL}`)
      expect(body).not.toContain('SameIndustry')
      expect(body).not.toMatch(/- Tax ID|- VAT ID/)
    } finally {
      await cleanup(request, token, 'companies', owned)
    }
  })

  test('rejected merge with stale versions creates no note', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: string[] = []
    try {
      const survivorId = await createRecord(request, token, 'people', { firstName: 'Rb', lastName: `A${stamp}`, displayName: `Rb A${stamp}` }, owned)
      const sourceId = await createRecord(request, token, 'people', { firstName: 'Rb', lastName: `B${stamp}`, displayName: `Rb B${stamp}` }, owned)
      const before = await listNotes(request, token, survivorId)
      const payload = mergeBody(await preview(request, token, 'people', survivorId, sourceId))
      for (const stale of [{ sourceUpdatedAt: '2000-01-01T00:00:00.000Z' }, { survivorUpdatedAt: '2000-01-01T00:00:00.000Z' }]) {
        const rejected = await apiRequest(request, 'POST', '/api/customers/people/merge', { token, data: { ...payload, ...stale } })
        expect(rejected.status()).toBe(409)
      }
      expect(await listNotes(request, token, survivorId)).toHaveLength(before.length)
    } finally {
      await cleanup(request, token, 'people', owned)
    }
  })

  test('merge action-log entry does not contain discarded values', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: string[] = []
    try {
      const survivorId = await createRecord(request, token, 'people', { firstName: 'Log', lastName: `Surv${stamp}`, displayName: `Log Surv${stamp}`, jobTitle: `SecretSurvJob${stamp}` }, owned)
      const sourceId = await createRecord(request, token, 'people', { firstName: 'Log', lastName: `Surv${stamp}`, displayName: `Log Src${stamp}`, jobTitle: `SecretSrcJob${stamp}` }, owned)
      await mergeAndFindNote(request, token, 'people', survivorId, sourceId)
      const response = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?resourceKind=customers.person&resourceId=${survivorId}&includeRelated=true&pageSize=50`, { token })
      expect(response.status(), await response.text()).toBe(200)
      const items = ((await readJsonSafe<{ items?: Array<{ commandId?: string }> }>(response))?.items ?? []).filter((item) => item.commandId === 'customers.people.merge')
      expect(items).toHaveLength(1)
      const text = JSON.stringify(items[0])
      expect(text).not.toContain(`SecretSrcJob${stamp}`)
      expect(text).not.toContain(`SecretSurvJob${stamp}`)
    } finally {
      await cleanup(request, token, 'people', owned)
    }
  })

  test('merge writes no note body when nothing was discarded or deleted', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: string[] = []
    try {
      const fields = { firstName: 'Same', lastName: `Person${stamp}`, displayName: `Same Person${stamp}` }
      const survivorId = await createRecord(request, token, 'people', fields, owned)
      const sourceId = await createRecord(request, token, 'people', fields, owned)
      const { title, note } = await mergeAndFindNote(request, token, 'people', survivorId, sourceId)
      expect(title).toBe(`Merged from Same Person${stamp} (${sourceId})`)
      expect(note.body ?? '').toBe('')
    } finally {
      await cleanup(request, token, 'people', owned)
    }
  })

  for (const kind of ['people', 'companies'] as const) {
    test(`${kind}: markdown-like characters are kept verbatim in the note and render as plain text on the -v2 Activities timeline`, async ({ request, page }) => {
      const token = await getAuthToken(request, 'admin')
      const stamp = randomUUID().slice(0, 8)
      const owned: string[] = []
      const tricky = `a*b_c*d_e **x** _y_ [l](u) ${stamp}`
      try {
        let survivorId: string
        let sourceId: string
        let label: string
        if (kind === 'people') {
          survivorId = await createRecord(request, token, 'people', { firstName: 'Md', lastName: `Surv${stamp}`, displayName: `Md Surv${stamp}`, jobTitle: 'Plain' }, owned)
          sourceId = await createRecord(request, token, 'people', { firstName: 'Md', lastName: `Surv${stamp}`, displayName: `Md Src${stamp}`, jobTitle: tricky }, owned)
          label = 'Job title'
        } else {
          survivorId = await createRecord(request, token, 'companies', { displayName: `Md Surv Co ${stamp}`, legalName: 'Plain legal' }, owned)
          sourceId = await createRecord(request, token, 'companies', { displayName: `Md Surv Co ${stamp}`, legalName: tricky }, owned)
          label = 'Legal name'
        }
        const { title, body } = await mergeAndFindNote(request, token, kind, survivorId, sourceId)
        expect(body).toContain(`- ${label}: ${tricky} ${NOTE_SOURCE_LABEL}`)
        expect(body, 'no markdown backslash escaping').not.toContain('\\')
        expect(title).not.toContain('\\')

        await openNoteTimeline(page, token, kind, survivorId)
        await expect(page.getByText(title).first()).toBeVisible()
        // Plain text body: nothing may be turned into emphasis, strong text or links.
        const bodyNode = page.getByText(`${label}: ${tricky} ${NOTE_SOURCE_LABEL}`, { exact: false }).first()
        await expect(bodyNode).toBeVisible()
        const markup = await bodyNode.evaluate((element) => {
          const scope = element.closest('div') ?? element
          return { em: scope.querySelectorAll('em').length, strong: scope.querySelectorAll('strong').length, a: scope.querySelectorAll('a').length }
        })
        expect(markup).toEqual({ em: 0, strong: 0, a: 0 })
      } finally {
        await cleanup(request, token, kind, owned)
      }
    })

    for (const viewport of [{ name: 'desktop', width: 1280, height: 900 }, { name: 'mobile 390px', width: 390, height: 844 }]) {
      test(`${kind}: the -v2 Activities Note filter lists the merge note without horizontal overflow (${viewport.name})`, async ({ request, page }) => {
        const token = await getAuthToken(request, 'admin')
        const stamp = randomUUID().slice(0, 8)
        const owned: string[] = []
        const longValue = `Unbroken${stamp}${'x'.repeat(120)}`
        try {
          let survivorId: string
          let sourceId: string
          if (kind === 'people') {
            survivorId = await createRecord(request, token, 'people', { firstName: 'Ui', lastName: `Surv${stamp}`, displayName: `Ui Surv${stamp}`, jobTitle: `UiSurv${stamp}` }, owned)
            sourceId = await createRecord(request, token, 'people', { firstName: 'Ui', lastName: `Surv${stamp}`, displayName: `Ui Src ${longValue}`, jobTitle: longValue }, owned)
          } else {
            survivorId = await createRecord(request, token, 'companies', { displayName: `Ui Surv Co ${stamp}`, legalName: `UiSurv${stamp}` }, owned)
            sourceId = await createRecord(request, token, 'companies', { displayName: `Ui Src Co ${longValue}`, legalName: longValue }, owned)
          }
          const { title } = await mergeAndFindNote(request, token, kind, survivorId, sourceId)
          await page.setViewportSize({ width: viewport.width, height: viewport.height })
          await openNoteTimeline(page, token, kind, survivorId)
          const header = page.getByText(title).first()
          await expect(header).toBeVisible()
          await expect(page.getByText('Values not kept').first()).toBeVisible()
          await expect(page.getByText(longValue, { exact: false }).first()).toBeVisible()
          await expectNoHorizontalOverflow(page, header)
        } finally {
          await cleanup(request, token, kind, owned)
        }
      })
    }
  }

  test('merge note header is localized from Accept-Language', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: string[] = []
    try {
      const survivorId = await createRecord(request, token, 'people', { firstName: 'Pl', lastName: `Surv${stamp}`, displayName: `Pl Surv${stamp}`, jobTitle: 'A' }, owned)
      const sourceId = await createRecord(request, token, 'people', { firstName: 'Pl', lastName: `Surv${stamp}`, displayName: `Pl Src${stamp}`, jobTitle: 'B' }, owned)
      const { title } = await mergeAndFindNote(request, token, 'people', survivorId, sourceId, {}, { 'Accept-Language': 'pl' })
      expect(title).toBe(`Scalono z Pl Src${stamp} (${sourceId})`)
    } finally {
      await cleanup(request, token, 'people', owned)
    }
  })
})
