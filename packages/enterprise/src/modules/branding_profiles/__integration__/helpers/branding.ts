import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

// Valid 1x1 red PNG
export const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)
export const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}`

// Valid 1x1 blue PNG (distinct bytes / sha256)
export const TINY_PNG_ALT_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
  'base64',
)
export const TINY_PNG_ALT_DATA_URL = `data:image/png;base64,${TINY_PNG_ALT_BYTES.toString('base64')}`

// Valid 1x1 lossless WebP
export const TINY_WEBP_BYTES = Buffer.from(
  'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
  'base64',
)
export const TINY_WEBP_DATA_URL = `data:image/webp;base64,${TINY_WEBP_BYTES.toString('base64')}`

export function makeOversizedPngDataUrl(): string {
  const buf = Buffer.alloc(260 * 1024, 0)
  TINY_PNG_BYTES.copy(buf, 0)
  return `data:image/png;base64,${buf.toString('base64')}`
}

export const SVG_DATA_URL = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64')}`
export const SPOOFED_HTML_AS_PNG_DATA_URL = `data:image/png;base64,${Buffer.from('<html><body><script>alert(1)</script></body></html>').toString('base64')}`

export type CleanupList = Array<{
  name: string
  run: (request: APIRequestContext) => Promise<void>
}>

export async function runCleanups(
  request: APIRequestContext,
  cleanups: CleanupList,
): Promise<void> {
  for (const item of [...cleanups].reverse()) {
    try {
      await item.run(request)
    } catch {
      // Best-effort cleanup so earlier failures never mask subsequent teardowns
    }
  }
}

export async function isBrandingProfilesEnabled(
  request: APIRequestContext,
  token: string,
): Promise<boolean> {
  const res = await apiRequest(request, 'GET', '/api/branding_profiles/profile', { token })
  return res.status() !== 404
}

export type TenantBrandingFixture = {
  tenantId: string
  organizationId: string
  organizationSlug: string
  adminRoleId: string
  adminEmail: string
  adminPassword: string
  adminToken: string
  viewerEmail: string
  viewerPassword: string
  viewerToken: string
  noAccessEmail: string
  noAccessPassword: string
  noAccessToken: string
}

export const BRANDING_ADMIN_FEATURES = [
  'branding_profiles.view',
  'branding_profiles.manage',
  'audit_logs.undo_self',
  'audit_logs.redo_self',
  'dashboards.view',
  'directory.organizations.view',
  'directory.organizations.manage',
] as const

