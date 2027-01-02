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
  deleteEntityByPathIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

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
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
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

async function createOrgAuditableEntry(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  stamp: string,
  tag: string,
): Promise<{ dictionaryId: string; entryId: string; entryValue: string; actionLogId: string; undoToken: string }> {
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

  const entryValue = `qa_audit_scope_val_${tag}_${stamp}`
  const entryRes = await apiRequestWithSelectedOrg(
    request,
    'POST',
    `/api/dictionaries/${encodeURIComponent(dictionaryId)}/entries`,
    {
      token,
      selectedOrgId: organizationId,
      data: {
        value: entryValue,
        label: `QA AuditScope Entry ${tag} ${stamp}`,
      },
    },
  )
  expect(entryRes.status(), `create dictionary entry in ${tag}`).toBe(201)
  const entryBody = await readJsonSafe<{ id?: string }>(entryRes)
  const entryId = expectId(entryBody?.id, `entry id in ${tag}`)

  const logsRes = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${ACTIONS_PATH}?resourceId=${encodeURIComponent(entryId)}&pageSize=20`,
    { token, selectedOrgId: organizationId },
  )
  expect(logsRes.status(), `fetch action log in ${tag}`).toBe(200)
  const logsBody = await readJsonSafe<{
    items?: Array<{ id?: string; undoToken?: string | null; organizationId?: string | null; executionState?: string }>
  }>(logsRes)
  const match = logsBody?.items?.find((item) => item.organizationId === organizationId && item.undoToken)
  expect(match, `expected action log with undoToken in ${tag}`).toBeDefined()
  return {
    dictionaryId,
    entryId,
    entryValue,
    actionLogId: expectId(match?.id, `action log id in ${tag}`),
    undoToken: expectId(match?.undoToken, `undoToken in ${tag}`),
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
    await deleteEntityByPathIfExists(
      request,
      state.superadminToken,
      `/api/dictionaries/${encodeURIComponent(dict.id)}`,
    )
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
  test('enforces cross-org isolation, 422 stale selection cookie clear, empty-scope deny, and Org B read/export/undo/redo', async ({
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

      // Seed real auditable actions in Org A and Org B, plus access log rows in Org A and Org B.
      const entryA = await createOrgAuditableEntry(request, superadminToken, orgA, stamp, 'orga')
      cleanup.dictionaryIds.push({ id: entryA.dictionaryId, organizationId: orgA })
      const entryB = await createOrgAuditableEntry(request, superadminToken, orgB, stamp, 'orgb')
      cleanup.dictionaryIds.push({ id: entryB.dictionaryId, organizationId: orgB })

      const accessResourceA = randomUUID()
      const accessResourceB = randomUUID()
      cleanup.accessLogIds.push(
        await seedAccessLog({ tenantId, organizationId: orgA, actorUserId: superadminUserId, resourceId: accessResourceA }),
        await seedAccessLog({ tenantId, organizationId: orgB, actorUserId: superadminUserId, resourceId: accessResourceB }),
      )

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
      expect((actionsOrgBBody?.items ?? []).every((item) => item.organizationId === orgB)).toBe(true)

      const exportOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${EXPORT_PATH}?organizationId=${encodeURIComponent(orgA)}&limit=100`,
        { token: userOrgBWithHomeRole.token, selectedOrgId: orgB },
      )
      expect(exportOrgB.status(), 'GET /actions/export with authorized Org B must return 200').toBe(200)
      const exportCsv = await exportOrgB.text()
      expect(exportCsv, 'CSV export must contain Org B entry').toContain(entryB.entryValue)
      expect(exportCsv, 'CSV export must NOT leak home Org A entry').not.toContain(entryA.entryValue)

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

      // Cross-org undo attempt: Org B user cannot undo home Org A's undoToken.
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

      // Undo Org A as superadmin so Org A has an undone log ready to test cross-org redo denial.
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

      // Authorized redo in Org B succeeds.
      const validRedoB = await apiRequestWithSelectedOrg(request, 'POST', REDO_PATH, {
        token: userOrgBWithHomeRole.token,
        selectedOrgId: orgB,
        data: { logId: entryB.actionLogId },
      })
      expect(validRedoB.status(), 'authorized redo in Org B must return 200').toBe(200)

      // 2. Selecting unauthorized home orgA fails closed (403/422) on all 5 routes.
      for (const [label, method, path, data] of [
        ['GET /actions', 'GET', ACTIONS_PATH, undefined],
        ['GET /actions/export', 'GET', EXPORT_PATH, undefined],
        ['GET /access', 'GET', ACCESS_PATH, undefined],
        ['POST /actions/undo', 'POST', UNDO_PATH, { undoToken: entryB.undoToken }],
        ['POST /actions/redo', 'POST', REDO_PATH, { logId: entryB.actionLogId }],
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, method, path, {
          token: userOrgBWithHomeRole.token,
          selectedOrgId: orgA,
          ...(data ? { data } : {}),
        })
        expect([403, 422], `${label} selecting unauthorized home orgA must fail closed`).toContain(res.status())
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
          ['POST /actions/undo', UNDO_PATH, { undoToken: 'non-existent-token' }],
          ['POST /actions/redo', REDO_PATH, { logId: randomUUID() }],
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
        ['POST /actions/undo', 'POST', UNDO_PATH, { undoToken: entryA.undoToken }],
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
      const allOrgBItems = (await readJsonSafe<{ items?: Array<{ organizationId?: string | null }> }>(actionsAllOrgBOnly))?.items ?? []
      expect(allOrgBItems.every((item) => item.organizationId === orgB)).toBe(true)

      // 5. Explicitly empty organization scope (organizations: []) fails closed with 403 on all 5 routes.
      for (const [label, method, path, data] of [
        ['GET /actions', 'GET', ACTIONS_PATH, undefined],
        ['GET /actions/export', 'GET', EXPORT_PATH, undefined],
        ['GET /access', 'GET', ACCESS_PATH, undefined],
        ['POST /actions/undo', 'POST', UNDO_PATH, { undoToken: entryA.undoToken }],
        ['POST /actions/redo', 'POST', REDO_PATH, { logId: entryA.actionLogId }],
      ] as const) {
        const res = await apiRequestWithSelectedOrg(request, method, path, {
          token: userEmptyScope.token,
          selectedOrgId: orgA,
          ...(data ? { data } : {}),
        })
        expect(res.status(), `${label} with empty org scope must return 403`).toBe(403)
      }
    } finally {
      await cleanupFixtures(request, cleanup)
    }
  })
})
