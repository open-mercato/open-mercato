import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { getTokenContext } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-030: folders, sharing and per-feature permissions.
 *
 *  1. Shares for a user (view) and a role (edit); duplicate share 409 `share_exists`; unknown
 *     principal 400; public folders cannot be shared.
 *  2. A view share lets the grantee see and run the folder's report, but not change the folder
 *     or the report, nor add content.
 *  3. An edit share (through a role) lets the grantee rename the folder and manage the shares it
 *     grants itself, but never remove a share the folder owner granted.
 *  4. Public top-level folders: only `reports.admin` creates them; a non-admin cannot add a
 *     child to a public folder; a child must have the parent's visibility.
 *  5. Rename / move / cycle refusal / delete.
 *  6. Deleting a folder whose report has an active schedule is refused unless
 *     `withSchedules=true` (parent spec, API table).
 *  7. 403 for every write guarded by a feature the user lacks: share, export, materialise,
 *     embed.manage, dashboard run-as, schedule.
 *  8. Save-time field ACL: a report referencing a field the author may not see is refused (403).
 *  9. No organization in scope: writes answer 400.
 * 10. UI: "New folder" dialog (Cmd/Ctrl+Enter), "Share folder" dialog adds and removes a user,
 *     the grantee sees the folder under "Shared with me" and gets no share action.
 */

type FolderItem = { id: string; kind: string; name: string; parentFolderId?: string | null; ownedByViewer?: boolean; permission?: string; canShare?: boolean }
type ShareItem = { id: string; principalType: string; principalId: string; permission: string; grantedByUserId: string }

const PASSWORD = 'Tc030-Reports-2026!'

async function loginAs(page: Page, email: string, password: string) {
  await page.goto('/login')
  await page.locator('#email').fill(email)
  await page.locator('#password').fill(password)
  await page.getByRole('button', { name: /login|sign in/i }).first().click()
  await page.waitForURL(/\/backend(?:\/.*)?$/, { timeout: 30_000 })
}

async function listFolders(request: APIRequestContext, token: string): Promise<FolderItem[]> {
  const response = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
  expect(response.status()).toBe(200)
  return ((await response.json()) as { items: FolderItem[] }).items
}

