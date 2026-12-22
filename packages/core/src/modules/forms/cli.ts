import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  ENTER_MAINTENANCE_FLAG,
  EXIT_MAINTENANCE_FLAG,
  runEncryptionMaintenance,
} from '@open-mercato/shared/lib/maintenance/cli'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import {
  FormsRewrapUnreadableKeysError,
  resolveRewrapKmsAdapters,
  rewrapFormsMasterKeys,
} from './lib/rewrap-master-key'

const rewrapMasterKeyUsage =
  'mercato forms rewrap-master-key [--dry-run] [--org <uuid>] [--key-version <int>] [--enter-maintenance] [--exit-maintenance]'

const BOOLEAN_FLAGS = new Set([
  'dry-run',
  'dry',
  ENTER_MAINTENANCE_FLAG,
  EXIT_MAINTENANCE_FLAG,
])

const VALUE_FLAGS = new Set([
  'org',
  'organization',
  'organizationId',
  'key-version',
  'keyVersion',
])

const ALLOWED_FLAGS = new Set([...BOOLEAN_FLAGS, ...VALUE_FLAGS])

const uuidSchema = z.string().uuid()

export type ParsedRewrapMasterKeyCliArgs = {
  dryRun: boolean
  organizationId: string | null
  keyVersion: number | null
  enterMaintenance: boolean
  exitMaintenance: boolean
}

function failCli(message: string): never {
  throw new Error(message)
}

function parseOptionalBooleanFlag(
  options: Record<string, string | boolean>,
  keys: readonly string[],
): boolean {
  let resolved: boolean | null = null
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(options, key)) continue
    const raw = options[key]
    const parsed = typeof raw === 'boolean' ? raw : parseBooleanToken(raw)
    if (parsed === null) {
      failCli(`Invalid boolean value for --${key}. Usage: ${rewrapMasterKeyUsage}`)
    }
    if (resolved !== null && resolved !== parsed) {
      failCli(`Conflicting boolean flags for --${keys.join('/--')}. Usage: ${rewrapMasterKeyUsage}`)
    }
    resolved = parsed
  }
  return resolved === true
}

function parseOptionalStringFlag(
  options: Record<string, string | boolean>,
  keys: readonly string[],
): string | null {
  let resolved: string | null = null
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(options, key)) continue
    const raw = options[key]
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      failCli(`Option --${key} requires a value. Usage: ${rewrapMasterKeyUsage}`)
    }
    const normalized = raw.trim()
    if (resolved !== null && resolved.toLowerCase() !== normalized.toLowerCase()) {
      failCli(`Conflicting values for --${keys.join('/--')}. Usage: ${rewrapMasterKeyUsage}`)
    }
    resolved = normalized
  }
  return resolved
}

