import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import {
  apiRequest,
  getAuthToken,
  retryApiKeyVerification,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies, acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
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
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  redoByLogId,
  skipIfUndoTestsDisabled,
  undoByToken,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = {
  dependsOnModules: ['audit_logs', 'auth', 'directory', 'customers', 'catalog', 'api_keys', 'sales', 'warranty_claims', 'feature_toggles'],
}

type ActionListResponse = {
  items?: Array<{
    id: string
    commandId: string
    resourceId?: string | null
    undoToken?: string | null
    executionState?: string
  }>
}

test.describe('TC-AUDIT-REPLAY-AUTH: End-to-end audit replay authorization hardening (#10694)', () => {
  test.beforeAll(skipIfUndoTestsDisabled)

  test('blocks undo and redo with 403 and translated errors after user write feature is revoked', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminScope = getTokenScope(await getAuthToken(request, 'admin'))
    const tenantId = expectId(adminScope.tenantId, 'tenantId')
    const stamp = randomUUID()
    const password = `Aa1!${randomUUID()}`

    let orgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let companyId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, { name: `ReplayAuth Org ${stamp}`, tenantId })
      roleId = await createRoleFixture(request, superadminToken, { name: `replay-auth-role-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'customers.companies.manage',
          'customers.companies.view',
          'audit_logs.view_self',
          'audit_logs.undo_self',
          'audit_logs.redo_self',
        ],
        organizations: [orgId],
      })
      const email = `replay-user-${stamp}@example.test`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgId,
        roles: [roleId],
      })
      const userToken = await getAuthToken(request, email, password)

      // 1. Create a company while authorized
      const createRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/companies', {
        token: userToken,
        selectedOrgId: orgId,
        data: { displayName: `Replay Co ${stamp}` },
      })
      expect(createRes.status()).toBe(201)
      companyId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'companyId')
      const createOp = expectOperation(createRes, 'customers.companies.create')

      // 2. Revoke customers.companies.manage while keeping audit_logs.{view,undo,redo}_self
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['customers.companies.view', 'audit_logs.view_self', 'audit_logs.undo_self', 'audit_logs.redo_self'],
        organizations: [orgId],
      })

      // 3. Actions list returns the entry without pre-click canUndo/canRedo eligibility flags
      const actionsBeforeUndo = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceId=${encodeURIComponent(companyId)}&limit=10`,
        { token: userToken, selectedOrgId: orgId },
      )
      expect(actionsBeforeUndo.status()).toBe(200)
      const listBeforeUndo = await readJsonSafe<ActionListResponse>(actionsBeforeUndo)
      const createEntry = listBeforeUndo?.items?.find((item) => item.id === createOp.logId)
      expect(createEntry).toBeTruthy()
      expect(createEntry).not.toHaveProperty('canUndo')
      expect(createEntry).not.toHaveProperty('canRedo')

      // 4. Undo returns 403 with a clear message and leaves the company intact
      const deniedUndo = await undoByToken(request, userToken, createOp.undoToken)
      expect(deniedUndo.status()).toBe(403)
      const deniedUndoBody = await readJsonSafe<{ error?: string }>(deniedUndo)
      expect(deniedUndoBody?.error).toBe("You don't have permission to undo this change.")
      const checkCompany = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/customers/companies?ids=${encodeURIComponent(companyId)}`,
        { token: superadminToken, selectedOrgId: orgId },
      )
      expect(checkCompany.status()).toBe(200)
      const checkBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(checkCompany)
      expect(checkBody?.items?.some((item) => item.id === companyId)).toBe(true)

      // 5. Re-grant feature -> undo succeeds -> revoke again -> redo returns 403 with a clear message
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'customers.companies.manage',
          'customers.companies.view',
          'audit_logs.view_self',
          'audit_logs.undo_self',
          'audit_logs.redo_self',
        ],
        organizations: [orgId],
      })
      const undoneLogId = await undoOk(request, userToken, createOp.undoToken, 'authorized undo after re-grant')

      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['customers.companies.view', 'audit_logs.view_self', 'audit_logs.undo_self', 'audit_logs.redo_self'],
        organizations: [orgId],
      })

      const deniedRedo = await redoByLogId(request, userToken, undoneLogId)
      expect(deniedRedo.status()).toBe(403)
      const deniedRedoBody = await readJsonSafe<{ error?: string }>(deniedRedo)
      expect(deniedRedoBody?.error).toBe("You don't have permission to redo this change.")
      companyId = null
    } finally {
      if (companyId && orgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/companies?id=${encodeURIComponent(companyId)}`, {
          token: superadminToken,
          selectedOrgId: orgId,
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })

  test('blocks API key undo with 403 after role feature is revoked', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminScope = getTokenScope(await getAuthToken(request, 'admin'))
    const tenantId = expectId(adminScope.tenantId, 'tenantId')
    const stamp = randomUUID()

    let orgId: string | null = null
    let roleId: string | null = null
    let apiKeyId: string | null = null
    let companyId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, { name: `ReplayKey Org ${stamp}`, tenantId })
      roleId = await createRoleFixture(request, superadminToken, { name: `replay-key-role-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['customers.companies.manage', 'audit_logs.undo_self', 'audit_logs.redo_self'],
        organizations: [orgId],
      })

      const keyCreateRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/api_keys/keys', {
        token: superadminToken,
        selectedOrgId: orgId,
        data: {
          name: `Replay Auth Key ${stamp}`,
          roles: [roleId],
          organizationId: null,
        },
      })
      expect(keyCreateRes.status()).toBe(201)
      const keyBody = await readJsonSafe<{ id?: string; secret?: string }>(keyCreateRes)
      apiKeyId = expectId(keyBody?.id, 'apiKeyId')
      const apiKeySecret = expectId(keyBody?.secret, 'apiKeySecret')

      const created = await withCredentialIsolatedRequest(async (keyRequest) => {
        const res = await retryApiKeyVerification(() =>
          keyRequest.fetch('/api/customers/companies', {
            method: 'POST',
            headers: {
              'x-api-key': apiKeySecret,
              'Content-Type': 'application/json',
              Cookie: `om_selected_org=${orgId}`,
            },
            data: { displayName: `ApiKey Co ${stamp}` },
          }),
        )
        expect(res.status()).toBe(201)
        const id = expectId((await readJsonSafe<{ id?: string }>(res))?.id, 'companyId')
        const op = expectOperation(res, 'customers.companies.create')
        return { id, op }
      })
      companyId = created.id
      const createOp = created.op

      // Revoke company manage feature from the key's role
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['audit_logs.undo_self', 'audit_logs.redo_self'],
        organizations: [orgId],
      })

      const deniedKeyUndoStatus = await withCredentialIsolatedRequest(async (keyRequest) => {
        const res = await retryApiKeyVerification(() =>
          keyRequest.fetch('/api/audit_logs/audit-logs/actions/undo', {
            method: 'POST',
            headers: {
              'x-api-key': apiKeySecret,
              'Content-Type': 'application/json',
              Cookie: `om_selected_org=${orgId}`,
            },
            data: { undoToken: createOp.undoToken },
          }),
        )
        return res.status()
      })
      expect(deniedKeyUndoStatus).toBe(403)

      // Re-grant company manage feature -> API key undo succeeds with 200
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['customers.companies.manage', 'audit_logs.undo_self', 'audit_logs.redo_self'],
        organizations: [orgId],
      })

      const allowedKeyUndoStatus = await withCredentialIsolatedRequest(async (keyRequest) => {
        const res = await retryApiKeyVerification(() =>
          keyRequest.fetch('/api/audit_logs/audit-logs/actions/undo', {
            method: 'POST',
            headers: {
              'x-api-key': apiKeySecret,
              'Content-Type': 'application/json',
              Cookie: `om_selected_org=${orgId}`,
            },
            data: { undoToken: createOp.undoToken },
          }),
        )
        return res.status()
      })
      expect(allowedKeyUndoStatus).toBe(200)
      companyId = null
    } finally {
      if (companyId && orgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/companies?id=${encodeURIComponent(companyId)}`, {
          token: superadminToken,
          selectedOrgId: orgId,
        }).catch(() => undefined)
      }
      if (apiKeyId) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(apiKeyId)}`, {
          token: superadminToken,
        }).catch(() => undefined)
      }
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })

  test('requires unrestricted access for tenant-wide replay and allows an unrestricted tenant admin (#2398)', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const adminScope = getTokenScope(adminToken)
    const tenantId = expectId(adminScope.tenantId, 'tenantId')
    const stamp = randomUUID()
    const password = `Aa1!${randomUUID()}`

    let orgA: string | null = null
    let orgB: string | null = null
    let unrestrictedBaseRoleId: string | null = null
    let restrictedMgrRoleId: string | null = null
    let orgManagerUserId: string | null = null
    let priceKindId: string | null = null

    try {
      orgA = await createOrganizationFixture(request, superadminToken, { name: `TenantWide OrgA ${stamp}`, tenantId })
      orgB = await createOrganizationFixture(request, superadminToken, { name: `TenantWide OrgB ${stamp}`, tenantId })

      // Base role plus an organization-restricted manager role
      unrestrictedBaseRoleId = await createRoleFixture(request, superadminToken, { name: `tw-base-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unrestrictedBaseRoleId,
        features: ['audit_logs.view_self', 'audit_logs.undo_self'],
        organizations: null,
      })

      restrictedMgrRoleId = await createRoleFixture(request, superadminToken, { name: `tw-orgb-mgr-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: restrictedMgrRoleId,
        features: ['audit_logs.view_tenant', 'audit_logs.undo_tenant', 'catalog.settings.manage'],
        organizations: [orgB],
      })

      const orgManagerEmail = `org-manager-${stamp}@example.test`
      orgManagerUserId = await createUserFixture(request, superadminToken, {
        email: orgManagerEmail,
        password,
        organizationId: orgB,
        roles: [unrestrictedBaseRoleId, restrictedMgrRoleId],
      })
      const orgManagerToken = await getAuthToken(request, orgManagerEmail, password)

      // Admin creates a tenant-wide price kind
      const createPk = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/price-kinds', {
        token: adminToken,
        selectedOrgId: orgB,
        data: {
          code: `tw_${stamp.slice(0, 8)}`,
          title: `TenantWide PK ${stamp}`,
          displayMode: 'excluding-tax',
        },
      })
      expect(createPk.status()).toBe(201)
      priceKindId = expectId((await readJsonSafe<{ id?: string }>(createPk))?.id, 'priceKindId')
      const pkOp = expectOperation(createPk, 'catalog.priceKinds.create')

      // The organization-restricted manager is rejected (400 or 403)
      const orgManagerUndo = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: orgManagerToken,
        selectedOrgId: orgB,
        data: { undoToken: pkOp.undoToken },
      })
      expect([400, 403]).toContain(orgManagerUndo.status())

      // Unrestricted tenant admin with concrete Org A selected (#2398) MUST succeed
      const adminUndo = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: adminToken,
        selectedOrgId: orgA,
        data: { undoToken: pkOp.undoToken },
      })
      expect(adminUndo.status()).toBe(200)
      priceKindId = null
    } finally {
      if (priceKindId && orgB) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/catalog/price-kinds?id=${encodeURIComponent(priceKindId)}`, {
          token: superadminToken,
          selectedOrgId: orgB,
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, orgManagerUserId)
      await deleteRoleIfExists(request, superadminToken, restrictedMgrRoleId)
      await deleteRoleIfExists(request, superadminToken, unrestrictedBaseRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
      await deleteOrganizationIfExists(request, superadminToken, orgA)
    }
  })

  test('enforces split selfUndoFeatures vs undoFeatures on warranty_claims.claim.create', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminScope = getTokenScope(await getAuthToken(request, 'admin'))
    const tenantId = expectId(adminScope.tenantId, 'tenantId')
    const stamp = randomUUID()
    const password = `Aa1!${randomUUID()}`

    let orgId: string | null = null
    let creatorRoleId: string | null = null
    let peerRoleId: string | null = null
    let creatorUserId: string | null = null
    let peerUserId: string | null = null
    let claimId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, { name: `SplitClaim Org ${stamp}`, tenantId })
      creatorRoleId = await createRoleFixture(request, superadminToken, { name: `claim-creator-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: creatorRoleId,
        features: ['warranty_claims.claim.create', 'warranty_claims.claim.view', 'audit_logs.undo_self'],
        organizations: [orgId],
      })

      peerRoleId = await createRoleFixture(request, superadminToken, { name: `claim-peer-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: peerRoleId,
        features: ['warranty_claims.claim.create', 'warranty_claims.claim.view', 'audit_logs.undo_self', 'audit_logs.undo_tenant'],
        organizations: [orgId],
      })

      const creatorEmail = `claim-creator-${stamp}@example.test`
      creatorUserId = await createUserFixture(request, superadminToken, {
        email: creatorEmail,
        password,
        organizationId: orgId,
        roles: [creatorRoleId],
      })
      const peerEmail = `claim-peer-${stamp}@example.test`
      peerUserId = await createUserFixture(request, superadminToken, {
        email: peerEmail,
        password,
        organizationId: orgId,
        roles: [peerRoleId],
      })

      const creatorToken = await getAuthToken(request, creatorEmail, password)
      const peerToken = await getAuthToken(request, peerEmail, password)

      const createClaim = await apiRequestWithSelectedOrg(request, 'POST', '/api/warranty_claims', {
        token: creatorToken,
        selectedOrgId: orgId,
        data: {
          claimType: 'warranty',
          customerName: `Split Undo Claim ${stamp}`,
        },
      })
      expect(createClaim.status()).toBe(201)
      claimId = expectId((await readJsonSafe<{ id?: string }>(createClaim))?.id, 'claimId')
      const claimOp = expectOperation(createClaim, 'warranty_claims.claim.create')

      // Another actor with .create + undo_tenant (but NO .delete) gets 403
      const peerUndo = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: peerToken,
        selectedOrgId: orgId,
        data: { undoToken: claimOp.undoToken },
      })
      expect(peerUndo.status()).toBe(403)

      // Revoking .create from creator denies self-undo with 403
      await setRoleAclFeatures(request, superadminToken, {
        roleId: creatorRoleId,
        features: ['warranty_claims.claim.view', 'audit_logs.undo_self'],
        organizations: [orgId],
      })
      const revokedOwnUndo = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: creatorToken,
        selectedOrgId: orgId,
        data: { undoToken: claimOp.undoToken },
      })
      expect(revokedOwnUndo.status()).toBe(403)

      // Creator with .create + undo_self (no .delete) succeeds via selfUndoFeatures
      await setRoleAclFeatures(request, superadminToken, {
        roleId: creatorRoleId,
        features: ['warranty_claims.claim.create', 'warranty_claims.claim.view', 'audit_logs.undo_self'],
        organizations: [orgId],
      })
      const ownUndo = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: creatorToken,
        selectedOrgId: orgId,
        data: { undoToken: claimOp.undoToken },
      })
      expect(ownUndo.status()).toBe(200)
      claimId = null
    } finally {
      if (claimId && orgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/warranty_claims?id=${encodeURIComponent(claimId)}`, {
          token: superadminToken,
          selectedOrgId: orgId,
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, peerUserId)
      await deleteUserIfExists(request, superadminToken, creatorUserId)
      await deleteRoleIfExists(request, superadminToken, peerRoleId)
      await deleteRoleIfExists(request, superadminToken, creatorRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })

  test('keeps Undo button visible in Audit Logs UI and shows translated 403 refusal when functional role is removed while employee audit access remains', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminScope = getTokenScope(await getAuthToken(request, 'admin'))
    const tenantId = expectId(adminScope.tenantId, 'tenantId')
    const stamp = randomUUID()
    const password = `Aa1!${randomUUID()}`

    let orgId: string | null = null
    let baseRoleId: string | null = null
    let funcRoleId: string | null = null
    let userId: string | null = null
    let companyId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, { name: `ReplayUi Org ${stamp}`, tenantId })
      baseRoleId = await createRoleFixture(request, superadminToken, { name: `replay-ui-base-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: baseRoleId,
        features: ['audit_logs.view_self', 'audit_logs.undo_self', 'audit_logs.redo_self'],
        organizations: [orgId],
      })
      funcRoleId = await createRoleFixture(request, superadminToken, { name: `replay-ui-func-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: funcRoleId,
        features: ['customers.companies.manage', 'customers.companies.view'],
        organizations: [orgId],
      })

      const email = `replay-ui-${stamp}@example.test`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgId,
        roles: [baseRoleId, funcRoleId],
      })
      const userToken = await getAuthToken(request, email, password)

      const createRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/companies', {
        token: userToken,
        selectedOrgId: orgId,
        data: { displayName: `Replay UI Co ${stamp}` },
      })
      expect(createRes.status()).toBe(201)
      companyId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'companyId')
      const createOp = expectOperation(createRes, 'customers.companies.create')

      // Remove functional role while keeping base audit_logs role
      const removeRoleRes = await apiRequestWithSelectedOrg(request, 'PUT', '/api/auth/users', {
        token: superadminToken,
        selectedOrgId: orgId,
        data: { id: userId, roles: [baseRoleId] },
      })
      expect(removeRoleRes.status()).toBe(200)

      // Direct undo fails with 403
      const deniedUndo = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: userToken,
        selectedOrgId: orgId,
        data: { undoToken: createOp.undoToken },
      })
      expect(deniedUndo.status()).toBe(403)

      // Open /backend/audit-logs as the downgraded user: Undo button stays visible
      // (gated by audit_logs.undo_self), clicking it returns 403 with a clear translated
      // refusal message, and the company record remains intact.
      await acknowledgeGlobalNotices(page)
      await setAuthSessionCookies(page, userToken)
      await page.goto('/backend/audit-logs')
      const table = page.getByRole('table')
      await expect(table).toBeVisible({ timeout: 20000 })
      const createdRow = table.getByRole('row').filter({ hasText: companyId })
      await expect(createdRow).toBeVisible({ timeout: 20000 })
      const undoButton = createdRow.getByRole('button', { name: /undo/i })
      await expect(undoButton).toBeVisible({ timeout: 10000 })

      const undoResponsePromise = page.waitForResponse(
        (res) => res.url().includes('/api/audit_logs/audit-logs/actions/undo') && res.request().method() === 'POST',
      )
      await undoButton.click()
      const undoResponse = await undoResponsePromise
      expect(undoResponse.status()).toBe(403)
      await expect(page.getByText("You don't have permission to undo this change.")).toBeVisible({ timeout: 10000 })

      const stillThere = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/customers/companies?ids=${encodeURIComponent(companyId)}`,
        { token: superadminToken, selectedOrgId: orgId },
      )
      expect(stillThere.status()).toBe(200)
      const stillThereBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(stillThere)
      expect(stillThereBody?.items?.some((item) => item.id === companyId)).toBe(true)
    } finally {
      if (companyId && orgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/companies?id=${encodeURIComponent(companyId)}`, {
          token: superadminToken,
          selectedOrgId: orgId,
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, funcRoleId)
      await deleteRoleIfExists(request, superadminToken, baseRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })

  test('blocks undo and redo of a bulk command with 403 after the write feature is revoked', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminScope = getTokenScope(await getAuthToken(request, 'admin'))
    const tenantId = expectId(adminScope.tenantId, 'tenantId')
    const stamp = randomUUID()
    const password = `Aa1!${randomUUID()}`
    const viewFeatures = ['sales.orders.view', 'audit_logs.view_self', 'audit_logs.undo_self', 'audit_logs.redo_self']
    const bulkLineNames = [`Bulk A ${stamp}`, `Bulk B ${stamp}`]

    let orgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let orderId: string | null = null

    try {
      const createdOrgId = await createOrganizationFixture(request, superadminToken, { name: `ReplayBulk Org ${stamp}`, tenantId })
      orgId = createdOrgId
      const createdRoleId = await createRoleFixture(request, superadminToken, { name: `replay-bulk-${stamp}`, tenantId })
      roleId = createdRoleId
      const setFeatures = (features: string[]) =>
        setRoleAclFeatures(request, superadminToken, { roleId: createdRoleId, features, organizations: [createdOrgId] })
      await setFeatures([...viewFeatures, 'sales.orders.manage'])

      const email = `replay-bulk-${stamp}@example.test`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: createdOrgId,
        roles: [createdRoleId],
      })
      const userToken = await getAuthToken(request, email, password)

      const line = (name: string) => ({ currencyCode: 'USD', name, quantity: 1, unitPriceNet: 10, unitPriceGross: 10, taxRate: 0 })
      const createRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
        token: userToken,
        selectedOrgId: createdOrgId,
        data: { currencyCode: 'USD', lines: [line(`Seed ${stamp}`)] },
      })
      expect(createRes.status()).toBe(201)
      const createBody = await readJsonSafe<{ id?: string; orderId?: string }>(createRes)
      const createdOrderId = expectId(createBody?.id ?? createBody?.orderId, 'orderId')
      orderId = createdOrderId

      const readBulkLineNames = async (): Promise<string[]> => {
        const res = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `/api/sales/order-lines?orderId=${encodeURIComponent(createdOrderId)}&pageSize=100`,
          { token: superadminToken, selectedOrgId: createdOrgId },
        )
        expect(res.status()).toBe(200)
        const body = await readJsonSafe<{ items?: Array<{ name?: string | null }> }>(res)
        return (body?.items ?? []).map((item) => item.name ?? '').filter((name) => bulkLineNames.includes(name)).sort()
      }
      const bulkRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/order-lines/batch', {
        token: userToken,
        selectedOrgId: createdOrgId,
        data: { orderId: createdOrderId, lines: bulkLineNames.map(line) },
      })
      expect(bulkRes.status()).toBe(200)
      const bulkOp = expectOperation(bulkRes, 'sales.orders.lines.upsert_many')
      expect(bulkOp.commandId).toBe('sales.orders.lines.upsert_many')
      expect(await readBulkLineNames()).toEqual(bulkLineNames)

      await setFeatures(viewFeatures)
      expect((await undoByToken(request, userToken, bulkOp.undoToken)).status()).toBe(403)
      expect(await readBulkLineNames()).toEqual(bulkLineNames)

      await setFeatures([...viewFeatures, 'sales.orders.manage'])
      const undoneLogId = await undoOk(request, userToken, bulkOp.undoToken, 'authorized bulk undo after re-grant')
      expect(await readBulkLineNames()).toEqual([])

      await setFeatures(viewFeatures)
      expect((await redoByLogId(request, userToken, undoneLogId)).status()).toBe(403)
      expect(await readBulkLineNames()).toEqual([])
    } finally {
      if (orderId && orgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, {
          token: superadminToken,
          selectedOrgId: orgId,
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })

  test('keeps Undo and Redo visible in the Version History panel and shows translated 403 refusals when the write feature is revoked', async ({ page, request }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminScope = getTokenScope(await getAuthToken(request, 'admin'))
    const tenantId = expectId(adminScope.tenantId, 'tenantId')
    const stamp = randomUUID()
    const password = `Aa1!${randomUUID()}`
    const viewFeatures = ['customers.companies.view', 'audit_logs.view_self', 'audit_logs.undo_self', 'audit_logs.redo_self']
    const companyName = `Replay History Co ${stamp}`

    let orgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let companyId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, { name: `ReplayHistory Org ${stamp}`, tenantId })
      roleId = await createRoleFixture(request, superadminToken, { name: `replay-history-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [...viewFeatures, 'customers.companies.manage'],
        organizations: [orgId],
      })
      const email = `replay-history-${stamp}@example.test`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgId,
        roles: [roleId],
      })
      const userToken = await getAuthToken(request, email, password)

      const createRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/companies', {
        token: userToken,
        selectedOrgId: orgId,
        data: { displayName: companyName },
      })
      expect(createRes.status()).toBe(201)
      companyId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'companyId')

      const updateRes = await apiRequestWithSelectedOrg(request, 'PUT', '/api/customers/companies', {
        token: userToken,
        selectedOrgId: orgId,
        data: { id: companyId, displayName: `${companyName} renamed` },
      })
      expect(updateRes.status()).toBe(200)
      const updateOp = expectOperation(updateRes, 'customers.companies.update')
      await undoOk(request, userToken, updateOp.undoToken, 'undo rename so the panel has one undoable and one redoable entry')

      await acknowledgeGlobalNotices(page)
      await setAuthSessionCookies(page, userToken, { locale: 'en' })
      const openHistoryPanel = async () => {
        await page.goto(`/backend/customers/companies-v2/${companyId}`)
        await page.getByRole('button', { name: 'Version History' }).click()
        const dialog = page.getByRole('dialog', { name: 'Version History' })
        await expect(dialog.getByRole('button', { name: /Create company/ })).toBeVisible({ timeout: 20000 })
        await expect(dialog.getByRole('button', { name: /Update company/ })).toBeVisible()
        await expect(dialog.getByText(/Showing only your own changes/)).toBeVisible()
        return {
          undo: dialog.getByRole('button', { name: 'Undo last action', exact: true }),
          redo: dialog.getByRole('button', { name: 'Redo last action', exact: true }),
        }
      }

      const withPermission = await openHistoryPanel()
      await expect(withPermission.undo).toBeVisible()
      await expect(withPermission.redo).toBeVisible()

      await setRoleAclFeatures(request, superadminToken, { roleId, features: viewFeatures, organizations: [orgId] })

      const withoutPermission = await openHistoryPanel()
      await expect(withoutPermission.undo).toBeVisible()
      await expect(withoutPermission.redo).toBeVisible()

      const undoResponsePromise = page.waitForResponse((res) =>
        res.url().includes('/api/audit_logs/audit-logs/actions/undo') && res.request().method() === 'POST',
      )
      await withoutPermission.undo.click()
      const undoResponse = await undoResponsePromise
      expect(undoResponse.status()).toBe(403)
      await expect(page.getByText("You don't have permission to undo this change.")).toBeVisible({ timeout: 10000 })

      const redoResponsePromise = page.waitForResponse((res) =>
        res.url().includes('/api/audit_logs/audit-logs/actions/redo') && res.request().method() === 'POST',
      )
      await withoutPermission.redo.click()
      const redoResponse = await redoResponsePromise
      expect(redoResponse.status()).toBe(403)
      await expect(page.getByText("You don't have permission to redo this change.")).toBeVisible({ timeout: 10000 })

      // Verify company remains intact with its pre-rename display name
      const checkRes = await apiRequestWithSelectedOrg(request, 'GET', `/api/customers/companies?ids=${encodeURIComponent(companyId)}`, {
        token: superadminToken,
        selectedOrgId: orgId,
      })
      expect(checkRes.status()).toBe(200)
      const checkBody = await readJsonSafe<{ items?: Array<{ id?: string; display_name?: string; displayName?: string }> }>(checkRes)
      const companyItem = checkBody?.items?.find((item) => item.id === companyId)
      expect(companyItem).toBeDefined()
      expect(companyItem?.display_name ?? companyItem?.displayName).toBe(companyName)
    } finally {
      if (companyId && orgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/companies?id=${encodeURIComponent(companyId)}`, {
          token: superadminToken,
          selectedOrgId: orgId,
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })

  test('evaluates org-scoped replay against selected/target organization when selectedOrg differs from homeOrg', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminScope = getTokenScope(await getAuthToken(request, 'admin'))
    const tenantId = expectId(adminScope.tenantId, 'tenantId')
    const stamp = randomUUID()
    const password = `Aa1!${randomUUID()}`

    let homeOrgId: string | null = null
    let targetOrgId: string | null = null
    let homeRoleId: string | null = null
    let targetRoleId: string | null = null
    let userId: string | null = null
    let companyId: string | null = null

    try {
      homeOrgId = await createOrganizationFixture(request, superadminToken, { name: `ReplayHome Org ${stamp}`, tenantId })
      targetOrgId = await createOrganizationFixture(request, superadminToken, { name: `ReplayTarget Org ${stamp}`, tenantId })
      homeRoleId = await createRoleFixture(request, superadminToken, { name: `replay-home-role-${stamp}`, tenantId })
      targetRoleId = await createRoleFixture(request, superadminToken, { name: `replay-target-role-${stamp}`, tenantId })

      const auditFeatures = ['audit_logs.view_self', 'audit_logs.undo_self', 'audit_logs.redo_self', 'customers.companies.view']
      // User holds customers.companies.manage on BOTH orgs initially so they can create in targetOrgId
      await setRoleAclFeatures(request, superadminToken, {
        roleId: homeRoleId,
        features: [...auditFeatures, 'customers.companies.manage'],
        organizations: [homeOrgId],
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: targetRoleId,
        features: [...auditFeatures, 'customers.companies.manage'],
        organizations: [targetOrgId],
      })

      const email = `replay-multiorg-${stamp}@example.test`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: homeOrgId,
        roles: [homeRoleId, targetRoleId],
      })
      const userToken = await getAuthToken(request, email, password)

      // Create company in targetOrgId (selectedOrg !== homeOrg)
      const createRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/companies', {
        token: userToken,
        selectedOrgId: targetOrgId,
        data: { displayName: `MultiOrg Co ${stamp}` },
      })
      expect(createRes.status()).toBe(201)
      companyId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'companyId')
      const createOp = expectOperation(createRes, 'customers.companies.create')

      // Revoke customers.companies.manage in targetOrgId while KEEPING it in homeOrgId
      await setRoleAclFeatures(request, superadminToken, {
        roleId: targetRoleId,
        features: auditFeatures,
        organizations: [targetOrgId],
      })

      const deniedUndo = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: userToken,
        selectedOrgId: targetOrgId,
        data: { undoToken: createOp.undoToken },
      })
      expect(deniedUndo.status()).toBe(403)

      // Re-grant customers.companies.manage in targetOrgId while REVOKING it in homeOrgId:
      // undo & redo in targetOrgId must succeed even though homeOrgId lacks the feature.
      await setRoleAclFeatures(request, superadminToken, {
        roleId: homeRoleId,
        features: auditFeatures,
        organizations: [homeOrgId],
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: targetRoleId,
        features: [...auditFeatures, 'customers.companies.manage'],
        organizations: [targetOrgId],
      })

      const allowedUndo = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: userToken,
        selectedOrgId: targetOrgId,
        data: { undoToken: createOp.undoToken },
      })
      expect(allowedUndo.status()).toBe(200)
      const redoRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/audit_logs/audit-logs/actions/redo', {
        token: userToken,
        selectedOrgId: targetOrgId,
        data: { logId: createOp.logId },
      })
      expect(redoRes.status()).toBe(200)
    } finally {
      if (companyId && targetOrgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/companies?id=${encodeURIComponent(companyId)}`, {
          token: superadminToken,
          selectedOrgId: targetOrgId,
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, targetRoleId)
      await deleteRoleIfExists(request, superadminToken, homeRoleId)
      await deleteOrganizationIfExists(request, superadminToken, targetOrgId)
      await deleteOrganizationIfExists(request, superadminToken, homeOrgId)
    }
  })

  test('enforces requireSuperAdmin on global feature toggle replay (denies tenant admin, allows superadmin)', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminScope = getTokenScope(await getAuthToken(request, 'admin'))
    const tenantId = expectId(adminScope.tenantId, 'tenantId')
    const stamp = randomUUID().replace(/-/g, '').slice(0, 12)
    const password = `Aa1!${randomUUID()}`

    let orgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let toggleId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, { name: `ReplaySuperAdmin Org ${stamp}`, tenantId })
      roleId = await createRoleFixture(request, superadminToken, { name: `replay-non-sa-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'feature_toggles.global.manage',
          'feature_toggles.view',
          'audit_logs.view_self',
          'audit_logs.view_tenant',
          'audit_logs.undo_self',
          'audit_logs.undo_tenant',
          'audit_logs.redo_self',
          'audit_logs.redo_tenant',
        ],
        organizations: null,
      })
      const email = `replay-non-sa-${stamp}@example.test`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgId,
        roles: [roleId],
      })
      const nonSuperAdminToken = await getAuthToken(request, email, password)

      const createRes = await apiRequest(request, 'POST', '/api/feature_toggles/global', {
        token: superadminToken,
        data: {
          identifier: `replay_sa_gate_${stamp}`,
          name: `Replay SuperAdmin Gate ${stamp}`,
          type: 'boolean',
          defaultValue: false,
        },
      })
      expect(createRes.status()).toBe(201)
      toggleId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'toggleId')
      const createOp = expectOperation(createRes, 'feature_toggles.global.create')

      // Non-superadmin tenant admin holding feature_toggles.global.manage + audit_logs.undo_tenant is denied
      const nonSaUndo = await undoByToken(request, nonSuperAdminToken, createOp.undoToken)
      expect([400, 403]).toContain(nonSaUndo.status())

      // Superadmin succeeds on undo and redo
      const undoneLogId = await undoOk(request, superadminToken, createOp.undoToken, 'superadmin undo of global toggle')
      const saRedo = await redoByLogId(request, superadminToken, undoneLogId)
      expect(saRedo.status()).toBe(200)
    } finally {
      if (toggleId) {
        await apiRequest(request, 'DELETE', `/api/feature_toggles/global?id=${encodeURIComponent(toggleId)}`, {
          token: superadminToken,
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgId)
    }
  })
})
