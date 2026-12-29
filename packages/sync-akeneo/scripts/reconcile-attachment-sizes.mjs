import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import pg from 'pg'
import { z } from 'zod'

const scopeId = z.tuple([z.uuid().toLowerCase()])
const PARTITIONS = ['productsMedia', 'privateAttachments']
const MAX_ATTACHMENT_FILE_SIZE = 2_147_483_647

const scopedLocalAkeneoAttachment = `
  a.tenant_id = $1 and a.organization_id = $2 and a.partition_code = $3
  and a.storage_driver = 'local'
  and exists (
    select 1 from sync_external_id_mappings m
    where m.tenant_id = a.tenant_id and m.organization_id = a.organization_id
      and m.integration_id = 'sync_akeneo' and m.internal_entity_type = 'attachment'
      and m.internal_entity_id = a.id and m.deleted_at is null
  )
`

async function storedFileSize(partitionRoot, scopeDirectory, storagePath) {
  const segments = storagePath.split('/')
  const fileName = segments[2]
  if (segments.length !== 3 || segments.slice(0, 2).join('/') !== scopeDirectory
      || !/^[0-9]+_[a-f0-9]{12}_[a-zA-Z0-9._-]+$/.test(fileName)) {
    return { reason: 'unexpected_storage_path' }
  }

  const expectedDirectory = path.join(partitionRoot, scopeDirectory)
  try {
    if (await realpath(expectedDirectory) !== expectedDirectory) {
      return { reason: 'unexpected_storage_path' }
    }
    const file = await lstat(path.join(expectedDirectory, fileName))
    if (!file.isFile()) return { reason: 'unexpected_storage_path' }
    if (file.size > MAX_ATTACHMENT_FILE_SIZE) return { reason: 'size_out_of_range' }
    return { size: file.size }
  } catch (error) {
    return { reason: error.code === 'ENOENT' ? 'missing_file' : 'unreadable_file' }
  }
}

export async function reconcileAttachmentSizes(client, options, reportRow) {
  const { tenantId, organizationId, partition, root, apply } = options
  const scopeDirectory = `org_${organizationId}/tenant_${tenantId}`
  const partitionRoot = await realpath(root)
  if (!(await lstat(partitionRoot)).isDirectory()) throw new Error('Invalid attachment partition root')

  const scope = [tenantId, organizationId, partition]
  const totals = { scanned: 0, differences: 0, updated: 0, driverMismatches: 0, unresolved: 0 }
  await client.query(apply ? 'begin' : 'begin read only')
  try {
    await client.query("set local lock_timeout = '5s'")
    await client.query("set local statement_timeout = '30s'")
    if (apply) {
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`attachment-quota:${tenantId}`])
    }
    let cursor = null
    while (true) {
      const { rows } = await client.query(`
        select a.id, a.storage_path, a.storage_driver, a.file_size,
          current_partition.storage_driver as partition_driver
        from attachments a
        left join lateral (
          select p.storage_driver from attachment_partitions p
          where p.code = a.partition_code and (
            (p.tenant_id = a.tenant_id and (p.organization_id = a.organization_id or p.organization_id is null))
            or (p.tenant_id is null and p.organization_id is null)
          )
          order by p.tenant_id asc nulls last, p.organization_id asc nulls last
          limit 1
        ) current_partition on true
        where ${scopedLocalAkeneoAttachment} and ($4::uuid is null or a.id > $4)
        order by a.id
        limit 100
      `, [...scope, cursor])
      if (rows.length === 0) break

      for (const row of rows) {
        totals.scanned += 1
        const details = { attachmentId: row.id }
        if (row.partition_driver === null) {
          details.partitionMissing = true
        } else if (row.partition_driver !== row.storage_driver) {
          totals.driverMismatches += 1
          details.driverMismatch = { stored: row.storage_driver, partition: row.partition_driver }
        }

        const stored = await storedFileSize(partitionRoot, scopeDirectory, row.storage_path)
        if ('reason' in stored) {
          totals.unresolved += 1
          details.unresolved = stored.reason
        } else if (stored.size !== row.file_size) {
          totals.differences += 1
          details.size = { recorded: row.file_size, stored: stored.size }
          if (apply) {
            const result = await client.query(`
              update attachments a set file_size = $4
              where ${scopedLocalAkeneoAttachment}
                and a.id = $5 and a.storage_path = $6 and a.file_size = $7
            `, [...scope, stored.size, row.id, row.storage_path, row.file_size])
            if (result.rowCount === 1) totals.updated += 1
            else {
              totals.unresolved += 1
              details.unresolved = 'attachment_changed'
            }
          }
        }
        if (details.partitionMissing || details.driverMismatch || details.unresolved || details.size) {
          reportRow(details)
        }
      }
      cursor = rows.at(-1).id
    }
    await client.query('commit')
    return totals
  } catch (error) {
    await client.query('rollback')
    throw error
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      tenant: { type: 'string', multiple: true },
      org: { type: 'string', multiple: true },
      partition: { type: 'string', multiple: true },
      root: { type: 'string', multiple: true },
      apply: { type: 'boolean', default: false },
    },
  })
  const [tenantId] = scopeId.parse(values.tenant)
  const [organizationId] = scopeId.parse(values.org)
  const [partition] = z.tuple([z.enum(PARTITIONS)]).parse(values.partition)
  const [root] = z.tuple([z.string().refine(path.isAbsolute)]).parse(values.root)
  const { apply } = values
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('Missing DATABASE_URL')

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 })
  try {
    await client.connect()
    const totals = await reconcileAttachmentSizes(client, { tenantId, organizationId, partition, root, apply },
      (row) => process.stdout.write(`${JSON.stringify(row)}\n`))
    process.stdout.write(`${JSON.stringify({ tenantId, organizationId, partition, apply, ...totals })}\n`)
    if (totals.unresolved > 0) process.exitCode = 2
  } finally {
    await client.end()
  }
}

if (import.meta.main) {
  main().catch(() => {
    process.stderr.write('Akeneo attachment reconciliation failed. Check the arguments and maintenance database access.\n')
    process.exitCode = 1
  })
}
