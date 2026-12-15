import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  LEGAL_DOCUMENT_DOMAINS_PATH,
  LEGAL_ENTITY_PATH,
  cleanupIsolatedTenantActor,
  createIsolatedTenantActor,
  fetchPublicLegalPage,
  hardDeleteDomainBindingsById,
  runMercatoCli,
  uniqueStamp,
  type IsolatedTenantFixture,
} from './helpers/legalFixtures'

export const integrationMeta = {
  dependsOnModules: ['content', 'directory'],
}

/**
 * TC-CONTENT-006: Import CLI workflow (`directory set-legal-entity` + `content import-legal-documents --publish`).
 * - `--publish` into an unconfigured identity scope exits non-zero leaving drafts only.
 * - `set-legal-entity` then `import-legal-documents --publish` bakes tokens into published v1 visible on public page.
 * - Immediate re-run reports `unchanged` without creating a new version.
 * - Editing markdown creates v2 while v1 stays immutable with identical content_hash.
 */
test.describe('TC-CONTENT-006: Legal entity + document import CLI flow', () => {
  test('refuses --publish into an unconfigured identity scope and leaves drafts only', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'om-legal-import-gate-'))
    let tenant: IsolatedTenantFixture | null = null

    try {
      tenant = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-006-gate',
        features: ['content.legal_documents.view'],
      })

      writeFileSync(
        path.join(fixtureDir, 'privacy.en.md'),
        `# Privacy Policy\n\nController: {{controllerName}} — gate marker ${stamp}.\n`,
        'utf8',
      )
      writeFileSync(
        path.join(fixtureDir, 'terms.en.md'),
        `# Terms of Service\n\nService provided by {{controllerName}} — gate marker ${stamp}.\n`,
        'utf8',
      )

      const blockedImport = await runMercatoCli([
        'content',
        'import-legal-documents',
        '--dir',
        fixtureDir,
        '--scope',
        'tenant',
        '--tenant-id',
        tenant.tenantId,
        '--publish',
      ])
      expect(blockedImport.code, 'publish without legal entity must exit non-zero').not.toBe(0)

      const rowsAfterBlocked = await withClient(async (client) => {
        const res = await client.query<{ kind: string; status: string; version: number }>(
          `select kind, status, version from legal_documents where tenant_id = $1 and deleted_at is null order by kind, version`,
          [tenant!.tenantId],
        )
        return res.rows
      })
      expect(rowsAfterBlocked.length).toBeGreaterThanOrEqual(2)
      expect(rowsAfterBlocked.every((r) => r.status === 'draft')).toBe(true)
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true })
      await cleanupIsolatedTenantActor(request, superadminToken, tenant)
    }
  })

  test('runs set-legal-entity then import-legal-documents --publish and bakes tokens into public page', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'om-legal-import-bake-'))
    const entityFile = path.join(fixtureDir, 'legal-entity.json')
    const privacyFile = path.join(fixtureDir, 'privacy.en.md')
    const tenantHost = `tc-content-006-${stamp}.legal-it.example`
    const controllerName = `CLI Baked Controller ${stamp} Ltd.`
    const controllerEmail = `privacy-${stamp}@cli-baked.example`

    let tenant: IsolatedTenantFixture | null = null
    let bindingId: string | null = null

    try {
      tenant = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-006-bake',
        features: ['content.legal_documents.view'],
      })

      const bindRes = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { hostname: tenantHost, tenantId: tenant.tenantId },
      })
      expect(bindRes.status()).toBe(201)
      bindingId = expectId((await readJsonSafe<{ id?: string }>(bindRes))?.id, 'domain binding id')

      writeFileSync(
        entityFile,
        JSON.stringify({
          name: controllerName,
          email: controllerEmail,
          address: '42 Harbor Way, Example City',
          registration: `REG-${stamp}`,
        }),
        'utf8',
      )
      writeFileSync(
        privacyFile,
        `# Privacy Policy\n\nController: {{controllerName}} ({{controllerEmail}}) — marker ${stamp}-v1.\n`,
        'utf8',
      )

      const setEntity = await runMercatoCli([
        'directory',
        'set-legal-entity',
        '--file',
        entityFile,
        '--scope',
        'tenant',
        '--tenant-id',
        tenant.tenantId,
      ])
      expect(setEntity.code, `set-legal-entity failed: ${setEntity.stderr}\n${setEntity.stdout}`).toBe(0)

      const setEntityAgain = await runMercatoCli([
        'directory',
        'set-legal-entity',
        '--file',
        entityFile,
        '--scope',
        'tenant',
        '--tenant-id',
        tenant.tenantId,
      ])
      expect(setEntityAgain.code).toBe(0)
      expect(setEntityAgain.stdout).toContain('unchanged')

      const publishRun = await runMercatoCli([
        'content',
        'import-legal-documents',
        '--dir',
        fixtureDir,
        '--scope',
        'tenant',
        '--tenant-id',
        tenant.tenantId,
        '--kinds',
        'privacy',
        '--publish',
      ])
      expect(publishRun.code, `import --publish failed: ${publishRun.stderr}\n${publishRun.stdout}`).toBe(0)

      const rendered = await fetchPublicLegalPage('/privacy', tenantHost)
      expect(rendered.status).toBe(200)
      expect(rendered.html).toContain(`Controller: ${controllerName} (${controllerEmail}) — marker ${stamp}-v1.`)
      expect(rendered.html).not.toContain('data-testid="legal-sample-banner"')
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true })
      await hardDeleteDomainBindingsById([bindingId])
      await cleanupIsolatedTenantActor(request, superadminToken, tenant)
    }
  })

  test('deduplicates unchanged re-runs and increments to v2 while keeping v1 immutable and hash-stable', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'om-legal-import-ver-'))
    const privacyFile = path.join(fixtureDir, 'privacy.en.md')
    let tenant: IsolatedTenantFixture | null = null

    try {
      tenant = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-006-ver',
        features: ['content.legal_documents.view', 'directory.legal_entity.manage'],
      })

      const saveEntity = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: tenant.token,
        data: { name: `Versioned Controller ${stamp}`, email: `legal-${stamp}@ver.example` },
      })
      expect(saveEntity.status()).toBe(200)

      writeFileSync(
        privacyFile,
        `# Privacy Policy\n\nController: {{controllerName}} — v1 marker ${stamp}.\n`,
        'utf8',
      )

      const run1 = await runMercatoCli([
        'content',
        'import-legal-documents',
        '--dir',
        fixtureDir,
        '--scope',
        'tenant',
        '--tenant-id',
        tenant.tenantId,
        '--kinds',
        'privacy',
        '--publish',
      ])
      expect(run1.code, `import v1 failed: ${run1.stderr}\n${run1.stdout}`).toBe(0)

      const v1Rows = await withClient(async (client) => {
        const res = await client.query<{ version: number; status: string; content_hash: string }>(
          `select version, status, content_hash
             from legal_documents
            where tenant_id = $1 and kind = 'privacy' and deleted_at is null
            order by version asc`,
          [tenant!.tenantId],
        )
        return res.rows
      })
      expect(v1Rows).toHaveLength(1)
      expect(v1Rows[0].status).toBe('published')
      expect(v1Rows[0].version).toBe(1)
      const v1Hash = v1Rows[0].content_hash
      expect(v1Hash).toMatch(/^sha256:[a-f0-9]{64}$/)

      const run2 = await runMercatoCli([
        'content',
        'import-legal-documents',
        '--dir',
        fixtureDir,
        '--scope',
        'tenant',
        '--tenant-id',
        tenant.tenantId,
        '--kinds',
        'privacy',
        '--publish',
      ])
      expect(run2.code).toBe(0)
      expect(run2.stdout).toContain('unchanged')

      writeFileSync(
        privacyFile,
        `# Privacy Policy\n\nController: {{controllerName}} — v2 updated marker ${stamp}.\n`,
        'utf8',
      )

      const run3 = await runMercatoCli([
        'content',
        'import-legal-documents',
        '--dir',
        fixtureDir,
        '--scope',
        'tenant',
        '--tenant-id',
        tenant.tenantId,
        '--kinds',
        'privacy',
        '--publish',
      ])
      expect(run3.code).toBe(0)

      const allRows = await withClient(async (client) => {
        const res = await client.query<{ version: number; status: string; content_hash: string }>(
          `select version, status, content_hash
             from legal_documents
            where tenant_id = $1 and kind = 'privacy' and deleted_at is null
            order by version asc`,
          [tenant!.tenantId],
        )
        return res.rows
      })
      expect(allRows).toHaveLength(2)
      expect(allRows[0]).toMatchObject({ version: 1, status: 'published', content_hash: v1Hash })
      expect(allRows[1].version).toBe(2)
      expect(allRows[1].status).toBe('published')
      expect(allRows[1].content_hash).not.toBe(v1Hash)
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true })
      await cleanupIsolatedTenantActor(request, superadminToken, tenant)
    }
  })
})
