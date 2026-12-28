import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import pg from 'pg'
import { reconcileAttachmentSizes } from '../reconcile-attachment-sizes.mjs'

test('rejects invalid scope before opening a database connection', () => {
  const script = new URL('../reconcile-attachment-sizes.mjs', import.meta.url)
  const result = spawnSync(process.execPath, [script.pathname, '--tenant', 'invalid'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Check the arguments/)
})

const fixtureDatabaseUrl = process.env.AKENEO_RECONCILE_TEST_DATABASE_URL

test('repairs only mapped local files in scope and reports driver mismatches', {
  skip: fixtureDatabaseUrl ? false : 'requires an isolated PostgreSQL fixture',
}, async () => {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const otherTenantId = randomUUID()
  const otherOrganizationId = randomUUID()
  const root = await mkdtemp(path.join(os.tmpdir(), 'akeneo-storage-'))
  const client = new pg.Client({ connectionString: fixtureDatabaseUrl, connectionTimeoutMillis: 5_000 })
  try {
    await client.connect()
    await client.query(`
      create temporary table attachments (
        id uuid primary key, tenant_id uuid, organization_id uuid, partition_code text,
        storage_driver text, storage_path text, file_size integer
      );
      create temporary table attachment_partitions (
        code text, tenant_id uuid, organization_id uuid, storage_driver text
      );
      create temporary table sync_external_id_mappings (
        tenant_id uuid, organization_id uuid, integration_id text, internal_entity_type text,
        internal_entity_id uuid, deleted_at timestamptz
      );
    `)

    const localDirectory = `org_${organizationId}/tenant_${tenantId}`
    const storedName = '123_0123456789ab_document.txt'
    const storedPath = `${localDirectory}/${storedName}`
    const missingPath = `${localDirectory}/123_1123456789ab_missing.txt`
    const linkPath = `${localDirectory}/123_2123456789ab_link.txt`
    const otherScopePath = `org_${otherOrganizationId}/tenant_${tenantId}/${storedName}`
    await mkdir(path.join(root, localDirectory), { recursive: true })
    await mkdir(path.join(root, path.dirname(otherScopePath)), { recursive: true })
    await writeFile(path.join(root, storedPath), 'stored bytes')
    await writeFile(path.join(root, otherScopePath), 'other organization bytes')
    await symlink(path.join(root, otherScopePath), path.join(root, linkPath))

    const partition = 'productsMedia'
    await client.query(`
      insert into attachment_partitions values
      ($1, null, null, 'local'), ($1, $2, null, 's3'), ($1, $2, $3, 'cloudflare-r2'),
      ($1, $2, $4, 'gcs'), ($1, $5, $3, 'azure-blob')
    `, [partition, tenantId, organizationId, otherOrganizationId, otherTenantId])

    async function addAttachment(overrides = {}) {
      const row = {
        id: randomUUID(), tenantId, organizationId, partition, driver: 'local',
        storagePath: storedPath, size: 2, integration: 'sync_akeneo', deletedAt: null, ...overrides,
      }
      await client.query('insert into attachments values ($1,$2,$3,$4,$5,$6,$7)',
        [row.id, row.tenantId, row.organizationId, row.partition, row.driver, row.storagePath, row.size])
      await client.query("insert into sync_external_id_mappings values ($1,$2,$3,'attachment',$4,$5)",
        [row.tenantId, row.organizationId, row.integration, row.id, row.deletedAt])
      return row
    }

    const historical = await addAttachment()
    const alreadyCorrect = await addAttachment({ size: 12 })
    const missing = await addAttachment({ storagePath: missingPath })
    const outOfScopePath = await addAttachment({ storagePath: otherScopePath })
    const linked = await addAttachment({ storagePath: linkPath })
    const excluded = [
      await addAttachment({ tenantId: otherTenantId }),
      await addAttachment({ organizationId: otherOrganizationId }),
      await addAttachment({ partition: 'privateAttachments' }),
      await addAttachment({ driver: 's3' }),
      await addAttachment({ integration: 'import_other' }),
      await addAttachment({ deletedAt: new Date() }),
    ]

    const options = { tenantId, organizationId, partition, root, apply: false }
    const findings = []
    const preview = await reconcileAttachmentSizes(client, options, (row) => findings.push(row))
    assert.deepEqual(preview, { scanned: 5, differences: 1, updated: 0, driverMismatches: 5, unresolved: 3 })
    const byId = new Map(findings.map((row) => [row.attachmentId, row]))
    assert.deepEqual(byId.get(historical.id).driverMismatch, { stored: 'local', partition: 'cloudflare-r2' })
    assert.deepEqual(byId.get(historical.id).size, { recorded: 2, stored: 12 })
    assert.equal(byId.get(missing.id).unresolved, 'missing_file')
    assert.equal(byId.get(outOfScopePath.id).unresolved, 'unexpected_storage_path')
    assert.equal(byId.get(linked.id).unresolved, 'unexpected_storage_path')

    const readAttachment = async (id) => (await client.query(
      'select file_size, storage_driver from attachments where id = $1', [id],
    )).rows[0]
    const readTenantUsage = async () => (await client.query(
      'select sum(file_size)::int as bytes from attachments where tenant_id = $1', [tenantId],
    )).rows[0].bytes
    assert.deepEqual(await readAttachment(historical.id), { file_size: 2, storage_driver: 'local' })
    const previousUsage = await readTenantUsage()

    const applied = await reconcileAttachmentSizes(client, { ...options, apply: true }, () => {})
    assert.equal(applied.updated, 1)
    assert.equal(await readTenantUsage(), previousUsage + 10)
    assert.deepEqual(await readAttachment(historical.id), { file_size: 12, storage_driver: 'local' })
    assert.deepEqual(await readAttachment(alreadyCorrect.id), { file_size: 12, storage_driver: 'local' })
    for (const row of [missing, outOfScopePath, linked, ...excluded]) {
      assert.deepEqual(await readAttachment(row.id), { file_size: row.size, storage_driver: row.driver })
    }
    const repeated = await reconcileAttachmentSizes(client, { ...options, apply: true }, () => {})
    assert.equal(repeated.updated, 0)
    assert.equal(repeated.differences, 0)
    assert.equal(await readTenantUsage(), previousUsage + 10)
  } finally {
    await client.end()
    await rm(root, { force: true, recursive: true })
  }
})
