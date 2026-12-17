import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { expect, type APIRequestContext } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import {
  deleteUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'

export const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
export const LEGAL_DOCUMENTS_PATH = '/api/content/legal-documents'
export const LEGAL_DOCUMENTS_CURRENT_PATH = '/api/content/legal-documents/current'
export const LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH = '/api/content/legal-documents/public-access'
export const LEGAL_DOCUMENT_DOMAINS_PATH = '/api/content/legal-document-domains'
export const LEGAL_ENTITY_PATH = '/api/directory/legal-entity'

export function uniqueStamp(): string {
  return `${Date.now()}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
}

export function buildHostHeaders(hostname: string): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Forwarded-Host': hostname,
  }
  const forceHostSecret = process.env.FORCE_HOST_SECRET?.trim()
  if (forceHostSecret) {
    headers['X-Force-Host'] = hostname
    headers['X-Force-Host-Secret'] = forceHostSecret
  }
  return headers
}

export async function fetchPublicLegalPage(
  pagePath: '/privacy' | '/terms',
  hostname?: string,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; html: string }> {
  return withCredentialIsolatedRequest(async (ctx) => {
    const headers: Record<string, string> = {
      ...(hostname ? buildHostHeaders(hostname) : {}),
      ...(extraHeaders ?? {}),
    }
    const res = await ctx.get(pagePath, { headers })
    return { status: res.status(), html: await res.text() }
  })
}

export type IsolatedTenantFixture = {
  tenantId: string
  organizationId: string
  userId: string
  email: string
  password: string
  token: string
}

export async function createIsolatedTenantActor(
  request: APIRequestContext,
  superadminToken: string,
  options: {
    label: string
    features: string[]
  },
): Promise<IsolatedTenantFixture> {
  const stamp = uniqueStamp()
  const email = `qa-${options.label}-${stamp}@example.test`
  const password = 'StrongSecret123!'

  const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superadminToken,
    data: { name: `QA ${options.label} ${stamp}` },
  })
  expect(tenantRes.status(), `create tenant (${options.label}) should return 201`).toBe(201)
  const tenantId = expectId(
    (await readJsonSafe<{ id?: string }>(tenantRes))?.id,
    'tenant create should return id',
  )

  const orgRes = await apiRequest(request, 'POST', '/api/directory/organizations', {
    token: superadminToken,
    headers: {
      Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__`,
    },
    data: { name: `QA Org ${options.label} ${stamp}`, tenantId },
  })
  expect(orgRes.status(), `create org (${options.label}) should return 201`).toBe(201)
  const organizationId = expectId(
    (await readJsonSafe<{ id?: string }>(orgRes))?.id,
    'organization create should return id',
  )

  const userRes = await apiRequest(request, 'POST', '/api/auth/users', {
    token: superadminToken,
    data: {
      email,
      password,
      organizationId,
      name: `QA ${options.label}`,
    },
  })
  expect(userRes.status(), `create user (${options.label}) should return 201`).toBe(201)
  const userId = expectId(
    (await readJsonSafe<{ id?: string }>(userRes))?.id,
    'user create should return id',
  )

  await withClient(async (client) => {
    await client.query(
      `insert into user_acls (id, user_id, tenant_id, features_json, organizations_json, is_super_admin, created_at)
       values (gen_random_uuid(), $1, $2, $3::jsonb, null, false, now())`,
      [userId, tenantId, JSON.stringify(options.features)],
    )
  })

  const token = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, email, password))
  return { tenantId, organizationId, userId, email, password, token }
}

export async function cleanupIsolatedTenantActor(
  request: APIRequestContext,
  superadminToken: string | null,
  fixture: IsolatedTenantFixture | null,
): Promise<void> {
  if (!fixture) return
  await withClient(async (client) => {
    await client.query('delete from legal_document_domains where tenant_id = $1', [fixture.tenantId])
    await client.query('delete from legal_documents where tenant_id = $1', [fixture.tenantId])
    await client.query('delete from module_configs where tenant_id = $1', [fixture.tenantId])
  }).catch(() => undefined)
  await deleteUserAclInDb(fixture.userId).catch(() => undefined)
  await deleteUserIfExists(request, superadminToken, fixture.userId).catch(() => undefined)
  await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/organizations', fixture.organizationId).catch(() => undefined)
  await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', fixture.tenantId).catch(() => undefined)
}

export async function hardDeleteLegalDocumentsById(ids: Array<string | null | undefined>): Promise<void> {
  const valid = ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (valid.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from legal_documents where id = any($1::uuid[])', [valid])
  })
}

export async function hardDeleteDomainBindingsById(ids: Array<string | null | undefined>): Promise<void> {
  const valid = ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (valid.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from legal_document_domains where id = any($1::uuid[])', [valid])
  })
}

export async function createAndPublishLegalDocument(
  request: APIRequestContext,
  token: string,
  input: {
    kind: string
    title: string
    markdown: string
    locale?: string
    scope?: 'tenant' | 'instance'
  },
): Promise<{ id: string; version: number; contentHash: string }> {
  const locale = input.locale ?? 'en'
  const createRes = await apiRequest(request, 'POST', LEGAL_DOCUMENTS_PATH, {
    token,
    data: {
      kind: input.kind,
      locales: { [locale]: { title: input.title, markdown: input.markdown } },
      ...(input.scope ? { scope: input.scope } : {}),
    },
  })
  expect(createRes.status(), `create ${input.kind} draft should return 201`).toBe(201)
  const created = await readJsonSafe<{ id?: string }>(createRes)
  const id = expectId(created?.id, 'created legal document id')

  const publishRes = await apiRequest(
    request,
    'POST',
    `${LEGAL_DOCUMENTS_PATH}/${encodeURIComponent(id)}/publish`,
    {
      token,
      data: input.scope ? { scope: input.scope } : {},
    },
  )
  expect(publishRes.status(), `publish ${input.kind} (${id}) should return 200`).toBe(200)
  const published = await readJsonSafe<{ id?: string; version?: number; contentHash?: string }>(publishRes)
  return {
    id,
    version: published?.version ?? 1,
    contentHash: published?.contentHash ?? '',
  }
}

export async function restorePublicAccessDefaultTenant(
  request: APIRequestContext,
  superadminToken: string,
  defaultTenantId: string | null,
): Promise<void> {
  const getRes = await apiRequest(request, 'GET', LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH, {
    token: superadminToken,
  })
  if (!getRes.ok()) return
  const current = await readJsonSafe<{ envOverride?: boolean; updatedAt?: string | null }>(getRes)
  if (current?.envOverride) return
  await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH, {
    token: superadminToken,
    data: {
      defaultTenantId,
      expectedUpdatedAt: current?.updatedAt ?? undefined,
    },
  })
}

export type CliRunResult = {
  code: number
  stdout: string
  stderr: string
}

export async function runMercatoCli(
  args: string[],
  extraEnv: Record<string, string | undefined> = {},
): Promise<CliRunResult> {
  const appRoot = resolveAppRoot()
  const cliScript = path.join(appRoot, 'scripts', 'mercato-cli.mjs')
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliScript, ...args], {
      cwd: appRoot,
      env: {
        ...process.env,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}
