import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { backfillCommunicationChannelsLookupHashes } from './lib/backfillLookupHashes'

const TENANT_FLAGS = new Set(['--tenant', '--tenantId', '--tenant_id'])
const ORG_FLAGS = new Set(['--org', '--organization', '--organizationId', '--organization_id'])
const uuidSchema = z.uuid()

export const FILL_LOOKUP_HASHES_USAGE =
  'mercato communication_channels fill-lookup-hashes [--tenant <uuid>] [--org <uuid>] [--dry-run]'

export function parseFillLookupHashesArgs(rest: readonly string[]): {
  tenantId?: string
  organizationId?: string
  dryRun: boolean
} {
  const tenantIds: string[] = []
  const organizationIds: string[] = []
  let dryRun: boolean | undefined

  const recordIdentity = (target: string[], rawValue: string | undefined, label: string) => {
    if (!rawValue || rawValue.startsWith('--')) {
      throw new Error(`Usage: ${FILL_LOOKUP_HASHES_USAGE}`)
    }
    const parsed = uuidSchema.safeParse(rawValue)
    if (!parsed.success) {
      throw new Error(`Usage: ${FILL_LOOKUP_HASHES_USAGE}`)
    }
    const normalized = parsed.data.toLowerCase()
    if (target.length > 0 && target[0] !== normalized) {
      throw new Error(`Conflicting values provided for ${label}.`)
    }
    target.push(normalized)
  }

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (!token.startsWith('--')) {
      throw new Error(`Usage: ${FILL_LOOKUP_HASHES_USAGE}`)
    }

    const eqIndex = token.indexOf('=')
    const flag = eqIndex === -1 ? token : token.slice(0, eqIndex)
    const hasInlineValue = eqIndex !== -1
    const inlineValue = hasInlineValue ? token.slice(eqIndex + 1) : undefined

    if (TENANT_FLAGS.has(flag)) {
      const value = hasInlineValue ? inlineValue : rest[index + 1]
      if (!hasInlineValue) index += 1
      recordIdentity(tenantIds, value, '--tenant')
      continue
    }

    if (ORG_FLAGS.has(flag)) {
      const value = hasInlineValue ? inlineValue : rest[index + 1]
      if (!hasInlineValue) index += 1
      recordIdentity(organizationIds, value, '--org')
      continue
    }

    if (flag === '--dry-run') {
      let nextDryRun: boolean
      if (hasInlineValue) {
        const parsed = parseBooleanToken(inlineValue ?? '')
        if (parsed === null) {
          throw new Error('Invalid value for --dry-run. Use true or false.')
        }
        nextDryRun = parsed
      } else {
        const nextToken = rest[index + 1]
        if (nextToken !== undefined && !nextToken.startsWith('--')) {
          index += 1
          const parsed = parseBooleanToken(nextToken)
          if (parsed === null) {
            throw new Error('Invalid value for --dry-run. Use true or false.')
          }
          nextDryRun = parsed
        } else {
          nextDryRun = true
        }
      }
      if (dryRun !== undefined && dryRun !== nextDryRun) {
        throw new Error('Conflicting values provided for --dry-run.')
      }
      dryRun = nextDryRun
      continue
    }

    throw new Error(`Usage: ${FILL_LOOKUP_HASHES_USAGE}`)
  }

  return {
    tenantId: tenantIds[0],
    organizationId: organizationIds[0],
    dryRun: dryRun ?? false,
  }
}

const fillLookupHashes: ModuleCli = {
  command: 'fill-lookup-hashes',
  databaseAccess: 'tenant-or-maintenance',
  help: FILL_LOOKUP_HASHES_USAGE,
  async run(rest) {
    const options = parseFillLookupHashesArgs(rest)
    const container = await createRequestContainer()
    try {
      const complete = await backfillCommunicationChannelsLookupHashes(
        container.resolve<EntityManager>('em'),
        container.resolve<TenantDataEncryptionService>('tenantEncryptionService'),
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
    } finally {
      await (container as { dispose?: () => Promise<void> }).dispose?.()
    }
  },
}

const communicationChannelsCliCommands: ModuleCli[] = [fillLookupHashes]

export default communicationChannelsCliCommands
