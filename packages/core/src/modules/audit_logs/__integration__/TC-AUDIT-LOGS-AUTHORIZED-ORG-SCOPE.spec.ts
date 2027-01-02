import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  skipIfUndoTestsDisabled,
} from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'dictionaries', 'audit_logs'],
}

const ALL_ORGS = '__all__'
const ACTIONS_PATH = '/api/audit_logs/audit-logs/actions'
const EXPORT_PATH = '/api/audit_logs/audit-logs/actions/export'
const ACCESS_PATH = '/api/audit_logs/audit-logs/access'
const UNDO_PATH = '/api/audit_logs/audit-logs/actions/undo'
const REDO_PATH = '/api/audit_logs/audit-logs/actions/redo'

type CleanupState = {
  superadminToken: string | null
  dictionaryIds: Array<{ id: string; organizationId: string }>
  accessLogIds: string[]
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => /(?:^|;\s*)om_selected_org=;/i.test(value) && /max-age=0/i.test(value),
  )
}

async function seedAccessLog(input: {
  tenantId: string
  organizationId: string
  actorUserId: string
  resourceId: string
}): Promise<string> {
  return withClient(async (client) => {
    const res = await client.query(
      `insert into access_logs
         (resource_kind, resource_id, access_type, actor_user_id, tenant_id, organization_id, fields_json, context_json, created_at)
       values ('auth.user', $1, 'view', $2, $3, $4, '["email"]'::jsonb, '{}'::jsonb, now())
       returning id`,
      [input.resourceId, input.actorUserId, input.tenantId, input.organizationId],
    )
    return expectId(res.rows[0]?.id, 'seeded access log id')
  })
}

async function deleteAccessLogsByIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from access_logs where id = any($1::uuid[])', [ids])
  }).catch(() => undefined)
}

/**
 * Creates a dictionary + entry, then updates the entry's label via PATCH so
 * `dictionaries.entries.update` records a real diff in `changesJson` (surfaced
 * by `GET /actions/export`) and issues a fresh undoable/redoable operation.
 * Registers the dictionary in `cleanup` immediately after creation so partial
 * setup failures never leak fixtures.
 */
async function createOrgAuditableUpdate(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  stamp: string,
  tag: string,
  cleanup: CleanupState,
): Promise<{
  dictionaryId: string
  entryId: string
  updatedLabel: string
  actionLogId: string
  undoToken: string
}> {
  const dictRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/dictionaries', {
    token,
    selectedOrgId: organizationId,
    data: {
      key: `qa_audit_scope_${tag}_${stamp}`,
      name: `QA AuditScope Dict ${tag} ${stamp}`,
    },
  })
  expect(dictRes.status(), `create dictionary in ${tag}`).toBe(201)
  const dictBody = await readJsonSafe<{ id?: string }>(dictRes)
  const dictionaryId = expectId(dictBody?.id, `dictionary id in ${tag}`)
  cleanup.dictionaryIds.push({ id: dictionaryId, organizationId })

  const entryRes = await apiRequestWithSelectedOrg(
    request,
    'POST',
    `/api/dictionaries/${encodeURIComponent(dictionaryId)}/entries`,
    {
      token,
      selectedOrgId: organizationId,
      data: {
        value: `qa_audit_scope_val_${tag}_${stamp}`,
        label: `QA AuditScope Initial ${tag} ${stamp}`,
      },
    },
  )
  expect(entryRes.status(), `create dictionary entry in ${tag}`).toBe(201)
  const entryBody = await readJsonSafe<{ id?: string }>(entryRes)
  const entryId = expectId(entryBody?.id, `entry id in ${tag}`)

  const updatedLabel = `qa_audit_scope_updated_${tag}_${stamp}`
  const patchRes = await apiRequestWithSelectedOrg(
    request,
    'PATCH',
    `/api/dictionaries/${encodeURIComponent(dictionaryId)}/entries/${encodeURIComponent(entryId)}`,
    {
      token,
      selectedOrgId: organizationId,
      data: { label: updatedLabel },
    },
  )
  expect(patchRes.status(), `update dictionary entry in ${tag}`).toBe(200)
  const op = expectOperation(patchRes, `update dictionary entry in ${tag}`)

  return {
    dictionaryId,
    entryId,
    updatedLabel,
    actionLogId: expectId(op.logId, `update action log id in ${tag}`),
    undoToken: expectId(op.undoToken, `update undoToken in ${tag}`),
  }
}