export async function createBrandingTenantFixture(
  request: APIRequestContext,
  superadminToken: string,
  cleanups: CleanupList,
  label: string,
): Promise<TenantBrandingFixture> {
  const suffix = `${label}-${randomUUID().slice(0, 8)}`
  const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superadminToken,
    data: { name: `QA Brand ${suffix}` },
  })
  expect(tenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
  const tenantId = expectId(
    (await readJsonSafe<{ id?: string }>(tenantRes))?.id,
    'Tenant fixture requires id',
  )

  cleanups.push({
    name: `branding db rows ${tenantId}`,
    run: () =>
      withClient(async (client) => {
        await client.query('delete from branding_profiles where tenant_id = $1', [tenantId])
        await client.query('delete from branding_logo_assets where tenant_id = $1', [tenantId])
      }),
  })
  cleanups.push({
    name: `tenant ${tenantId}`,
    run: async (req) => {
      await apiRequest(req, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
        token: superadminToken,
      })
    },
  })

  const organizationId = await createOrganizationFixture(request, superadminToken, {
    name: `QA Org ${suffix}`,
    tenantId,
  })
  const scopeHeaders = {
    Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}`,
  }
  cleanups.push({
    name: `org ${organizationId}`,
    run: async (req) => {
      await apiRequest(req, 'DELETE', '/api/directory/organizations', {
        token: superadminToken,
        headers: scopeHeaders,
        data: { id: organizationId },
      })
    },
  })

  // Ensure organization has a deterministic slug for portal SSR tests
  const organizationSlug = `brand-${suffix.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`
  await withClient(async (client) => {
    await client.query('update organizations set slug = $1 where id = $2', [
      organizationSlug,
      organizationId,
    ])
  })

  const createRoleAndUser = async (roleLabel: string, features: string[]) => {
    const roleId = await createRoleFixture(request, superadminToken, {
      name: `role-${roleLabel}-${suffix}`,
      tenantId,
    })
    cleanups.push({
      name: `role ${roleId}`,
      run: async (req) => {
        await apiRequest(req, 'DELETE', `/api/auth/roles?id=${encodeURIComponent(roleId)}`, {
          token: superadminToken,
          headers: scopeHeaders,
        })
      },
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features,
      organizations: [organizationId],
    })

    const email = `brand-${roleLabel}-${suffix}@example.test`
    const password = `QaBrand!${randomUUID().slice(0, 12)}`
    const userId = await createUserFixture(request, superadminToken, {
      email,
      password,
      organizationId,
      roles: [roleId],
    })
    cleanups.push({
      name: `user ${userId}`,
      run: async (req) => {
        await apiRequest(req, 'DELETE', `/api/auth/users?id=${encodeURIComponent(userId)}`, {
          token: superadminToken,
          headers: scopeHeaders,
        })
      },
    })
    const token = await withCredentialIsolatedRequest((isolated) =>
      getAuthToken(isolated, email, password),
    )
    return { roleId, email, password, token }
  }

  const admin = await createRoleAndUser('admin', [...BRANDING_ADMIN_FEATURES])
  const viewer = await createRoleAndUser('viewer', [
    'branding_profiles.view',
    'dashboards.view',
  ])
  const noAccess = await createRoleAndUser('noaccess', ['dashboards.view'])

  return {
    tenantId,
    organizationId,
    organizationSlug,
    adminRoleId: admin.roleId,
    adminEmail: admin.email,
    adminPassword: admin.password,
    adminToken: admin.token,
    viewerEmail: viewer.email,
    viewerPassword: viewer.password,
    viewerToken: viewer.token,
    noAccessEmail: noAccess.email,
    noAccessPassword: noAccess.password,
    noAccessToken: noAccess.token,
  }
}

export async function getBrandingProfile(request: APIRequestContext, token: string) {
  const res = await apiRequest(request, 'GET', '/api/branding_profiles/profile', { token })
  const body = await readJsonSafe<Record<string, unknown>>(res)
  return { status: res.status(), body, headers: res.headers(), res }
}

export async function saveBrandingProfile(
  request: APIRequestContext,
  token: string,
  payload: Record<string, unknown>,
  expectedUpdatedAt?: string | null,
) {
  const headers: Record<string, string> = {}
  if (expectedUpdatedAt) {
    headers[OPTIMISTIC_LOCK_HEADER_NAME] = expectedUpdatedAt
  }
  const res = await apiRequest(request, 'PUT', '/api/branding_profiles/profile', {
    token,
    data: payload,
    headers,
  })
  const body = await readJsonSafe<Record<string, unknown>>(res)
  return {
    status: res.status(),
    body,
    operation: deserializeOperationMetadata(res.headers()['x-om-operation']),
    res,
  }
}

export async function resetBrandingProfile(
  request: APIRequestContext,
  token: string,
  expectedUpdatedAt?: string | null,
) {
  const headers: Record<string, string> = {}
  if (expectedUpdatedAt) {
    headers[OPTIMISTIC_LOCK_HEADER_NAME] = expectedUpdatedAt
  }
  const res = await apiRequest(request, 'DELETE', '/api/branding_profiles/profile', {
    token,
    headers,
  })
  const body = await readJsonSafe<Record<string, unknown>>(res)
  return {
    status: res.status(),
    body,
    operation: deserializeOperationMetadata(res.headers()['x-om-operation']),
    res,
  }
}

export async function undoBrandingOperation(
  request: APIRequestContext,
  token: string,
  undoToken: string,
): Promise<APIResponse> {
  return apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
    token,
    data: { undoToken },
  })
}

export async function redoBrandingOperation(
  request: APIRequestContext,
  token: string,
  logId: string,
): Promise<APIResponse> {
  return apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/redo', {
    token,
    data: { logId },
  })
}