test.describe('TC-REPORTS-030: folders, sharing and permissions', () => {
  test.describe.configure({ timeout: 240_000, retries: 0, mode: 'serial' })
  const stamp = Date.now().toString(36)
  const source = `qa-030-${stamp}`
  const viewerEmail = `tc030-viewer-${stamp}@example.com`
  const editorEmail = `tc030-editor-${stamp}@example.com`
  const viewerName = `TC030 Viewer ${stamp}`
  let token = ''
  let adminId = ''
  let viewerRoleId = ''
  let editorRoleId = ''
  let viewerId = ''
  let editorId = ''
  let viewerToken = ''
  let editorToken = ''
  let organizationId = ''
  let folderId = ''
  let reportId = ''
  let dashboardId = ''
  let viewerShareId = ''
  let roleShareId = ''
  const folderIds: string[] = []
  const reportIds: string[] = []
  const scheduleIds: string[] = []

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000)
    token = await getAuthToken(request)
    const context = getTokenContext(token)
    organizationId = context.organizationId
    adminId = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub as string

    // Viewer: author without share / export / materialise / embed / run-as; sees companies and
    // people but not their PII fields.
    const viewerRole = `TC030 viewer ${stamp}`
    viewerRoleId = await createRoleFixture(request, token, { name: viewerRole, tenantId: context.tenantId })
    await setRoleAclFeatures(request, token, {
      roleId: viewerRoleId,
      features: ['reports.view', 'reports.author', 'customers.people.view', 'customers.companies.view', 'customers.deals.view'],
    })
    viewerId = await createUserFixture(request, token, { email: viewerEmail, password: PASSWORD, organizationId, roles: [viewerRole], name: viewerName })

    // Editor: author + share, gets an edit share through its role.
    const editorRole = `TC030 editor ${stamp}`
    editorRoleId = await createRoleFixture(request, token, { name: editorRole, tenantId: context.tenantId })
    await setRoleAclFeatures(request, token, {
      roleId: editorRoleId,
      features: ['reports.view', 'reports.author', 'reports.share', 'customers.people.view', 'customers.companies.view', 'customers.deals.view'],
    })
    editorId = await createUserFixture(request, token, { email: editorEmail, password: PASSWORD, organizationId, roles: [editorRole] })

    viewerToken = await getAuthToken(request, viewerEmail, PASSWORD)
    editorToken = await getAuthToken(request, editorEmail, PASSWORD)

    const folder = await apiRequest(request, 'POST', '/api/reports/folders', { token, data: { kind: 'private', name: `TC030 shared ${source}` } })
    expect(folder.status(), await folder.text()).toBe(201)
    folderId = ((await folder.json()) as { id: string }).id
    folderIds.push(folderId)

    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: `TC030 report ${source}`,
        type: 'grouped',
        datasetId: 'customers.deals',
        definition: { type: 'grouped', fields: ['status'], groupBy: ['status'], measures: [{ field: 'id', aggregation: 'count', alias: 'deals' }], filters: [], sort: [] },
      },
    })
    expect(report.status(), await report.text()).toBe(201)
    reportId = ((await report.json()) as { id: string }).id
    reportIds.push(reportId)

    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: { folderId, name: `TC030 dashboard ${source}`, layout: { tiles: [] } },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    dashboardId = ((await dashboard.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    test.setTimeout(180_000)
    for (const id of scheduleIds) await deleteEntityByBody(request, token, '/api/reports/schedules', id)
    if (dashboardId) await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    for (const id of [...folderIds].reverse()) {
      await apiRequest(request, 'DELETE', `/api/reports/folders?id=${id}&withSchedules=true`, { token }).catch(() => undefined)
    }
    await deleteUserIfExists(request, token, viewerId)
    await deleteUserIfExists(request, token, editorId)
    await deleteRoleIfExists(request, token, viewerRoleId)
    await deleteRoleIfExists(request, token, editorRoleId)
  })

  test('shares for a user and a role; duplicates, unknown principals and public folders are refused', async ({ request }) => {
    const share = (data: Record<string, unknown>, as = token) => apiRequest(request, 'POST', '/api/reports/folder-shares', { token: as, data: { folderId, ...data } })

    const toViewer = await share({ principalType: 'user', principalId: viewerId, permission: 'view' })
    expect(toViewer.status(), await toViewer.text()).toBe(201)
    viewerShareId = ((await toViewer.json()) as { id: string }).id

    const toRole = await share({ principalType: 'role', principalId: editorRoleId, permission: 'edit' })
    expect(toRole.status(), await toRole.text()).toBe(201)
    roleShareId = ((await toRole.json()) as { id: string }).id

    const duplicate = await share({ principalType: 'user', principalId: viewerId, permission: 'edit' })
    expect(duplicate.status()).toBe(409)
    expect(await duplicate.text()).toContain('share_exists')

    const unknown = await share({ principalType: 'user', principalId: '00000000-0000-4000-8000-000000000000', permission: 'view' })
    expect(unknown.status()).toBe(400)
    expect(await unknown.text()).toContain('share_principal_not_found')

    const publicRoot = (await listFolders(request, token)).find((folder) => folder.kind === 'public' && !folder.parentFolderId)
    expect(publicRoot).toBeTruthy()
    const onPublic = await apiRequest(request, 'POST', '/api/reports/folder-shares', {
      token,
      data: { folderId: publicRoot!.id, principalType: 'user', principalId: viewerId, permission: 'view' },
    })
    expect(onPublic.status()).toBe(400)

    const listed = await apiRequest(request, 'GET', `/api/reports/folder-shares?folderId=${folderId}`, { token })
    expect(listed.status()).toBe(200)
    const items = ((await listed.json()) as { items: ShareItem[] }).items
    expect(items.map((item) => `${item.principalType}:${item.principalId}:${item.permission}`).sort()).toEqual(
      [`role:${editorRoleId}:edit`, `user:${viewerId}:view`].sort(),
    )
    expect(items.every((item) => item.grantedByUserId === adminId)).toBe(true)
  })

  test('a view share opens and runs the folder, but never edits it', async ({ request }) => {
    const seen = (await listFolders(request, viewerToken)).find((folder) => folder.id === folderId)
    expect(seen, 'the viewer sees the shared folder').toBeTruthy()
    expect(seen!.permission).toBe('view')
    expect(seen!.canShare).toBe(false)

    const run = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token: viewerToken, data: { mode: 'sync' } })
    expect(run.status(), await run.text()).toBe(200)

    const rename = await apiRequest(request, 'PUT', '/api/reports/folders', { token: viewerToken, data: { id: folderId, name: 'TC030 hijacked' } })
    expect(rename.status()).toBe(403)

    const addReport = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: viewerToken,
      data: {
        folderId,
        name: `TC030 viewer report ${source}`,
        type: 'summary',
        datasetId: 'customers.deals',
        definition: { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'deals' }], filters: [] },
      },
    })
    expect(addReport.status()).toBe(403)

    const editReport = await apiRequest(request, 'PUT', '/api/reports/reports', { token: viewerToken, data: { id: reportId, name: 'TC030 hijacked' } })
    expect(editReport.status()).toBe(403)

    const deleteReport = await apiRequest(request, 'DELETE', '/api/reports/reports', { token: viewerToken, data: { id: reportId } })
    expect(deleteReport.status()).toBe(403)

    const subfolder = await apiRequest(request, 'POST', '/api/reports/folders', {
      token: viewerToken,
      data: { kind: 'private', name: 'TC030 sub', parentFolderId: folderId },
    })
    expect(subfolder.status()).toBe(403)
    expect(await subfolder.text()).toContain('parent_folder_forbidden')
  })

  test('an edit share through a role renames the folder but never removes the owner\'s shares', async ({ request }) => {
    const seen = (await listFolders(request, editorToken)).find((folder) => folder.id === folderId)
    expect(seen?.permission).toBe('edit')
    expect(seen?.canShare).toBe(true)

    const rename = await apiRequest(request, 'PUT', '/api/reports/folders', { token: editorToken, data: { id: folderId, name: `TC030 renamed ${source}` } })
    expect(rename.status(), await rename.text()).toBe(200)

    const removeOwners = await apiRequest(request, 'DELETE', `/api/reports/folder-shares?id=${viewerShareId}`, { token: editorToken })
    expect(removeOwners.status(), 'an edit-share holder must not revoke a share the owner granted').toBe(403)

    // The editor shares the folder with the admin's own user and may remove that share again.
    const own = await apiRequest(request, 'POST', '/api/reports/folder-shares', {
      token: editorToken,
      data: { folderId, principalType: 'user', principalId: adminId, permission: 'view' },
    })
    expect(own.status(), await own.text()).toBe(201)
    const ownId = ((await own.json()) as { id: string }).id
    const removeOwn = await apiRequest(request, 'DELETE', `/api/reports/folder-shares?id=${ownId}`, { token: editorToken })
    expect(removeOwn.status(), await removeOwn.text()).toBe(200)

    // The owner can remove any share.
    const ownerRemoves = await apiRequest(request, 'DELETE', `/api/reports/folder-shares?id=${roleShareId}`, { token })
    expect(ownerRemoves.status()).toBe(200)
    const after = (await listFolders(request, editorToken)).find((folder) => folder.id === folderId)
    expect(after, 'without the share the editor no longer sees the private folder').toBeFalsy()
  })

  test('public folders: only reports.admin creates them; children keep the parent visibility', async ({ request }) => {
    const byEditor = await apiRequest(request, 'POST', '/api/reports/folders', { token: editorToken, data: { kind: 'public', name: `TC030 public ${source}` } })
    expect(byEditor.status()).toBe(403)

    const byAdmin = await apiRequest(request, 'POST', '/api/reports/folders', { token, data: { kind: 'public', name: `TC030 public ${source}` } })
    expect(byAdmin.status(), await byAdmin.text()).toBe(201)
    const publicId = ((await byAdmin.json()) as { id: string }).id
    folderIds.push(publicId)

    const viewerSees = (await listFolders(request, viewerToken)).find((folder) => folder.id === publicId)
    expect(viewerSees?.permission).toBe('view')

    const viewerChild = await apiRequest(request, 'POST', '/api/reports/folders', {
      token: viewerToken,
      data: { kind: 'private', name: 'TC030 child', parentFolderId: publicId },
    })
    expect([400, 403]).toContain(viewerChild.status())

    const mismatch = await apiRequest(request, 'POST', '/api/reports/folders', {
      token,
      data: { kind: 'private', name: 'TC030 mismatch', parentFolderId: publicId },
    })
    expect(mismatch.status()).toBe(400)
    expect(await mismatch.text()).toContain('parent_folder_kind_mismatch')

    const viewerRename = await apiRequest(request, 'PUT', '/api/reports/folders', { token: viewerToken, data: { id: publicId, name: 'TC030 nope' } })
    expect(viewerRename.status()).toBe(403)
  })

  test('rename, move, cycle refusal and delete', async ({ request }) => {
    const create = async (name: string, parentFolderId?: string) => {
      const response = await apiRequest(request, 'POST', '/api/reports/folders', {
        token,
        data: { kind: 'private', name, ...(parentFolderId ? { parentFolderId } : {}) },
      })
      expect(response.status(), await response.text()).toBe(201)
      const id = ((await response.json()) as { id: string }).id
      folderIds.push(id)
      return id
    }
    const a = await create(`TC030 A ${source}`)
    const b = await create(`TC030 B ${source}`)
    const c = await create(`TC030 C ${source}`, b)

    expect((await apiRequest(request, 'PUT', '/api/reports/folders', { token, data: { id: a, name: `TC030 A2 ${source}` } })).status()).toBe(200)
    expect((await apiRequest(request, 'PUT', '/api/reports/folders', { token, data: { id: b, parentFolderId: a } })).status()).toBe(200)

    const cycle = await apiRequest(request, 'PUT', '/api/reports/folders', { token, data: { id: a, parentFolderId: c } })
    expect(cycle.status()).toBe(409)
    expect(await cycle.text()).toContain('folder_cycle')
    const self = await apiRequest(request, 'PUT', '/api/reports/folders', { token, data: { id: a, parentFolderId: a } })
    expect(self.status()).toBe(409)

    const folders = await listFolders(request, token)
    expect(folders.find((folder) => folder.id === a)?.name).toBe(`TC030 A2 ${source}`)
    expect(folders.find((folder) => folder.id === b)?.parentFolderId).toBe(a)

    expect((await apiRequest(request, 'DELETE', `/api/reports/folders?id=${c}`, { token })).status()).toBe(200)
    expect((await listFolders(request, token)).some((folder) => folder.id === c)).toBe(false)
    expect((await apiRequest(request, 'DELETE', `/api/reports/folders?id=${c}`, { token })).status()).toBe(404)

    // Another user cannot delete the admin's private folder.
    expect((await apiRequest(request, 'DELETE', `/api/reports/folders?id=${a}`, { token: editorToken })).status()).toBe(403)
  })

  test('deleting a folder with an active schedule is refused unless withSchedules=true', async ({ request }) => {
    const folder = await apiRequest(request, 'POST', '/api/reports/folders', { token, data: { kind: 'private', name: `TC030 scheduled ${source}` } })
    expect(folder.status()).toBe(201)
    const scheduledFolderId = ((await folder.json()) as { id: string }).id
    folderIds.push(scheduledFolderId)
    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId: scheduledFolderId,
        name: `TC030 scheduled report ${source}`,
        type: 'summary',
        datasetId: 'customers.deals',
        definition: { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'deals' }], filters: [] },
      },
    })
    expect(report.status()).toBe(201)
    const scheduledReportId = ((await report.json()) as { id: string }).id
    reportIds.push(scheduledReportId)
    const schedule = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token,
      data: {
        reportId: scheduledReportId,
        name: `TC030 schedule ${source}`,
        cadence: 'daily@07:00',
        timezone: 'UTC',
        recipients: [{ type: 'email', email: `tc030-${stamp}@example.com` }],
        runAs: 'owner',
        enabled: true,
      },
    })
    expect(schedule.status(), await schedule.text()).toBe(201)
    const scheduledId = ((await schedule.json()) as { id: string }).id
    scheduleIds.push(scheduledId)

    const refused = await apiRequest(request, 'DELETE', `/api/reports/folders?id=${scheduledFolderId}`, { token })
    expect(refused.status(), 'a folder with an active schedule must not be deleted silently').toBe(409)
    const refusedBody = (await refused.json()) as { code?: string; activeSchedules?: number }
    expect(refusedBody.code).toBe('folder_has_active_schedules')
    expect(refusedBody.activeSchedules).toBe(1)
    expect((await listFolders(request, token)).some((entry) => entry.id === scheduledFolderId)).toBe(true)

    const forced = await apiRequest(request, 'DELETE', `/api/reports/folders?id=${scheduledFolderId}&withSchedules=true`, { token })
    expect(forced.status()).toBe(200)
    // The cascade takes the folder, its report and the report's schedule.
    expect((await listFolders(request, token)).some((entry) => entry.id === scheduledFolderId)).toBe(false)
    const reports = await apiRequest(request, 'GET', `/api/reports/reports?id=${scheduledReportId}&pageSize=1`, { token })
    expect(((await reports.json()) as { items: unknown[] }).items).toHaveLength(0)
    const schedules = await apiRequest(request, 'GET', '/api/reports/schedules?pageSize=100', { token })
    expect(((await schedules.json()) as { items: Array<{ id: string }> }).items.some((entry) => entry.id === scheduledId)).toBe(false)
  })

  test('every feature-guarded write answers 403 without its feature', async ({ request }) => {
    const calls: Array<[string, string, unknown?]> = [
      ['GET', `/api/reports/folder-shares?folderId=${folderId}`],
      ['POST', '/api/reports/folder-shares', { folderId, principalType: 'user', principalId: adminId, permission: 'view' }],
      ['GET', '/api/reports/share-principals'],
      ['POST', `/api/reports/reports/${reportId}/export`, { format: 'csv' }],
      ['GET', `/api/reports/reports/${reportId}/export?format=csv`],
      ['POST', `/api/reports/dashboards/${dashboardId}/export`, { format: 'pdf' }],
      ['PUT', `/api/reports/reports/${reportId}/materialization`, { enabled: true, refreshCadence: 'hourly' }],
      ['POST', `/api/reports/reports/${reportId}/materialization/refresh`, {}],
      ['POST', '/api/reports/embeds', { hostSpotId: 'detail:customers.company:after-header', artifactType: 'report', artifactId: reportId }],
      ['PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { mode: 'user', userId: adminId }],
      ['POST', '/api/reports/schedules', { reportId, name: 'TC030 nope', cadence: 'daily@07:00', timezone: 'UTC', recipients: [], runAs: 'owner' }],
      ['GET', '/api/reports/schedules'],
      ['GET', '/api/reports/snapshots'],
    ]
    for (const [method, path, data] of calls) {
      const response = await apiRequest(request, method, path, { token: viewerToken, ...(data === undefined ? {} : { data }) })
      expect(response.status(), `${method} ${path}`).toBe(403)
    }
  })

  test('save-time field ACL refuses a report that references a field the author may not see', async ({ request }) => {
    const myRoot = (await listFolders(request, viewerToken)).find((folder) => folder.kind === 'private' && folder.ownedByViewer)
    expect(myRoot, 'the viewer gets a My Reports root').toBeTruthy()
    const payload = (fields: string[]) => ({
      folderId: myRoot!.id,
      name: `TC030 pii ${source}`,
      type: 'flat_list',
      datasetId: 'customers.entities',
      definition: { type: 'flat_list', fields, filters: [], sort: [] },
    })
    const denied = await apiRequest(request, 'POST', '/api/reports/reports', { token: viewerToken, data: payload(['display_name', 'primary_email']) })
    expect(denied.status(), await denied.text()).toBe(403)
    expect(await denied.text()).toContain('primary_email')

    const allowed = await apiRequest(request, 'POST', '/api/reports/reports', { token: viewerToken, data: payload(['display_name']) })
    expect(allowed.status(), await allowed.text()).toBe(201)
    const ownId = ((await allowed.json()) as { id: string }).id
    reportIds.push(ownId)

    const update = await apiRequest(request, 'PUT', '/api/reports/reports', {
      token: viewerToken,
      data: { id: ownId, definition: { type: 'flat_list', fields: ['display_name', 'primary_phone'], filters: [], sort: [] } },
    })
    expect(update.status()).toBe(403)

    const filterOnPii = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: viewerToken,
      data: { ...payload(['display_name']), definition: { type: 'flat_list', fields: ['display_name'], filters: [{ kind: 'literal', field: 'primary_email', op: 'contains', value: '@' }], sort: [] } },
    })
    expect(filterOnPii.status(), 'filtering on a hidden field is refused too').toBe(403)
  })

  test('writes without an organization in scope answer 400', async ({ request }) => {
    const response = await request.fetch(`${process.env.BASE_URL ?? ''}/api/reports/folders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Cookie: 'om_selected_org=__all__' },
      data: { kind: 'private', name: `TC030 no org ${source}` },
    })
    expect(response.status()).toBe(400)
    expect(await response.text()).toContain('Organization scope required')
  })

  test('UI: new folder and share dialogs; the grantee sees it under "Shared with me"', async ({ page, browser, request }) => {
    const uiFolder = `TC030 UI ${source}`
    await login(page, 'admin')
    await page.goto('/backend/reports')
    await page.getByRole('button', { name: 'New folder' }).click()
    const createDialog = page.getByRole('dialog', { name: 'New folder' })
    await expect(createDialog).toBeVisible()
    await createDialog.getByLabel('Name').fill(uiFolder)
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
    await expect(createDialog).toBeHidden()
    const folderButton = page.getByRole('button', { name: uiFolder, exact: true })
    await expect(folderButton).toBeVisible()
    const created = (await listFolders(request, token)).find((folder) => folder.name === uiFolder)
    expect(created?.kind).toBe('private')
    folderIds.push(created!.id)

    // Escape closes the dialog without creating anything.
    await page.getByRole('button', { name: 'New folder' }).click()
    await createDialog.getByLabel('Name').fill(`${uiFolder} cancelled`)
    await page.keyboard.press('Escape')
    await expect(createDialog).toBeHidden()

    const row = page.locator('li').filter({ has: folderButton })
    await row.hover()
    await row.getByRole('button', { name: 'Share folder' }).click()
    const shareDialog = page.getByRole('dialog', { name: `Share "${uiFolder}"` })
    await expect(shareDialog).toBeVisible()
    await expect(shareDialog.getByText('Only you can see this folder.')).toBeVisible()
    await shareDialog.getByRole('combobox', { name: 'Who' }).click()
    await page.getByRole('option', { name: new RegExp(viewerName) }).click()
    await shareDialog.getByRole('combobox', { name: 'Permission' }).click()
    await page.getByRole('option', { name: 'Can view' }).click()
    await shareDialog.getByRole('button', { name: 'Share', exact: true }).click()
    await expect(shareDialog.getByRole('listitem').filter({ hasText: viewerName })).toContainText('Can view')
    // The shared user is no longer offered.
    await shareDialog.getByRole('combobox', { name: 'Who' }).click()
    await expect(page.getByRole('option', { name: new RegExp(viewerName) })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(shareDialog.getByRole('combobox', { name: 'Who' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(shareDialog).toBeHidden()

    // A list of folders in the sidebar check (no raw ids in the dialog list).
    await expect(page.getByText(viewerId)).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText(viewerId)

    const viewerContext = await browser.newContext()
    const viewerPage = await viewerContext.newPage()
    try {
      await loginAs(viewerPage, viewerEmail, PASSWORD)
      await viewerPage.goto('/backend/reports')
      const sharedGroup = viewerPage.getByRole('button', { name: /Shared with me/ })
      await expect(sharedGroup).toBeVisible({ timeout: 30_000 })
      const sharedFolder = viewerPage.getByRole('button', { name: new RegExp(`^${uiFolder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( \\(.+\\))?$`) })
      await expect(sharedFolder).toBeVisible()
      await expect(viewerPage.locator('li').filter({ has: sharedFolder }).getByRole('button', { name: 'Share folder' })).toHaveCount(0)
    } finally {
      await viewerContext.close()
    }

    // Remove the share in the dialog.
    await row.hover()
    await row.getByRole('button', { name: 'Share folder' }).click()
    await expect(shareDialog).toBeVisible()
    const shareRow = shareDialog.getByRole('listitem').filter({ hasText: viewerName })
    await shareRow.getByRole('button', { name: 'Remove access' }).click()
    await expect(shareDialog.getByText('Only you can see this folder.')).toBeVisible()
    await expect.poll(async () => {
      const response = await apiRequest(request, 'GET', `/api/reports/folder-shares?folderId=${created!.id}`, { token })
      return ((await response.json()) as { items: ShareItem[] }).items.length
    }).toBe(0)
  })
})