export function parseRewrapMasterKeyCliArgs(rest: readonly string[]): ParsedRewrapMasterKeyCliArgs {
  // Reject unexpected positional arguments, unknown flags, and conflicting repeated flags.
  const seenKeyValues = new Map<string, string>()
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (!token || !token.startsWith('--')) {
      failCli(`Unexpected argument "${token ?? ''}". Usage: ${rewrapMasterKeyUsage}`)
    }
    const option = token.slice(2)
    const separator = option.indexOf('=')
    const key = separator === -1 ? option : option.slice(0, separator)
    if (!ALLOWED_FLAGS.has(key)) {
      failCli(`Unknown option "--${key}". Usage: ${rewrapMasterKeyUsage}`)
    }
    if (separator !== -1) {
      const val = option.slice(separator + 1)
      if (VALUE_FLAGS.has(key)) {
        const prev = seenKeyValues.get(key)
        if (prev !== undefined && prev.toLowerCase() !== val.trim().toLowerCase()) {
          failCli(`Conflicting values for --${key}. Usage: ${rewrapMasterKeyUsage}`)
        }
        seenKeyValues.set(key, val.trim())
      }
      continue
    }
    if (VALUE_FLAGS.has(key)) {
      const next = rest[index + 1]
      if (!next || next.startsWith('--')) {
        failCli(`Option --${key} requires a value. Usage: ${rewrapMasterKeyUsage}`)
      }
      const prev = seenKeyValues.get(key)
      if (prev !== undefined && prev.toLowerCase() !== next.trim().toLowerCase()) {
        failCli(`Conflicting values for --${key}. Usage: ${rewrapMasterKeyUsage}`)
      }
      seenKeyValues.set(key, next.trim())
      index += 1
    } else if (BOOLEAN_FLAGS.has(key)) {
      const next = rest[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        const parsedNext = parseBooleanToken(next)
        if (parsedNext === null) {
          failCli(`Unexpected argument "${next}" after --${key}. Usage: ${rewrapMasterKeyUsage}`)
        }
        index += 1
      }
    }
  }

  const options = parseModuleCliOptions(rest, { skipEmptyKeys: true })
  const dryRun = parseOptionalBooleanFlag(options, ['dry-run', 'dry'])
  const enterMaintenance = parseOptionalBooleanFlag(options, [ENTER_MAINTENANCE_FLAG])
  const exitMaintenance = parseOptionalBooleanFlag(options, [EXIT_MAINTENANCE_FLAG])

  const orgRaw = parseOptionalStringFlag(options, ['org', 'organization', 'organizationId'])
  let organizationId: string | null = null
  if (orgRaw !== null) {
    const parsed = uuidSchema.safeParse(orgRaw)
    if (!parsed.success) {
      failCli(`Invalid organization UUID. Usage: ${rewrapMasterKeyUsage}`)
    }
    organizationId = parsed.data.toLowerCase()
  }

  const versionRaw = parseOptionalStringFlag(options, ['key-version', 'keyVersion'])
  let keyVersion: number | null = null
  if (versionRaw !== null) {
    if (!/^[1-9]\d*$/.test(versionRaw)) {
      failCli(`Invalid --key-version (expected integer 1..65535). Usage: ${rewrapMasterKeyUsage}`)
    }
    const parsedVersion = Number(versionRaw)
    if (!Number.isSafeInteger(parsedVersion) || parsedVersion < 1 || parsedVersion > 0xffff) {
      failCli(`Invalid --key-version (expected integer 1..65535). Usage: ${rewrapMasterKeyUsage}`)
    }
    keyVersion = parsedVersion
  }

  return {
    dryRun,
    organizationId,
    keyVersion,
    enterMaintenance,
    exitMaintenance,
  }
}

const rewrapMasterKey: ModuleCli = {
  databaseAccess: 'maintenance' as const,
  command: 'rewrap-master-key',
  help:
    `Rewraps forms_encryption_key DEK envelopes from FORMS_ENCRYPTION_OLD_MASTER_KEY to FORMS_ENCRYPTION_MASTER_KEY.\n`
    + `Idempotent: rows already wrapped under the current master key are left untouched.\n`
    + `Usage: ${rewrapMasterKeyUsage}`,
  async run(rest) {
    const args = parseRewrapMasterKeyCliArgs(rest)
    const adapters = resolveRewrapKmsAdapters(process.env)

    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')

    await runEncryptionMaintenance(
      container,
      {
        operation: 'encryption.forms.rewrap-master-key',
        dryRun: args.dryRun,
        enterMaintenance: args.enterMaintenance,
        exitMaintenance: args.exitMaintenance,
      },
      async (maintenance) => {
        const prefix = args.dryRun ? '[dry-run] ' : ''
        const actionLabel = args.dryRun ? 'to rewrap' : 'rewrapped'
        try {
          const result = await rewrapFormsMasterKeys(em, adapters, {
            organizationId: args.organizationId,
            keyVersion: args.keyVersion,
            dryRun: args.dryRun,
            beforeWrite: () => maintenance.assertLive(),
          })
          console.log(
            `${prefix}Forms master key rewrap complete: scanned=${result.scanned}, ${actionLabel}=${result.rewrapped}, alreadyCurrent=${result.alreadyCurrent}, unreadable=${result.unreadable.length}`,
          )
        } catch (error) {
          if (error instanceof FormsRewrapUnreadableKeysError) {
            console.error(
              `${prefix}Forms master key rewrap aborted: scanned=${error.result.scanned}, ${actionLabel}=${error.result.rewrapped}, alreadyCurrent=${error.result.alreadyCurrent}, unreadable=${error.result.unreadable.length}`,
            )
            for (const entry of error.result.unreadable) {
              console.error(
                `  unreadable key row: id=${entry.id}, organizationId=${entry.organizationId}, keyVersion=${entry.keyVersion}`,
              )
            }
          }
          throw error
        }
      },
    )
  },
}

const formsCli: ModuleCli[] = [rewrapMasterKey]

export default formsCli