async function cleanupFixtures(request: APIRequestContext, state: CleanupState): Promise<void> {
  await deleteAccessLogsByIds(state.accessLogIds)
  if (!state.superadminToken) return
  for (const dict of [...state.dictionaryIds].reverse()) {
    await apiRequestWithSelectedOrg(
      request,
      'DELETE',
      `/api/dictionaries/${encodeURIComponent(dict.id)}`,
      { token: state.superadminToken, selectedOrgId: dict.organizationId },
    ).catch(() => undefined)
  }
  for (const userId of [...state.userIds].reverse()) {
    await deleteUserIfExists(request, state.superadminToken, userId)
  }
  for (const roleId of [...state.roleIds].reverse()) {
    await deleteRoleIfExists(request, state.superadminToken, roleId)
  }
  for (const organizationId of [...state.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, state.superadminToken, organizationId)
  }
}

test.describe('TC-AUDIT-LOGS-AUTHORIZED-ORG-SCOPE: Audit Logs Authorized Organization Scope', () => {
  test.beforeAll(skipIfUndoTestsDisabled)

  test('enforces cross-org isolation, 422 stale selection cookie clear, empty-scope deny, superadmin behavior, and Org B read/export/undo/redo', async ({
    request,
  }) => {
    const stamp = `${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`
    const cleanup: CleanupState = {
      superadminToken: null,
      dictionaryIds: [],
      accessLogIds: [],
      userIds: [],
      roleIds: [],
      organizationIds: [],
    }

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const { tenantId, userId: superadminUserId } = getTokenScope(superadminToken)
      expect(tenantId, 'superadmin token must resolve tenantId').toBeTruthy()
      expect(superadminUserId, 'superadmin token must resolve userId').toBeTruthy()

      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA AuditScope OrgA ${stamp}`,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA AuditScope OrgB ${stamp}`,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA AuditScope OrgC ${stamp}`,
      })
      cleanup.organizationIds.push(orgC)

      // Seed real auditable update actions (with changesJson + undoToken) in Org A and Org B,
      // plus a second live action in Org A for unconsumed undo checks, plus access log rows.
      const entryA = await createOrgAuditableUpdate(request, superadminToken, orgA, stamp, 'orga', cleanup)
      const entryA2 = await createOrgAuditableUpdate(request, superadminToken, orgA, stamp, 'orga2', cleanup)
      const entryB = await createOrgAuditableUpdate(request, superadminToken, orgB, stamp, 'orgb', cleanup)

      const accessResourceA = randomUUID()
      const accessResourceB = randomUUID()
      const accessLogAId = await seedAccessLog({ tenantId, organizationId: orgA, actorUserId: superadminUserId, resourceId: accessResourceA })
      cleanup.accessLogIds.push(accessLogAId)
      const accessLogBId = await seedAccessLog({ tenantId, organizationId: orgB, actorUserId: superadminUserId, resourceId: accessResourceB })
      cleanup.accessLogIds.push(accessLogBId)

      const auditFeatures = [
        'audit_logs.view_self',
        'audit_logs.view_tenant',
        'audit_logs.undo_self',
        'audit_logs.undo_tenant',
        'audit_logs.redo_self',
        'audit_logs.redo_tenant',
        'dictionaries.view',
        'dictionaries.manage',
      ]

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          tenantId,
          name: `qa-audit-scope-${label}-${stamp}`,
        })
        cleanup.roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
        return roleId
      }

      const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
        const email = `qa-audit-scope-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(12).toString('hex')}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
          name: `QA AuditScope ${label}`,
        })
        cleanup.userIds.push(userId)
        const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
        return { userId, token }
      }

      // Role giving a non-audit feature in home orgA + audit features strictly in orgB.
      const roleHomeNonAudit = await createScopedRole('home-nonaudit', ['directory.organizations.view'], [orgA])
      const roleAuditOrgB = await createScopedRole('audit-orgb', auditFeatures, [orgB])
      const roleEmptyScope = await createScopedRole('audit-empty', auditFeatures, [])

      const userOrgBWithHomeRole = await createScopedUser('orgb-with-home', orgA, [roleHomeNonAudit, roleAuditOrgB])
      const userOrgBNoHomeRole = await createScopedUser('orgb-no-home', orgA, [roleAuditOrgB])
      const userEmptyScope = await createScopedUser('empty-scope', orgA, [roleEmptyScope])

      // 1. Authorized Org B works and never leaks home Org A across actions, export, access, undo, redo.
      const actionsOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${ACTIONS_PATH}?organizationId=${encodeURIComponent(orgA)}&pageSize=100`,
        { token: userOrgBWithHomeRole.token, selectedOrgId: orgB },
      )
      expect(actionsOrgB.status(), 'GET /actions with authorized Org B must return 200').toBe(200)
      const actionsOrgBBody = await readJsonSafe<{ items?: Array<{ id?: string; organizationId?: string | null }> }>(actionsOrgB)
      const actionIdsOrgB = (actionsOrgBBody?.items ?? []).map((item) => item.id)
      expect(actionIdsOrgB, 'Org B action log must be visible').toContain(entryB.actionLogId)
      expect(actionIdsOrgB, 'Home Org A action log must NOT leak when ?organizationId=orgA is passed').not.toContain(entryA.actionLogId)
      expect((actionsOrgBBody?.items ?? []).length).toBeGreaterThan(0)
      expect((actionsOrgBBody?.items ?? []).every((item) => item.organizationId === orgB)).toBe(true)

      const exportOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${EXPORT_PATH}?organizationId=${encodeURIComponent(orgA)}&limit=100`,
        { token: userOrgBWithHomeRole.token, selectedOrgId: orgB },
      )
      expect(exportOrgB.status(), 'GET /actions/export with authorized Org B must return 200').toBe(200)
      const exportCsv = await exportOrgB.text()
      expect(exportCsv, 'CSV export must contain Org B updated label').toContain(entryB.updatedLabel)
      expect(exportCsv, 'CSV export must NOT leak home Org A updated label').not.toContain(entryA.updatedLabel)

      const accessOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${ACCESS_PATH}?actorScope=all&organizationId=${encodeURIComponent(orgA)}&pageSize=100`,
        { token: userOrgBWithHomeRole.token, selectedOrgId: orgB },
      )
      expect(accessOrgB.status(), 'GET /access with authorized Org B must return 200').toBe(200)
      const accessOrgBBody = await readJsonSafe<{ items?: Array<{ resourceId?: string; organizationId?: string | null }> }>(accessOrgB)
      const accessResourceIds = (accessOrgBBody?.items ?? []).map((item) => item.resourceId)
      expect(accessResourceIds, 'Org B access log must be visible').toContain(accessResourceB)
      expect(accessResourceIds, 'Home Org A access log must NOT leak').not.toContain(accessResourceA)

      // Cross-org undo attempt: Org B user cannot undo home Org A's live undoToken.
      const crossOrgUndo = await apiRequestWithSelectedOrg(request, 'POST', UNDO_PATH, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
        data: { undoToken: entryA.undoToken },
      })
      expect(crossOrgUndo.status(), 'cross-org undo of home Org A token must fail closed').toBe(400)

      // Authorized undo in Org B succeeds.
      const validUndoB = await apiRequestWithSelectedOrg(request, 'POST', UNDO_PATH, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
        data: { undoToken: entryB.undoToken },
      })
      expect(validUndoB.status(), 'authorized undo in Org B must return 200').toBe(200)

      // Undo entryA as superadmin so entryA is in `undone` state while entryA2 stays `done`.
      const superadminUndoA = await apiRequestWithSelectedOrg(request, 'POST', UNDO_PATH, {
        token: superadminToken,
        selectedOrgId: orgA,
        data: { undoToken: entryA.undoToken },
      })
      expect(superadminUndoA.status(), 'superadmin undo of Org A log should succeed').toBe(200)

      // Cross-org redo attempt: Org B user cannot redo home Org A's undone log.
      const crossOrgRedo = await apiRequestWithSelectedOrg(request, 'POST', REDO_PATH, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
        data: { logId: entryA.actionLogId },
      })
      expect(crossOrgRedo.status(), 'cross-org redo of home Org A log must fail closed').toBe(400)

      // Authorized redo in Org B succeeds and yields a fresh unconsumed undoToken for subsequent checks.
      const validRedoB = await apiRequestWithSelectedOrg(request, 'POST', REDO_PATH, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
        data: { logId: entryB.actionLogId },
      })
      expect(validRedoB.status(), 'authorized redo in Org B must return 200').toBe(200)
      const validRedoBBody = await readJsonSafe<{ logId?: string | null; undoToken?: string | null }>(validRedoB)
      const freshOrgBUndoToken = expectId(validRedoBBody?.undoToken, 'fresh Org B undoToken after redo')
      const freshOrgBLogId = expectId(validRedoBBody?.logId, 'fresh Org B logId after redo')

      // 2. Selecting unauthorized home orgA fails closed with strict 403 and no cookie clear on all 5 routes
      //    (using live unconsumed tokens/logs).
      for (const [label, method, path, data] of [
        ['GET /actions', 'GET', ACTIONS_PATH, undefined],
        ['GET /actions/export', 'GET', EXPORT_PATH, undefined],
        ['GET /access', 'GET', ACCESS_PATH, undefined],
        ['POST /actions/undo', 'POST', UNDO_PATH, { undoToken: freshOrgBUndoToken }],
        ['POST /actions/redo', 'POST', REDO_PATH, { logId: entryA.actionLogId }],
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, method, path, {
          token: userOrgBWithHomeRole.token,
          selectedOrgId: orgA,
          ...(data ? { data } : {}),
        })
        expect(res.status(), `${label} selecting unauthorized home orgA must return 403`).toBe(403)
        expect(hasExpiredSelectedOrgCookie(res), `${label} feature-rejected 403 must NOT clear cookie`).toBe(false)
      }

      // 3. Stale / unauthorized selected org returns 422 organization_selection_invalid
      //    with Set-Cookie clear on GET and without Set-Cookie clear on POST.
      const staleOrgId = randomUUID()
      for (const targetOrg of [staleOrgId, orgC]) {
        for (const [label, path] of [
          ['GET /actions', ACTIONS_PATH],
          ['GET /actions/export', EXPORT_PATH],
          ['GET /access', ACCESS_PATH],
        ] as const) {
          const res = await apiRequestWithSelectedOrg(request, 'GET', path, {
            token: userOrgBNoHomeRole.token,
            selectedOrgId: targetOrg,
          })
          expect(res.status(), `${label} with rejected org must return 422`).toBe(422)
          const body = await readJsonSafe<{ code?: string }>(res)
          expect(body?.code).toBe('organization_selection_invalid')
          expect(hasExpiredSelectedOrgCookie(res), `${label} 422 must clear om_selected_org cookie`).toBe(true)
        }

        for (const [label, path, data] of [
          ['POST /actions/undo', UNDO_PATH, { undoToken: freshOrgBUndoToken }],
          ['POST /actions/redo', REDO_PATH, { logId: entryA.actionLogId }],
        ] as const) {
          const res = await apiRequestWithSelectedOrg(request, 'POST', path, {
            token: userOrgBNoHomeRole.token,
            selectedOrgId: targetOrg,
            data,
          })
          expect(res.status(), `${label} with rejected org must return 422`).toBe(422)
          const body = await readJsonSafe<{ code?: string }>(res)
          expect(body?.code).toBe('organization_selection_invalid')
          expect(hasExpiredSelectedOrgCookie(res), `${label} POST 422 must NOT clear om_selected_org cookie`).toBe(false)
        }
      }

      // 4. All-organizations selection never falls back to unauthorized home orgA.
      for (const [label, method, path, data] of [
        ['GET /actions', 'GET', ACTIONS_PATH, undefined],
        ['GET /actions/export', 'GET', EXPORT_PATH, undefined],
        ['GET /access', 'GET', ACCESS_PATH, undefined],
        ['POST /actions/undo', 'POST', UNDO_PATH, { undoToken: entryA2.undoToken }],
        ['POST /actions/redo', 'POST', REDO_PATH, { logId: entryA.actionLogId }],
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, method, path, {
          token: userOrgBWithHomeRole.token,
          selectedOrgId: ALL_ORGS,
          ...(data ? { data } : {}),
        })
        expect(res.status(), `${label} under __all__ when home orgA lacks audit feature must return 403`).toBe(403)
      }

      const actionsAllOrgBOnly = await apiRequestWithSelectedOrg(request, 'GET', `${ACTIONS_PATH}?pageSize=100`, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(actionsAllOrgBOnly.status()).toBe(200)
      const allOrgBItems = (await readJsonSafe<{ items?: Array<{ id?: string; organizationId?: string | null }> }>(actionsAllOrgBOnly))?.items ?? []
      expect(allOrgBItems.length, 'Org B user under __all__ must see Org B logs').toBeGreaterThan(0)
      expect(allOrgBItems.map((item) => item.id)).toContain(freshOrgBLogId)
      expect(allOrgBItems.map((item) => item.id)).not.toContain(entryA2.actionLogId)
      expect(allOrgBItems.every((item) => item.organizationId === orgB)).toBe(true)

      // Under __all__, userOrgBNoHomeRole cannot undo/redo home Org A, but can undo/redo authorized Org B.
      const allOrgsCrossUndo = await apiRequestWithSelectedOrg(request, 'POST', UNDO_PATH, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
        data: { undoToken: entryA2.undoToken },
      })
      expect(allOrgsCrossUndo.status(), 'Org B user under __all__ must NOT undo home Org A').toBe(400)

      const allOrgsCrossRedo = await apiRequestWithSelectedOrg(request, 'POST', REDO_PATH, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
        data: { logId: entryA.actionLogId },
      })
      expect(allOrgsCrossRedo.status(), 'Org B user under __all__ must NOT redo home Org A').toBe(400)

      const allOrgsValidUndoB = await apiRequestWithSelectedOrg(request, 'POST', UNDO_PATH, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
        data: { undoToken: freshOrgBUndoToken },
      })
      expect(allOrgsValidUndoB.status(), 'Org B user under __all__ should undo Org B').toBe(200)

      const allOrgsValidRedoB = await apiRequestWithSelectedOrg(request, 'POST', REDO_PATH, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
        data: { logId: freshOrgBLogId },
      })
      expect(allOrgsValidRedoB.status(), 'Org B user under __all__ should redo Org B').toBe(200)

      // 5. Explicitly empty organization scope (organizations: []) fails closed with 403 on all 5 routes.
      for (const [label, method, path, data] of [
        ['GET /actions', 'GET', ACTIONS_PATH, undefined],
        ['GET /actions/export', 'GET', EXPORT_PATH, undefined],
        ['GET /access', 'GET', ACCESS_PATH, undefined],
        ['POST /actions/undo', 'POST', UNDO_PATH, { undoToken: entryA2.undoToken }],
        ['POST /actions/redo', 'POST', REDO_PATH, { logId: entryA.actionLogId }],
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, method, path, {
          token: userEmptyScope.token,
          selectedOrgId: orgA,
          ...(data ? { data } : {}),
        })
        expect(res.status(), `${label} with empty org scope must return 403`).toBe(403)
      }

      // 6. Superadmin preserves authorized Org B + __all__ reads and still fails closed with 422 on stale selection.
      const superadminAllActions = await apiRequestWithSelectedOrg(request, 'GET', `${ACTIONS_PATH}?pageSize=100`, {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
      })
      expect(superadminAllActions.status(), 'superadmin GET /actions under __all__ must succeed').toBe(200)

      const superadminStaleGet = await apiRequestWithSelectedOrg(request, 'GET', ACTIONS_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
      })
      expect(superadminStaleGet.status(), 'superadmin stale org GET /actions must return 422').toBe(422)
      expect(hasExpiredSelectedOrgCookie(superadminStaleGet), 'superadmin stale GET 422 must clear cookie').toBe(true)

      const superadminStalePost = await apiRequestWithSelectedOrg(request, 'POST', UNDO_PATH, {
        token: superadminToken,
        selectedOrgId: staleOrgId,
        data: { undoToken: entryA2.undoToken },
      })
      expect(superadminStalePost.status(), 'superadmin stale org POST /undo must return 422').toBe(422)
      expect(hasExpiredSelectedOrgCookie(superadminStalePost), 'superadmin stale POST 422 must NOT clear cookie').toBe(false)
    } finally {
      await cleanupFixtures(request, cleanup)
    }
  })
})
