import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { backfillCommunicationChannelsLookupHashes } from './lib/backfillLookupHashes'

const fillLookupHashesOptionsSchema = z.strictObject({
  'tenant-id': z.uuid().optional(),
  tenant: z.uuid().optional(),
  'organization-id': z.uuid().optional(),
  org: z.uuid().optional(),
  'dry-run': z.union([z.literal(true), z.string()]).optional(),
})

export const FILL_LOOKUP_HASHES_USAGE =
  'mercato communication_channels fill-lookup-hashes [--tenant-id <uuid>] [--organization-id <uuid>] [--dry-run]'

export function parseFillLookupHashesArgs(rest: readonly string[]): {
  tenantId?: string
  organizationId?: string
  dryRun: boolean
} {
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (!token.startsWith('--')) {
      throw new Error(`Usage: ${FILL_LOOKUP_HASHES_USAGE}`)
    }
    if (!token.includes('=')) {
      const next = rest[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        index += 1
      }
    }
  }

  const parsed = fillLookupHashesOptionsSchema.safeParse(parseModuleCliOptions(rest))
  if (!parsed.success) {
    throw new Error(`Usage: ${FILL_LOOKUP_HASHES_USAGE}`)
  }

  const data = parsed.data
  if (data['tenant-id'] && data.tenant && data['tenant-id'] !== data.tenant) {
    throw new Error('Conflicting values provided for --tenant-id and --tenant.')
  }
  if (data['organization-id'] && data.org && data['organization-id'] !== data.org) {
    throw new Error('Conflicting values provided for --organization-id and --org.')
  }

  const rawDryRun = data['dry-run']
  let dryRun = false
  if (rawDryRun === true) {
    dryRun = true
  } else if (typeof rawDryRun === 'string') {
    const token = parseBooleanToken(rawDryRun)
    if (token === null) {
      throw new Error('Invalid value for --dry-run. Use true or false.')
    }
    dryRun = token
  }

  return {
    tenantId: data['tenant-id'] ?? data.tenant,
    organizationId: data['organization-id'] ?? data.org,
    dryRun,
  }
}

const fillLookupHashes: ModuleCli = {
  command: 'fill-lookup-hashes',
  databaseAccess: 'tenant-or-maintenance',
  help: FILL_LOOKUP_HASHES_USAGE,
  async run(rest) {
    const options = parseFillLookupHashesArgs(rest)
    const { resolve } = await createRequestContainer()
    const complete = await backfillCommunicationChannelsLookupHashes(
      resolve<EntityManager>('em'),
      resolve<TenantDataEncryptionService>('tenantEncryptionService'),
      options,
      (report) => {
        const scope = `tenant=${report.tenantId} organization=${report.organizationId ?? 'null'} field=${report.field}`
        switch (report.status) {
          case 'unprotected-field':
            console.log(`[fill-lookup-hashes] ${scope}: skipped, field has no active encryption rule.`)
            break
          case 'unreconciled-map':
            console.warn(`[fill-lookup-hashes] ${scope}: reconcile the encryption map before retrying.`)
            break
          case 'no-pepper':
            console.warn(`[fill-lookup-hashes] ${scope}: configure LOOKUP_HASH_PEPPER before retrying.`)
            break
          case 'processed':
            console.log(
              `[fill-lookup-hashes] ${scope}: ${report.changed} ${options.dryRun ? 'to update' : 'updated'}, ${report.undecryptable} undecryptable, ${report.concurrentChanges} concurrent changes.`,
            )
            break
        }
      },
    )
    if (!complete) {
      throw new Error(
        'Communication channels lookup hash backfill was incomplete. Resolve the reported scope issues and retry.',
      )
    }
  },
}

const communicationChannelsCliCommands: ModuleCli[] = [fillLookupHashes]

export default communicationChannelsCliCommands
