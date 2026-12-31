import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import { parseRotationFieldValue } from '@open-mercato/shared/lib/encryption/rotationJson'
import { ENCRYPTED_CREDENTIALS_BLOB_KEY } from '@open-mercato/shared/lib/encryption/integrationCredentialsEnvelope'
import { getCliModules, getDefaultEncryptionMaps, type Module, type ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CacheStrategy } from '@open-mercato/cache/types'
import { CustomEntity, CustomFieldDef, EncryptionMap } from './data/entities'
import {
  upsertCanonicalEncryptionMap,
  upsertEncryptionMapSpecs,
  upsertEncryptionMaps,
  invalidateEncryptionMapScopes,
} from './lib/encryption-maps'
import {
  installCustomEntitiesFromModules,
  getAggregatedCustomEntityConfigs,
} from './lib/install-from-ce'
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { ENTER_MAINTENANCE_FLAG, EXIT_MAINTENANCE_FLAG, runEncryptionMaintenance } from '@open-mercato/shared/lib/maintenance/cli'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'
import type { EncryptedFieldRule } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { createKmsService, resolveReadDeks, type KmsService, type TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import {
  decryptWithAesGcm,
  decryptWithAesGcmStrict,
  isEncryptedPayloadShape,
  isRotationCiphertextShape,
  hashForLookup,
  TenantDataEncryptionError,
  TenantDataEncryptionErrorCode,
  type AesGcmAadContext,
} from '@open-mercato/shared/lib/encryption/aes'
import {
  TenantDataEncryptionService,
  parseDecryptedFieldValue,
  resolveEncryptionKeyId,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { resolveEntityIdFromMetadata } from '@open-mercato/shared/lib/encryption/entityIds'
import { listEntityMetadata } from '@open-mercato/shared/lib/db/entityMetadata'
import { rotateCustomEntityDocuments } from './lib/rotate-custom-entity-documents'
import { rehashLookupColumns } from './lib/rehash-lookup-columns'
import { Organization } from '../directory/data/entities'
import type { EntityMetadata, FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import crypto from 'node:crypto'
import { z } from 'zod'
import type { RotationProtectionService, RotationKeyProviders } from '@open-mercato/shared/lib/encryption/rotationProtection'
import { rotationNotice, protectKeyRotation, UNPROTECTED_ROTATION_ACKNOWLEDGMENT } from './lib/rotation-protection'
import { readMaintenanceBatches, writeMaintenanceRow, verifyMaintenanceBatch, quoteMaintenanceIdentifier, type MaintenanceConnection, type MaintenanceScope } from './lib/rotation-maintenance'
import { accessLogRotationEntityId, isStaleSalesRotationField, resolveAccessLogOrganizationAggregate, rotationMapExclusion } from './lib/rotation-stock-maps'
import { rotateIntegrationCredentialEnvelope } from './lib/rotate-integration-credentials'
import { rotateUnmappedStores } from './lib/rotate-unmapped-stores'
import {
  discoverKmsReadinessSourcesFromContainer,
  formatKmsReadinessReport,
  runKmsReadinessCheck,
  type EntityTableMetadata,
} from './lib/kmsReadiness'

function parseArgs(rest: string[]) {
  return parseModuleCliOptions(rest)
}

const seedDefs: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'install',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantIdArg = (args.tenant as string) || (args.tenantId as string)
    const globalOnly = Boolean(args.global)
    const dry = Boolean(args['dry-run'] || args.dry)
    const force = Boolean(args.force)
    const includeGlobal = args['no-global'] ? false : true

    if (globalOnly && includeGlobal === false) {
      console.error('Cannot combine --global with --no-global.')
      return
    }

    const { resolve } = await createRequestContainer()
    const em = resolve('em') as any
    let cache: CacheStrategy | null = null
    try { cache = resolve('cache') as CacheStrategy } catch {}

    const tenantIds = tenantIdArg
      ? [tenantIdArg]
      : (globalOnly ? [] : undefined)

    const logger = (message: string) => {
      const prefix = dry ? '[dry-run] ' : ''
      console.log(`${prefix}${message}`)
    }

    const result = await installCustomEntitiesFromModules(em, cache, {
      tenantIds,
      includeGlobal,
      dryRun: dry,
      force,
      logger,
    })
    const label = dry ? 'Dry-run' : 'Sync'
    console.log(`✅ ${label} complete: processed=${result.processed}, updated=${result.synchronized}, fieldsChanged=${result.fieldChanges}, skipped=${result.skipped}`)
  },
}

// Reinstall: remove existing definitions for target scope and re-seed from modules
const reinstallDefs: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'reinstall',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantIdArg = (args.tenant as string) || (args.tenantId as string)
    const globalOnly = Boolean(args.global)
    const dry = Boolean(args['dry-run'] || args.dry)
    const includeGlobal = globalOnly ? true : (args['no-global'] ? false : true)

    if (globalOnly && includeGlobal === false) {
      console.error('Cannot combine --global with --no-global.')
      return
    }

    const { resolve } = await createRequestContainer()
    const em = resolve('em') as any
    let cache: CacheStrategy | null = null
    try { cache = resolve('cache') as CacheStrategy } catch {}

    const tenantIds = tenantIdArg
      ? [tenantIdArg]
      : (globalOnly ? [] : undefined)

    const aggregates = getAggregatedCustomEntityConfigs()
    const relevant = aggregates.filter((entry) => (globalOnly ? entry.spec?.global === true : true))
    if (!relevant.length) {
      console.log('No custom entities or fields discovered. Nothing to reinstall.')
      return
    }
    const entityIds = Array.from(new Set(relevant.map((entry) => entry.entityId)))
    if (!entityIds.length) {
      console.log('No entity ids discovered. Nothing to reinstall.')
      return
    }

    const logger = (message: string) => {
      const prefix = dry ? '[dry-run] ' : ''
      console.log(`${prefix}${message}`)
    }

    if (dry) {
      console.log('Dry-run: would remove existing custom entity definitions before reinstall.')
    } else {
      const fieldWhere: any = { entityId: { $in: entityIds } }
      if (tenantIds !== undefined) {
        if (tenantIds.length === 0) fieldWhere.tenantId = null
        else fieldWhere.tenantId = { $in: tenantIds }
      }
      const removedFields = await em.nativeDelete(CustomFieldDef, fieldWhere)

      const entityWhere: any = { entityId: { $in: entityIds } }
      if (tenantIds !== undefined) {
        if (tenantIds.length === 0) entityWhere.tenantId = null
        else entityWhere.tenantId = { $in: tenantIds }
      }
      const removedEntities = await em.nativeDelete(CustomEntity, entityWhere)

      if (cache && entityIds.length) {
        try {
          await cache.deleteByTags(entityIds.map((id) => `custom-entity:${id}`))
        } catch {}
      }
      console.log(`Cleared definitions: fields=${removedFields}, entities=${removedEntities}`)
    }

    const result = await installCustomEntitiesFromModules(em, cache, {
      tenantIds,
      includeGlobal,
      dryRun: dry,
      force: true,
      logger,
    })
    const label = dry ? 'Dry-run' : 'Reinstall'
    console.log(`✅ ${label} complete: processed=${result.processed}, updated=${result.synchronized}, fieldsChanged=${result.fieldChanges}, skipped=${result.skipped}`)
  },
}

// Interactive: add a single custom field definition
const addField: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'add-field',
  async run(rest) {
    const args = parseArgs(rest)
    const rl = readline.createInterface({ input, output })
    const ask = async (q: string, d?: string) => {
      const a = (await rl.question(d ? `${q} [${d}]: ` : `${q}: `)).trim()
      return a || (d ?? '')
    }
    const askBool = async (q: string, d = false) => {
      const a = (await ask(q, d ? 'y' : 'n')).toLowerCase()
      return parseBooleanToken(a) === true
    }

    try {
      const { resolve } = await createRequestContainer()
      const em = resolve('em') as any

      const entityId = (args.entity as string) || (args.e as string) || await ask('Entity ID (e.g., example:todo)')
      const isGlobal = args.global ? true : await askBool('Global (no organization)?', false)
      const orgId = isGlobal ? null : ((args.org as string) || (args.organizationId as string) || await ask('Organization ID'))
      const tenantId = isGlobal ? null : ((args.tenant as string) || (args.tenantId as string) || await ask('Tenant ID'))
      const key = (args.key as string) || await ask('Field key (snake_case)')
      let kind = (args.kind as string) || await ask("Kind (text|multiline|integer|float|boolean|select|currency|relation|attachment)", 'text')
      kind = kind.toLowerCase()
      if (!['text','multiline','integer','float','boolean','select','currency','relation','attachment'].includes(kind)) throw new Error('Invalid kind')
      const label = (args.label as string) || (await ask('Label', key))
      const description = (args.description as string) || ''
      const required = args.required !== undefined ? Boolean(args.required) : await askBool('Required?', false)
      const multi = args.multi !== undefined ? Boolean(args.multi) : await askBool('Allow multiple?', false)
      let options: string[] | undefined
      if (kind === 'select') {
        const raw = (args.options as string) || await ask('Options (comma-separated)', 'low,medium,high')
        options = parseCommaSeparatedList(raw)
      }
      let defaultValue: any = undefined
      const defRaw = (args.default as string) ?? (args.defaultValue as string)
      const needDefault = defRaw !== undefined ? defRaw : await ask('Default value (leave empty for none)', '')
      if (needDefault !== '') {
        switch (kind) {
          case 'integer': defaultValue = Number(needDefault); break
          case 'float': defaultValue = Number(needDefault); break
          case 'boolean': defaultValue = parseBooleanToken(String(needDefault)) === true; break
          default: defaultValue = String(needDefault)
        }
      }
      const filterable = args.filterable !== undefined ? Boolean(args.filterable) : await askBool('Filterable?', true)
      const listVisible = args.listVisible !== undefined ? Boolean(args.listVisible) : await askBool('Visible in list?', true)
      const formEditable = args.formEditable !== undefined ? Boolean(args.formEditable) : await askBool('Editable in forms?', true)
      const indexed = args.indexed !== undefined ? Boolean(args.indexed) : await askBool('Indexed?', false)

      const where = { entityId, organizationId: orgId, tenantId: tenantId, key }
      const existing = await em.findOne(CustomFieldDef, where)
      const configJson: any = {}
      if (options) configJson.options = options
      if (defaultValue !== undefined) configJson.defaultValue = defaultValue
      if (required !== undefined) configJson.required = required
      if (multi !== undefined) configJson.multi = multi
      if (filterable !== undefined) configJson.filterable = filterable
      if (indexed !== undefined) configJson.indexed = indexed
      if (listVisible !== undefined) configJson.listVisible = listVisible
      if (formEditable !== undefined) configJson.formEditable = formEditable
      if (label !== undefined) configJson.label = label
      if (description !== undefined) configJson.description = description

      if (!existing) {
        await em.persist(em.create(CustomFieldDef, {
          entityId,
          organizationId: orgId,
          tenantId: tenantId,
          key,
          kind,
          configJson,
          isActive: true,
        })).flush()
        console.log(`Created custom field: ${entityId}.${key} (${kind})${orgId == null ? ' [global]' : ` [org=${orgId}, tenant=${tenantId}]`}`)
      } else {
        existing.kind = kind as any
        existing.configJson = configJson
        existing.isActive = true
        await em.flush()
        console.log(`Updated custom field: ${entityId}.${key} (${kind})${orgId == null ? ' [global]' : ` [org=${orgId}, tenant=${tenantId}]`}`)
      }
    } catch (e: any) {
      console.error('Failed:', e?.message || e)
    } finally {
      await rl.close()
    }
  },
}

// Re-exported for backward compatibility: callers importing these from `./cli` keep working.
// `upsertEncryptionMapSpecs`/`upsertEncryptionMaps`/`invalidateEncryptionMapScopes` live in
// `./lib/encryption-maps` (kept lean so the subscriber that seeds a new organization's maps does
// not pull in this whole CLI module's dependency graph). `resolveEncryptionMapModules` stays
// defined here: it reads `getCliModules()`, and `cli-registry-boundary.test.ts` in
// @open-mercato/shared only allows that from `packages/cli/**` or a file literally named
// `cli.ts` — a lib file could not host it.
export { upsertEncryptionMapSpecs, upsertEncryptionMaps, invalidateEncryptionMapScopes }

async function resolveEncryptionMapModules(): Promise<Module[]> {
  const cliModules = getCliModules()
  if (cliModules.length > 0) return cliModules
  try {
    const { getModules } = await import('@open-mercato/shared/lib/modules/registry')
    return getModules()
  } catch {
    return []
  }
}

/**
 * Entity ids whose encryption map is declared in module code with `keyScope: 'system'`.
 *
 * Their ciphertext is sealed under a `system:<entityId>` DEK that has no tenant, so every
 * tenant-scoped command here MUST leave them alone: re-wrapping such a value under a tenant
 * DEK produces a payload runtime decryption can never read again. Deployment-wide rotation
 * and plaintext system backfills resolve the declared system key explicitly.
 */
async function getSystemScopedEntityIds(): Promise<Set<string>> {
  return new Set(
    getDefaultEncryptionMaps(await resolveEncryptionMapModules())
      .filter((map) => map.keyScope === 'system')
      .map((map) => map.entityId),
  )
}

function readEntityEncryptionScope(args: ReturnType<typeof parseArgs>) {
  return {
    tenantId: (args.tenant as string) || (args.tenantId as string) || null,
    organizationId: (args.org as string) || (args.organization as string) || (args.organizationId as string) || null,
  }
}

const seedEncryptionMaps: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'seed-encryption',
  async run(rest) {
    const args = parseArgs(rest)
    const { tenantId, organizationId } = readEntityEncryptionScope(args)

    if (!tenantId) {
      console.error('tenant id is required (use --tenant <uuid>)')
      return
    }
    if (!isTenantDataEncryptionEnabled()) {
      console.warn('TENANT_DATA_ENCRYPTION is disabled; skipping encryption map seeding.')
      return
    }

    const { resolve } = await createRequestContainer()
    const em = resolve('em') as EntityManager
    const logger = (msg: string) => console.log(msg)
    const encryptionService = resolve('tenantEncryptionService') as Pick<TenantDataEncryptionService, 'invalidateMap'>
    await upsertEncryptionMaps(em, tenantId, organizationId, await resolveEncryptionMapModules(), logger, async (scope) => {
      await invalidateEncryptionMapScopes(encryptionService, [scope])
    })
    console.log('✅ Encryption maps seeded')
  },
}

function normalizeKeyInput(value: string): string {
  return value.trim().replace(/(?:^['"]|['"]$)/g, '')
}

const OLD_ENCRYPTION_KEY_ENV = 'TENANT_DATA_ENCRYPTION_OLD_KEY'

function failCli(message: string): never {
  throw new Error(message)
}

const rehashLookupOptions = z.strictObject({
  tenant: z.uuid().optional(),
  tenantless: z.literal(true).optional(),
  'dry-run': z.literal(true).optional(),
}).refine((args) => Boolean(args.tenant) !== Boolean(args.tenantless))

const rehashLookupUsage = 'mercato entities rehash-lookups (--tenant <uuid> | --tenantless) [--dry-run]'

const rehashLookups: ModuleCli = {
  command: 'rehash-lookups',
  help: rehashLookupUsage,
  async run(rest) {
    const options = rehashLookupOptions.safeParse(parseArgs(rest))
    if (!options.success) {
      failCli(`Usage: ${rehashLookupUsage}`)
    }
    const newPepper = normalizeKeyInput(process.env.LOOKUP_HASH_PEPPER ?? '')
    const oldPepper = normalizeKeyInput(process.env.LOOKUP_HASH_OLD_PEPPER ?? '')
    if (!newPepper || newPepper === oldPepper) {
      failCli('Set LOOKUP_HASH_PEPPER to a new value distinct from LOOKUP_HASH_OLD_PEPPER before rehashing.')
    }

    const { resolve } = await createRequestContainer()
    const dryRun = options.data['dry-run'] === true
    const { scanned, changed } = await rehashLookupColumns(
      resolve<EntityManager>('em'),
      resolve<TenantDataEncryptionService>('tenantEncryptionService'),
      getDefaultEncryptionMaps(await resolveEncryptionMapModules()),
      { tenantId: options.data.tenant?.toLowerCase() ?? null, dryRun },
    )
    console.log(`${dryRun ? '[dry-run] ' : ''}Lookup rehash complete. Rows scanned: ${scanned}. Rows ${dryRun ? 'to update' : 'updated'}: ${changed}.`)
  },
}

class DerivedKeyKmsService implements KmsService {
  private root: Buffer
  constructor(secret: string) {
    this.root = crypto.createHash('sha256').update(normalizeKeyInput(secret)).digest()
  }

  isHealthy(): boolean {
    return true
  }

  private deriveKey(tenantId: string): string {
    const iterations = 310_000
    const keyLength = 32
    const derived = crypto.pbkdf2Sync(this.root, tenantId, iterations, keyLength, 'sha512')
    return derived.toString('base64')
  }

  async getTenantDek(tenantId: string): Promise<TenantDek | null> {
    if (!tenantId) return null
    return { tenantId, key: this.deriveKey(tenantId), fetchedAt: Date.now() }
  }

  async createTenantDek(tenantId: string): Promise<TenantDek | null> {
    return this.getTenantDek(tenantId)
  }
}

function isV2EnvelopeString(payload: string): boolean {
  const parts = payload.split(':')
  return parts.length === 5 && parts[4] === 'v2'
}

function decryptStrictWithReadDeks(
  payload: string,
  deks: readonly TenantDek[],
  aadContext?: AesGcmAadContext,
): string {
  const useV2Aad = Boolean(aadContext) && isV2EnvelopeString(payload)
  let lastError: unknown = null
  for (const dek of deks) {
    try {
      if (!useV2Aad) return decryptWithAesGcmStrict(payload, dek.key)
      try {
        return decryptWithAesGcmStrict(payload, dek.key, { aad: aadContext })
      } catch (err) {
        if (
          err instanceof TenantDataEncryptionError
          && err.code === TenantDataEncryptionErrorCode.AUTH_FAILED
          && aadContext?.recordId != null
          && String(aadContext.recordId).trim() !== ''
        ) {
          return decryptWithAesGcmStrict(payload, dek.key, { aad: { ...aadContext, recordId: null } })
        }
        throw err
      }
    } catch (error: unknown) {
      if (!(error instanceof TenantDataEncryptionError) || error.code !== TenantDataEncryptionErrorCode.AUTH_FAILED) throw error
      lastError = error
    }
  }
  throw lastError ?? new TenantDataEncryptionError(TenantDataEncryptionErrorCode.KMS_UNAVAILABLE, '[internal] No read key available')
}

function decryptWithEntityKey(
  payload: string,
  dek: TenantDek | null,
  aadContext?: AesGcmAadContext,
): string | null {
  if (!dek?.key) return null
  if (!aadContext || !isV2EnvelopeString(payload)) {
    return decryptWithAesGcm(payload, dek.key)
  }
  const exact = decryptWithAesGcm(payload, dek.key, { aad: aadContext })
  if (exact !== null) return exact
  if (aadContext.recordId != null && String(aadContext.recordId).trim() !== '') {
    return decryptWithAesGcm(payload, dek.key, { aad: { ...aadContext, recordId: null } })
  }
  return null
}

function decryptWithOldKey(
  payload: string,
  dek: TenantDek | null,
  aadContext?: AesGcmAadContext,
): string | null {
  return decryptWithEntityKey(payload, dek, aadContext)
}

function resolveProperty(meta: any, field: string): { columnName: string | null; prop: any | null } {
  if (!meta?.properties) return { columnName: null, prop: null }
  const candidates = [
    field,
    field.replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
    field.replace(/([A-Z])/g, '_$1').toLowerCase(),
  ]
  for (const candidate of candidates) {
    const prop = meta.properties[candidate]
    const fieldName =
      prop?.fieldName ??
      (Array.isArray(prop?.fieldNames) && prop.fieldNames.length ? prop.fieldNames[0] : undefined)
    if (typeof fieldName === 'string' && fieldName.length) return { columnName: fieldName, prop }
    if (prop?.name) return { columnName: prop.name, prop }
  }
  return { columnName: null, prop: null }
}

function buildEntityMetaRegistry(em: any): Map<string, any> {
  const allMeta = listEntityMetadata(em)
  const metaByEntityId = new Map<string, any>()
  for (const meta of allMeta) {
    const resolved = resolveEntityIdFromMetadata(meta)
    if (resolved) metaByEntityId.set(resolved, meta)
  }
  return metaByEntityId
}

interface EncryptionMapMeta {
  entityId: string
  meta: any
  fields: Array<{ field: string; hashField?: string | null }>
  tenantId: string
}

// A map is only safe to act on when every mapped field resolves to a real column. The
// distinction that matters for the exit code is whether skipping it could leave ciphertext
// behind: a map that declares no fields, or that this command does not own, cannot — while a map
// whose fields exist on paper but cannot be located is a reason to refuse the run.
type EncryptionMapResolution =
  | { status: 'ready'; mapMeta: EncryptionMapMeta }
  | { status: 'nothing-to-process'; reason: string }
  | { status: 'unresolvable'; reason: string }

function classifyEncryptionMap(
  map: EncryptionMap,
  metaByEntityId: Map<string, any>,
): EncryptionMapResolution {
  const entityId = String(map.entityId)
  const fields = Array.isArray(map.fieldsJson) ? map.fieldsJson : []
  if (!fields.length) {
    return { status: 'nothing-to-process', reason: 'the map declares no encrypted fields' }
  }
  // The "not this command's business" checks come before the consistency checks: a tenantless map
  // is out of scope whether or not its entity still resolves, so testing scope first keeps an
  // out-of-scope row from being reported as a blocking inconsistency.
  const tenantId = map.tenantId ? String(map.tenantId) : null
  if (!tenantId) {
    // Documented behaviour (apps/docs/docs/user-guide/encryption.mdx, "Backfilling system-scoped
    // records"): these commands walk encryption_maps and skip every row without a tenant, because
    // a tenant key cannot open ciphertext sealed under a system key. That is
    // `backfill-system-encryption`'s job, not this command's.
    return {
      status: 'nothing-to-process',
      reason: 'the map has no tenant_id — use "mercato entities backfill-system-encryption" for system-scoped records',
    }
  }
  const meta = metaByEntityId.get(entityId)
  if (!meta) {
    return {
      status: 'unresolvable',
      reason: 'entity metadata is not registered in this app — is the module that owns it still enabled?',
    }
  }
  if (!meta.tableName) {
    return { status: 'unresolvable', reason: 'table metadata is missing' }
  }
  for (const rule of fields) {
    if (!resolveProperty(meta, rule.field).columnName) {
      return { status: 'unresolvable', reason: `mapped field "${rule.field}" was not found` }
    }
    if (rule.hashField && !resolveProperty(meta, rule.hashField).columnName) {
      return { status: 'unresolvable', reason: `hash field "${rule.hashField}" was not found` }
    }
  }
  return { status: 'ready', mapMeta: { entityId, meta, fields, tenantId } }
}

function resolveMapsOrFail(
  maps: EncryptionMap[],
  metaByEntityId: ReturnType<typeof buildEntityMetaRegistry>,
  warn: (message: string) => void = message => console.warn(message),
): Array<{ map: EncryptionMap; mapMeta: EncryptionMapMeta }> {
  const resolved: Array<{ map: EncryptionMap; mapMeta: EncryptionMapMeta }> = []
  const unresolvable: string[] = []
  for (const map of maps) {
    const resolution = classifyEncryptionMap(map, metaByEntityId)
    if (resolution.status === 'ready') {
      resolved.push({ map, mapMeta: resolution.mapMeta })
      continue
    }
    if (resolution.status === 'nothing-to-process') {
      warn(`Skipping ${String(map.entityId)}: ${resolution.reason}.`)
      continue
    }
    unresolvable.push(`  ${String(map.entityId)} (encryption_maps.id=${String(map.id)}): ${resolution.reason}`)
  }
  // Report every offending map at once: the operator has to clean up all of them before the
  // command can run, and failing on the first one would make that an N-run guessing game.
  if (unresolvable.length) {
    failCli(
      `${unresolvable.length} encryption map(s) in the selected scope cannot be processed, so this command would have `
        + 'left their ciphertext untouched while reporting success. No rows were changed.\n'
        + unresolvable.join('\n')
        + '\nResolve each one before re-running: re-enable the module that owns the entity, or — once the entity\'s data '
        + 'is confirmed gone — soft-delete the stale map row '
        + '(UPDATE encryption_maps SET deleted_at = now() WHERE id = \'…\').',
    )
  }
  return resolved
}

function resolveRotationMaps(
  maps: EncryptionMap[],
  metaByEntityId: ReturnType<typeof buildEntityMetaRegistry>,
  translate: TranslateWithFallbackFn,
): {
  resolved: Array<{ map: EncryptionMap; mapMeta: EncryptionMapMeta }>
  skippedVector: boolean
} {
  let skippedVector = false
  const applicable = maps.flatMap((map) => {
    if (!Array.isArray(map.fieldsJson) || !map.fieldsJson.length) return [map]
    const meta = metaByEntityId.get(map.entityId)
    const exclusion = rotationMapExclusion(map.entityId, map.fieldsJson, meta?.tableName, Boolean(resolveProperty(meta, 'tenant_id').columnName))
    if (exclusion) {
      if (exclusion === 'vector') skippedVector = true
      rotationNotice(exclusion === 'vector'
        ? translate('entities.rotation.skipVectorProjection', 'Skipping {entityId}: search projection outside the ORM. Rebuild it after rotation.', { entityId: map.entityId })
        : translate('entities.rotation.skipCustomerSession', 'Skipping {entityId}: the session table has no tenant column. Historical session metadata is outside this rotation.', { entityId: map.entityId }))
      return []
    }
    const fieldsJson = map.fieldsJson.filter((rule) =>
      !isStaleSalesRotationField(map.entityId, rule) || !meta || resolveProperty(meta, rule.field).columnName,
    )
    return [fieldsJson.length === map.fieldsJson.length ? map : { ...map, fieldsJson }]
  })
  return {
    resolved: resolveMapsOrFail(applicable, metaByEntityId, rotationNotice),
    skippedVector,
  }
}

function formatValueForColumn(prop: any, value: unknown): unknown {
  if (value === null || value === undefined) return value
  const types = Array.isArray(prop?.columnTypes) ? prop.columnTypes : []
  const type = String(prop?.type ?? '').toLowerCase()
  const isJson = types.some((entry: string) => entry.toLowerCase().includes('json')) || type === 'json' || type === 'jsonb'
  if (!isJson) return value
  return JSON.stringify(value)
}

function formatDecryptedValueForColumn(decrypted: string, isJson: boolean): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(decrypted)
  } catch {
    return isJson ? JSON.stringify(decrypted) : decrypted
  }
  if (typeof parsed === 'string') return isJson ? JSON.stringify(parsed) : parsed
  if (isJson && (parsed === null || typeof parsed !== 'object')) return JSON.stringify(decrypted)
  return decrypted
}

type EncryptionColumns = Map<string, 'json' | 'jsonb' | null>

function resolveEncryptionColumns(
  meta: unknown,
  primaryKeys: string[],
  fields: EncryptionMapMeta['fields'],
): EncryptionColumns {
  const columns: EncryptionColumns = new Map(primaryKeys.map((key) => [key, null]))
  for (const field of fields.flatMap(({ field, hashField }) => hashField ? [field, hashField] : [field])) {
    const { columnName, prop } = resolveProperty(meta, field)
    if (!columnName) continue
    const type = String(prop?.columnTypes?.[0] ?? prop?.type ?? '').toLowerCase()
    columns.set(columnName, type === 'json' || type === 'jsonb' ? type : null)
  }
  return columns
}

function selectEncryptionColumns(columns: EncryptionColumns): string {
  return Array.from(columns, ([column, type]) => type ? `"${column}"::text AS "${column}"` : `"${column}"`).join(', ')
}

function decodeEncryptionRow(originalRow: Record<string, unknown>, columns: EncryptionColumns): Record<string, unknown> {
  const row = { ...originalRow }
  for (const [column, type] of columns) {
    const original = originalRow[column]
    if (type && typeof original === 'string') row[column] = JSON.parse(original)
  }
  return row
}

async function updateEncryptionColumns(
  connection: { execute: (query: string, parameters: unknown[]) => Promise<unknown> },
  table: string,
  primaryKey: string,
  originalRow: Record<string, unknown>,
  columnTypes: EncryptionColumns,
  updates: Record<string, unknown>,
  scope: { tenantId: string; organizationId: string | null },
): Promise<void> {
  const columns = Object.keys(updates)
  const assignments = columns.map((column) => `"${column}" = ?`).join(', ')
  const unchanged = columns.map((column) => {
    const type = columnTypes.get(column)
    const originalColumn = type === 'json' ? `"${column}"::text` : `"${column}"`
    const originalValue = type === 'jsonb' ? '?::jsonb' : '?'
    return `${originalColumn} IS NOT DISTINCT FROM ${originalValue}`
  }).join(' AND ')
  const result = await connection.execute(
    `UPDATE ${table} SET ${assignments} WHERE "${primaryKey}" = ? AND tenant_id = ? AND organization_id IS NOT DISTINCT FROM ? AND ${unchanged} RETURNING "${primaryKey}"`,
    [...Object.values(updates), originalRow[primaryKey], scope.tenantId, scope.organizationId, ...columns.map((column) => originalRow[column])],
  )
  if (!Array.isArray(result) || result.length !== 1) {
    failCli('[internal] A row changed concurrently during encryption maintenance. No stale values were written; retry after stopping writers.')
  }
}

const postgresUuidGroups = z.string().regex(/^[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}$/i)

function parseRotationScopeId(value: unknown, flag: string, translate: Awaited<ReturnType<typeof resolveTranslations>>['translate']): string | null {
  if (value === undefined) return null
  const unwrapped = typeof value === 'string' && value.startsWith('{') && value.endsWith('}')
    ? value.slice(1, -1)
    : value
  const parsed = postgresUuidGroups.safeParse(unwrapped)
  if (!parsed.success) failCli(translate(
    'entities.rotation.invalidScopeUuid',
    '{flag} requires a UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
    { flag },
  ))
  const digits = parsed.data.replaceAll('-', '').toLowerCase()
  return [digits.slice(0, 8), digits.slice(8, 12), digits.slice(12, 16), digits.slice(16, 20), digits.slice(20)].join('-')
}

async function prepareRotationOptions(rest: string[]) {
  const args = parseArgs(rest)
  const { translate } = await resolveTranslations()
  const tenantIdArg = parseRotationScopeId(args.tenant ?? args.tenantId, '--tenant', translate)
  const organizationIdArg = parseRotationScopeId(args.org ?? args.organization ?? args.organizationId, '--org', translate)
  const oldKeyArgument = (args['old-key'] as string) || (args.oldKey as string) || null
  const oldKeyEnvironment = process.env[OLD_ENCRYPTION_KEY_ENV]
    ? normalizeKeyInput(process.env[OLD_ENCRYPTION_KEY_ENV]!)
    : null
  if (
    oldKeyArgument
    && oldKeyEnvironment
    && normalizeKeyInput(oldKeyArgument) !== oldKeyEnvironment
  ) {
    failCli(`--old-key and ${OLD_ENCRYPTION_KEY_ENV} contain different values. Remove --old-key and retry.`)
  }
  if (oldKeyArgument && parseBooleanToken(String(args['allow-unsafe-old-key'])) !== true) {
    failCli(`--old-key is deprecated because process listings expose it. Use ${OLD_ENCRYPTION_KEY_ENV}; the compatibility bridge requires --allow-unsafe-old-key.`)
  }
  if (oldKeyArgument) {
    rotationNotice(
      `Passing key material through --old-key can expose it in shell history and process listings. Set ${OLD_ENCRYPTION_KEY_ENV} through your secret manager instead.`,
    )
  }
  const oldKey = oldKeyEnvironment || oldKeyArgument
  const dryRun = Boolean(args['dry-run'] || args.dry)
  const debug = Boolean(args.debug)
  const includeSystem = parseBooleanToken(String(args['include-system'] ?? args.includeSystem ?? '')) === true
  if (includeSystem && (tenantIdArg || organizationIdArg)) {
    failCli('--include-system cannot be combined with --tenant or --org because system-scoped records are deployment-wide.')
  }
  if (oldKey && !tenantIdArg) {
    rotationNotice(
      '⚠️  ' + translate('entities.rotation.allTenantsDerivedRootWarning', 'All selected tenants must share the declared previous derived root. Use --tenant when previous roots differ.'),
    )
  }
  if (!isTenantDataEncryptionEnabled()) {
    failCli('TENANT_DATA_ENCRYPTION is disabled; aborting.')
  }

  return { args, translate, tenantIdArg, organizationIdArg, oldKey, dryRun, debug, includeSystem }
}

const rotateEncryptionKey: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'rotate-encryption-key',
  async run(rest) {
    const { args, translate, tenantIdArg, organizationIdArg, oldKey, dryRun, debug, includeSystem } = await prepareRotationOptions(rest)
    const container = await createRequestContainer()
    const { resolve } = container
    const em = resolve('em') as any
    const protection = resolve<RotationProtectionService | undefined>('rotationProtectionService', { allowUnregistered: true })
    const declaredMaps = getDefaultEncryptionMaps(await resolveEncryptionMapModules())
    const tenantMaps = declaredMaps.filter(map => map.keyScope !== 'system')
    const systemMaps = declaredMaps.filter(map => map.keyScope === 'system')
    const systemRotationMaps = includeSystem ? systemMaps : []
    const systemScopedEntityIds = new Set(systemMaps.map(map => map.entityId))
    return runEncryptionMaintenance(
      container,
      {
        operation: 'encryption.entities.rotate-encryption-key',
        dryRun,
        enterMaintenance: parseBooleanToken(String(args[ENTER_MAINTENANCE_FLAG] ?? '')) === true,
        exitMaintenance: parseBooleanToken(String(args[EXIT_MAINTENANCE_FLAG] ?? '')) === true,
      },
      async (maintenance) => protectKeyRotation(
      { tenantId: tenantIdArg, organizationId: organizationIdArg, dryRun, entityManager: em, previousKey: oldKey, systemScopedEntityIds: [...systemScopedEntityIds], systemRotationMaps },
      args[UNPROTECTED_ROTATION_ACKNOWLEDGMENT],
      protection,
      async (providers?: RotationKeyProviders) => {
    const rotate = Boolean(oldKey) || Boolean(providers?.previousKms) || (dryRun && Boolean(protection))
    const isCiphertext = providers ? isRotationCiphertextShape : isEncryptedPayloadShape
    const conn: any = providers?.signal
      ? { execute: (sql: string, parameters: unknown[]) => em.execute(sql, parameters, { signal: providers.signal, inflightQueryAbortStrategy: 'cancel query' }) }
      : em?.getConnection?.()
    if (!conn || typeof conn.execute !== 'function') {
      failCli('Unable to access raw connection; aborting.')
    }

    const rotationKms = providers?.kms ?? createKmsService()
    const encryptionService = new TenantDataEncryptionService(em, {
      kms: rotationKms,
      isolatedKeyCache: Boolean(providers),
      strictProvider: true,
      defaultEncryptionMaps: declaredMaps,
    })
    const oldKms = providers ? providers.previousKms : rotate && oldKey ? new DerivedKeyKmsService(oldKey) : null
    const usesVaultWriteKeys = !providers && typeof rotationKms.resolveTenantWriteDek === 'function'
    if (!encryptionService.isEnabled()) {
      failCli('Encryption service is not enabled (KMS unhealthy or no DEK). Aborting.')
    }

    if (debug) {
      console.log('[rotate-encryption-key]', {
        hasOldKey: Boolean(oldKey),
        rotate,
        includeSystem,
        tenantId: tenantIdArg ?? null,
        organizationId: organizationIdArg ?? null,
      })
    }

    const metaByEntityId = buildEntityMetaRegistry(em)

    const where: FilterQuery<EncryptionMap> = { deletedAt: null }
    const includeGlobalAccessLogPolicy = tenantIdArg && rotate && !organizationIdArg
    if (includeGlobalAccessLogPolicy) {
      where.$or = [{ tenantId: tenantIdArg }, { tenantId: null, organizationId: null, entityId: accessLogRotationEntityId }]
    } else if (tenantIdArg) where.tenantId = tenantIdArg
    if (organizationIdArg) where.$or = [{ organizationId: organizationIdArg }, { organizationId: null }]
    const allMaps: EncryptionMap[] = await em.find(EncryptionMap, where, { limit: 5001, ...(providers ? { refresh: true } : {}), ...(providers?.signal ? { signal: providers.signal, inflightQueryAbortStrategy: 'cancel query' } : {}) })
    if (allMaps.length > 5000) failCli('[internal] Encryption map scope exceeds supported maintenance bound')
    const maps = allMaps.filter((map: EncryptionMap) => {
      if (!systemScopedEntityIds.has(String(map.entityId))) return true
      rotationNotice(
        `Skipping ${map.entityId}: system-scoped entity. System records use the declared system key.`,
      )
      return false
    })
    const rotationMaps = includeGlobalAccessLogPolicy
      ? maps.filter(map => map.tenantId !== null || map.entityId !== accessLogRotationEntityId)
      : maps
    const { resolved: resolvedMaps, skippedVector } = resolveRotationMaps(rotationMaps, metaByEntityId, translate)
    const accessLogMeta = metaByEntityId.get(accessLogRotationEntityId)
    const aggregateAccessLogColumns = rotate && !organizationIdArg && accessLogMeta
      ? resolveAccessLogOrganizationAggregate(maps.flatMap(map => {
          if (map.entityId !== accessLogRotationEntityId || !map.isActive || map.deletedAt || !Array.isArray(map.fieldsJson)) return []
          return map.fieldsJson.flatMap(({ field, hashField }) => {
            const { columnName } = resolveProperty(accessLogMeta, field)
            const hashColumn = hashField ? resolveProperty(accessLogMeta, hashField).columnName ?? hashField : null
            return columnName ? [{ tenantId: map.tenantId ?? null, organizationId: map.organizationId ?? null, column: columnName, hashColumn }] : []
          })
        }))
      : new Map<string, string[]>()
    await maintenance.assertLive()
    if (rotate) {
      const unmapped = await findRotationMapGaps(conn, tenantMaps, metaByEntityId, tenantIdArg, organizationIdArg, aggregateAccessLogColumns)
      if (unmapped.length) {
        for (const entityField of unmapped) rotationNotice(entityField)
        failCli(translate(
          'entities.rotation.mapCoverageMissing',
          'Some stored encrypted values lack a tenant encryption map. Review the listed fields and restore their maps before rotating. No rows were changed.',
        ))
      }
    }
    const systems = []
    for (const map of rotate ? systemRotationMaps : []) {
      const { entityId, fields } = map
      const meta = metaByEntityId.get(entityId)
      const keyId = resolveEncryptionKeyId(entityId, 'system', null)
      if (!meta?.tableName || !keyId || fields.some(rule =>
        !resolveProperty(meta, rule.field).columnName || (rule.hashField && !resolveProperty(meta, rule.hashField).columnName),
      )) failCli('[internal] A declared system encryption map is not supported by rotation')
      const table = `${quoteMaintenanceIdentifier(meta.schema ?? 'public')}.${quoteMaintenanceIdentifier(meta.tableName)}`
      const scopes = await conn.execute(
        `SELECT DISTINCT tenant_id::text AS "tenantId", organization_id::text AS "organizationId" FROM ${table} ORDER BY 1, 2 LIMIT 1001`,
        [],
      ) as MaintenanceScope[]
      if (scopes.length > 1000) failCli('[internal] System encryption scope exceeds supported bound')
      systems.push({ entityId, fields, meta, keyId, scopes })
    }
    const customDocuments = await rotateCustomEntityDocuments(em, {
      beforeBatch: () => maintenance.assertLive(),
      encryptionService,
      oldKms,
      resumeCursor: providers?.resumeCursor,
      checkpointBatch: providers?.checkpointBatch,
      timestampForWrite: providers?.timestampForWrite,
      timestampForBatchWrite: providers?.timestampForBatchWrite,
      signal: providers?.signal,
      batchSize: providers?.batchSize,
      tenantId: tenantIdArg,
      organizationId: organizationIdArg,
      dryRun,
    })
    if (customDocuments > 0) {
      console.log(`${dryRun ? '[dry-run] ' : ''}Encrypted ${customDocuments} custom entity document(s).`)
    }
    // A dry run must not provision key material. `encryptEntityPayload` creates and
    // persists a tenant DEK in KMS/Vault the first time it runs for a tenant, so a
    // read-only preview would silently mutate KMS state (#5950). Probe read-only
    // once per key and report what a real run would rewrite.
    const dekAvailability = new Map<string, boolean>()
    const hasExistingDek = async (keyId: string): Promise<boolean> => {
      const cached = dekAvailability.get(keyId)
      if (cached !== undefined) return cached
      let available = false
      let unreachable = false
      try {
        available = Boolean(await encryptionService.getWriteDek(keyId))
      } catch (err) {
        if (!usesVaultWriteKeys) throw err
        unreachable = true
      }
      dekAvailability.set(keyId, available)
      const isSystemKey = keyId.startsWith('system:')
      const scopeLabel = isSystemKey ? `System key ${keyId}` : `Tenant ${keyId}`
      const subject = isSystemKey ? 'this key' : 'this tenant'
      if (unreachable) {
        rotationNotice(
          `[dry-run] ${scopeLabel}: no write key available (Vault unreachable or denied). Reporting the rows a real run would rewrite; the real run stops for ${subject} until Vault answers.`,
        )
      } else if (!available && usesVaultWriteKeys) {
        rotationNotice(
          `[dry-run] ${scopeLabel} has no Vault key yet, created on the real run. Reporting the rows a real run would rewrite; no key material was provisioned.`,
        )
      } else if (!available) {
        rotationNotice(
          `[dry-run] ${scopeLabel} has no data-encryption key yet. Reporting the rows a real run would encrypt; no key material was provisioned.`,
        )
      }
      return available
    }
    if (oldKms) {
      const updated = await rotateUnmappedStores({
        scope: { tenantId: tenantIdArg, organizationId: organizationIdArg },
        connection: conn,
        dryRun,
        previousKey: async id => (await oldKms.getTenantDek(id))?.key,
        targetKey: async id => {
          if (dryRun && !(await hasExistingDek(id))) return undefined
          return (await encryptionService.requireWriteDek(id, { createIfMissing: !dryRun }))?.key
        },
        providers,
        ownsColumn: (table, scope, column) => resolvedMaps.some(({ map, mapMeta }) =>
          mapMeta.meta.tableName === table && (mapMeta.meta.schema ?? 'public') === 'public'
          && mapMeta.tenantId === scope.tenantId
          && (!map.organizationId || map.organizationId === scope.organizationId)
          && mapMeta.fields.some(field => resolveProperty(mapMeta.meta, field.field).columnName === column),
        ),
        beforeBatch: () => maintenance.assertLive(),
      })
      if (updated) console.log(translate(
        'entities.rotation.unmappedRotated',
        '{count} rows with standalone encrypted values matched the rotation scope.',
        { count: updated },
      ))
    }
    if (!maps.length && !systems.length) {
      if (!customDocuments) console.log('No encryption maps found for the selected scope.')
      if (rotate) noticeRotationReindex(tenantIdArg, organizationIdArg, dryRun, translate)
      return
    }
    const resolveScopes = async (tenantId: string, organizationId: string | null) => {
      if (organizationId) return [{ tenantId, organizationId }]
      const orgs = await em.find(Organization, { tenant: tenantId }, { limit: 1001 })
      if (orgs.length > 1000) failCli('[internal] Organization scope exceeds supported maintenance bound')
      const scopes = orgs.map((org: Organization) => ({
        tenantId,
        organizationId: String(org.id),
      }))
      scopes.push({ tenantId, organizationId: null })
      return scopes
    }

    const oldDekCache = new Map<string, TenantDek | null>()
    // Rows this run could not rotate because their ciphertext opens under neither
    // the previous nor the current tenant key — surfaced in the closing summary so an
    // operator does not have to grep console.warn output for a batch of thousands.
    const unrecoverableRows: Array<{ entityId: string; field: string }> = []
    let unrecoverableCount = 0
    const recordUnrecoverable = (entityId: string, field: string, notice: string) => {
      unrecoverableCount += 1
      if (unrecoverableRows.length < 20) unrecoverableRows.push({ entityId, field })
      rotationNotice(notice)
    }
    const processScope = async (
      operationId: string,
      entityId: string,
      meta: any,
      fields: Array<{ field: string; hashField?: string | null }>,
      scope: MaintenanceScope,
      keyId: string,
    ): Promise<number> => {
      const primaryKeys: string[] = Array.isArray(meta?.primaryKeys) && meta.primaryKeys.length
        ? meta.primaryKeys.map((key: string) => resolveProperty(meta, key).columnName ?? key)
        : ['id']
      const columns = resolveEncryptionColumns(meta, primaryKeys, fields)
      const tableName = meta?.tableName
      if (!tableName) return 0
      const schema = meta?.schema ?? (providers ? 'public' : undefined)
      const qualifiedTable = schema
        ? `${quoteMaintenanceIdentifier(schema)}.${quoteMaintenanceIdentifier(tableName)}`
        : quoteMaintenanceIdentifier(tableName)
      let updated = 0
      const resumedCursor = providers?.resumeCursor ? await providers.resumeCursor(operationId) : null
      for await (const batch of readMaintenanceBatches(conn, qualifiedTable, columns, primaryKeys, scope, providers?.batchSize, resumedCursor)) {
      const committedWrites: Array<{ row: Record<string, unknown>; updates: Record<string, unknown> }> = []
      const dekAvailable = dryRun ? await hasExistingDek(keyId) : true
      // The scope pins one tenant, so the current DEK is the same for every row here.
      const currentDek = rotate && oldKms && dekAvailable ? await encryptionService.getWriteDek(keyId) : null
      if (rotate && oldKms && !oldDekCache.has(keyId)) {
        oldDekCache.set(keyId, await oldKms.getTenantDek(keyId))
      }
      const oldDek = oldDekCache.get(keyId) ?? null
      for (const originalRow of batch) {
        providers?.signal?.throwIfAborted()
        const row = decodeEncryptionRow(originalRow, columns)
        const recordId = primaryKeys.length === 1 && row[primaryKeys[0]!] != null ? String(row[primaryKeys[0]!]) : null
        const payload: Record<string, unknown> = {}
        const updates: Record<string, unknown> = {}
        const lookupOverrides = new Map<string, string>()
        let wouldRotateCredentials = false
        for (const rule of fields) {
          const resolved = resolveProperty(meta, rule.field)
          const col = resolved?.columnName
          if (!col) continue
          const rawValue = row[col]
          const originalValue = originalRow[col]
          if (rotate && oldKms && entityId === 'integrations:integration_credentials' && col === 'credentials' && !rule.hashField) {
            const result = await rotateIntegrationCredentialEnvelope(
              columns.get(col) && typeof rawValue === 'object' ? originalValue : rawValue,
              currentDek?.key,
              oldDek?.key,
              dryRun ? undefined : async () => {
                const targetDek = await encryptionService.requireWriteDek(keyId, { secret: true })
                return targetDek?.key ?? failCli('[internal] No target key available for integration credential rotation.')
              },
              { tenantId: keyId, entityId, field: rule.field, recordId },
            )
            if (result.kind === 'rotated') updates[col] = formatValueForColumn(resolved.prop, result.ciphertext)
            if (result.kind === 'unreadable') {
              const field = `${rule.field} (inner blob)`
              recordUnrecoverable(entityId, field, translate(
                'entities.rotation.unreadableCredential',
                'Skipping the inner credential blob in {entityId}.{field}: the envelope could not be opened and validated with the previous or current tenant key.',
                { entityId, field: rule.field },
              ))
            }
            if (result.kind === 'preview') wouldRotateCredentials = true
            if (result.kind !== 'unhandled') continue
          }
          // Rotate mode only touches values that look like an envelope (candidates to
          // re-key); encrypt mode only touches values that do not (plaintext to seal).
          // A shape-valid envelope encountered in encrypt mode is either already
          // correctly encrypted or sealed under a foreign DEK — either way, handing it
          // to encryptEntityPayload would either no-op or throw WRONG_KEY and abort the
          // whole run (#5951); mirror the filter the update path already applies below.
          if (isCiphertext(rawValue) ? !rotate : rotate) {
            continue
          }
          const isStructuredJson = Boolean(columns.get(col)) && rawValue !== null && typeof rawValue === 'object'
          payload[rule.field] = isStructuredJson && typeof originalValue === 'string' ? originalValue.trim() : rawValue
          if (rule.hashField) {
            const resolvedHash = resolveProperty(meta, rule.hashField)
            const hashCol = resolvedHash?.columnName
            if (hashCol) payload[rule.hashField] = row[hashCol]
          }
        }
        if (rotate && !Object.keys(payload).length && !Object.keys(updates).length && !wouldRotateCredentials) {
          continue
        }
        if (rotate && oldKms) {
          for (const rule of fields) {
            const value = payload[rule.field]
            if (typeof value !== 'string' || !isCiphertext(value)) continue
            const aadContext: AesGcmAadContext = { tenantId: keyId, entityId, field: rule.field, recordId }
            const decrypted = decryptWithOldKey(value, oldDek, aadContext)
            if (decrypted !== null) {
              payload[rule.field] = providers ? parseRotationFieldValue(decrypted) : decrypted
              if (providers && rule.hashField) {
                const lookupValue = parseDecryptedFieldValue(decrypted)
                lookupOverrides.set(rule.hashField, hashForLookup(typeof lookupValue === 'string' ? lookupValue : JSON.stringify(lookupValue)))
              }
              continue
            }
            // The old key did not open it. If the current key opens it under exact AAD (or v1),
            // the row was already rotated (a resumed run) — skip it cleanly. If it only opens under
            // currentDek with recordId=null, decrypt it into payload so encryptEntityPayload upgrades
            // it to recordId-bound v2 instead of throwing WRONG_KEY (#14953).
            if (currentDek) {
              const exactCurrent = value.endsWith(':v2')
                ? decryptWithAesGcm(value, currentDek.key, { aad: aadContext })
                : decryptWithAesGcm(value, currentDek.key)
              if (exactCurrent !== null) continue
              if (value.endsWith(':v2') && aadContext.recordId != null) {
                const unboundCurrent = decryptWithAesGcm(value, currentDek.key, {
                  aad: { ...aadContext, recordId: null },
                })
                if (unboundCurrent !== null) {
                  payload[rule.field] = providers ? parseRotationFieldValue(unboundCurrent) : unboundCurrent
                  if (providers && rule.hashField) {
                    const lookupValue = parseDecryptedFieldValue(unboundCurrent)
                    lookupOverrides.set(rule.hashField, hashForLookup(typeof lookupValue === 'string' ? lookupValue : JSON.stringify(lookupValue)))
                  }
                  continue
                }
              }
            }
            delete payload[rule.field]
            if (rule.hashField) delete payload[rule.hashField]
            recordUnrecoverable(entityId, rule.field,
              `Skipping ${entityId}.${rule.field}: its ciphertext opens under neither the previous nor the current tenant key. Re-run with the key that sealed it.`)
          }
        }
        if (!dekAvailable) {
          // Nothing was encrypted because no key exists and this run refuses to
          // create one. Count the rows a real run would rewrite by applying the
          // same plaintext/ciphertext filters the update path uses below.
          const wouldChange = fields.some((rule) => {
            const col = resolveProperty(meta, rule.field)?.columnName
            if (!col) return false
            const value = row[col]
            if (value === null || value === undefined) return false
            return rotate ? isCiphertext(value) : !isCiphertext(value)
          })
          if (wouldChange || wouldRotateCredentials) updated += 1
          continue
        }
        const encrypted = await encryptionService.encryptEntityPayload(
          entityId,
          payload,
          scope.tenantId,
          scope.organizationId,
          { createMissingDek: !dryRun, recordId },
        )
        for (const rule of fields) {
          const resolved = resolveProperty(meta, rule.field)
          const col = resolved?.columnName
          if (!col) continue
          const nextValue = (encrypted as any)[rule.field]
          if (nextValue !== undefined && nextValue !== row[col]) {
            if (!rotate && isCiphertext(row[col])) continue
            updates[col] = formatValueForColumn(resolved?.prop, nextValue)
          }
          if (rule.hashField) {
            const resolvedHash = resolveProperty(meta, rule.hashField)
            const hashCol = resolvedHash?.columnName
            const policyHash = encrypted[rule.hashField]
            const hashValue = policyHash === null ? null : lookupOverrides.get(rule.hashField) ?? policyHash
            if (hashCol && hashValue !== undefined && hashValue !== row[hashCol]) {
              updates[hashCol] = formatValueForColumn(resolvedHash?.prop, hashValue)
            }
          }
        }
        if (!Object.keys(updates).length && !wouldRotateCredentials) continue
        if (!dryRun) {
          await writeMaintenanceRow(conn, qualifiedTable, primaryKeys, originalRow, updates, scope, false, columns)
          if (providers) committedWrites.push({ row: originalRow, updates })
        }
        updated += 1
      }
      if (providers && committedWrites.length) await verifyMaintenanceBatch(conn, qualifiedTable, primaryKeys, committedWrites, scope, columns)
      if (!dryRun && providers?.checkpointBatch) await providers.checkpointBatch({ operationId, cursor: primaryKeys.map((key) => String(batch[batch.length - 1]![key])), readRows: batch.length, writtenRows: committedWrites.length })
      }
      return updated
    }

    const tenantTables = new Map<string, {
      entityId: string
      meta: EntityMetadata
      tenantId: string
      fields: Map<string, EncryptedFieldRule>
    }>()
    const deferredAccessLogFields = new Map<string, Map<string, EncryptedFieldRule>>()
    const printScopeProgress = (updated: number, entityId: string, organizationId: string | null) => {
      if (updated <= 0) return
      console.log(translate(
        'entities.rotation.encryptedRecords',
        '{prefix}Encrypted {count} record(s) for {entityId} org={organizationId}',
        { prefix: dryRun ? '[dry-run] ' : '', count: updated, entityId, organizationId: organizationId ?? 'null' },
      ))
    }
    let total = 0
    for (const { map, mapMeta } of resolvedMaps) {
      const { entityId, meta, fields, tenantId } = mapMeta
      if (resolveProperty(meta, 'tenant_id').columnName && !resolveProperty(meta, 'organization_id').columnName) {
        if (organizationIdArg || map.isActive === false) continue
        const key = JSON.stringify([meta.schema ?? 'public', meta.tableName, tenantId])
        const tenantTable = tenantTables.get(key) ?? { entityId, meta, tenantId, fields: new Map<string, EncryptedFieldRule>() }
        for (const rule of fields) {
          const column = resolveProperty(meta, rule.field).columnName ?? rule.field
          const existing = tenantTable.fields.get(column)
          if (!existing || (!existing.hashField && rule.hashField)) {
            tenantTable.fields.set(column, rule)
          }
        }
        tenantTables.set(key, tenantTable)
        continue
      }
      const scopes = await resolveScopes(tenantId, organizationIdArg ?? (map.organizationId ? String(map.organizationId) : null))
      for (const scope of scopes) {
        await maintenance.assertLive()
        const aggregateFields = entityId === accessLogRotationEntityId && scope.organizationId === null
          ? aggregateAccessLogColumns.get(scope.tenantId)
          : undefined
        if (aggregateFields) {
          const deferred = deferredAccessLogFields.get(scope.tenantId) ?? new Map<string, EncryptedFieldRule>()
          for (const rule of fields) {
            deferred.set(resolveProperty(meta, rule.field).columnName ?? rule.field, rule)
          }
          deferredAccessLogFields.set(scope.tenantId, deferred)
          continue
        }
        const operationId = JSON.stringify(['mapped-v1', String(map.id), meta.schema ?? 'public', meta.tableName, scope.tenantId, scope.organizationId])
        const updated = await processScope(operationId, entityId, meta, fields, scope, scope.tenantId)
        printScopeProgress(updated, entityId, scope.organizationId)
        total += updated
      }
    }

    for (const { entityId, meta, tenantId, fields } of tenantTables.values()) {
      await maintenance.assertLive()
      const operationId = JSON.stringify(['tenant-table-v1', meta.schema ?? 'public', meta.tableName, tenantId])
      const scope: MaintenanceScope = { tenantId, organizationId: null, withoutOrganizationColumn: true }
      const updated = await processScope(operationId, entityId, meta, Array.from(fields.values()), scope, tenantId)
      printScopeProgress(updated, entityId, null)
      total += updated
    }

    for (const [tenantId, columns] of aggregateAccessLogColumns) {
      await maintenance.assertLive()
      const operationId = JSON.stringify(['access-log-organization-aggregate-v1', accessLogMeta.schema ?? 'public', accessLogMeta.tableName, tenantId])
      const fields = new Map<string, EncryptedFieldRule>(columns.map(field => [field, { field }]))
      for (const [column, rule] of deferredAccessLogFields.get(tenantId) ?? []) fields.set(column, rule)
      const updated = await processScope(operationId, accessLogRotationEntityId, accessLogMeta, Array.from(fields.values()), { tenantId, organizationId: null }, tenantId)
      printScopeProgress(updated, accessLogRotationEntityId, null)
      total += updated
    }

    for (const { entityId, fields, meta, keyId, scopes } of systems) {
      for (const scope of scopes) {
        const operationId = JSON.stringify(['system-v1', entityId, scope.tenantId, scope.organizationId])
        total += await processScope(operationId, entityId, meta, fields, scope, keyId)
      }
    }
    if (total > 0) {
      console.log(`Encrypted ${total} record(s) across mapped entities.`)
    } else {
      console.log('All mapped entity fields already encrypted for the selected scope.')
    }
    if (skippedVector) {
      const vectorReindexCommand = `mercato search reindex --tenant ${tenantIdArg ?? '<id>'}${organizationIdArg ? ` --org ${organizationIdArg}` : ''} --purgeFirst`
      console.log(translate(
        'entities.rotation.vectorReindexSummary',
        '{prefix}vector entries are rebuilt, not rotated: run `{command}`',
        { prefix: dryRun ? '[dry-run] ' : '', command: vectorReindexCommand },
      ))
    }
    if (unrecoverableCount) {
      const maxListed = 20
      console.log(
        `\n⚠️  ${unrecoverableCount} field(s) could not be rotated — their ciphertext opens under neither `
          + 'the previous nor the current tenant key, so they were left untouched. See '
          + '"Key management" in apps/docs/docs/architecture/data-encryption.mdx for how to resolve these manually.',
      )
      for (const row of unrecoverableRows.slice(0, maxListed)) {
        console.log(`  - ${row.entityId}.${row.field}`)
      }
      if (unrecoverableCount > maxListed) {
        console.log(`  ... and ${unrecoverableCount - maxListed} more`)
      }
      failCli(
        `${unrecoverableCount} encrypted field(s) could not be rotated. The command left them untouched and did not complete successfully.`,
      )
    }
    if (rotate) noticeRotationReindex(tenantIdArg, organizationIdArg, dryRun, translate)
      },
    ))
  },
}

async function findRotationMapGaps(
  connection: MaintenanceConnection,
  maps: readonly ModuleEncryptionMap[],
  metadata: ReturnType<typeof buildEntityMetaRegistry>,
  tenantId: string | null,
  organizationId: string | null,
  aggregateAccessLogColumns: ReadonlyMap<string, readonly string[]>,
): Promise<string[]> {
  const missing: string[] = []
  const envelope = '^(?:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/=]*:[A-Za-z0-9+/]{22}==:v1|[A-Za-z0-9._-]{1,32}:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/=]*:[A-Za-z0-9+/]{22}==:v2)$'
  for (const map of maps) {
    const meta = metadata.get(map.entityId)
    const hasOrganizationColumn = Boolean(resolveProperty(meta, 'organization_id').columnName)
    if (!meta?.tableName || !resolveProperty(meta, 'tenant_id').columnName) continue
    if (!hasOrganizationColumn && organizationId) continue
    const table = `${quoteMaintenanceIdentifier(meta.schema ?? 'public')}.${quoteMaintenanceIdentifier(meta.tableName)}`
    for (const rule of map.fields) {
      const { columnName, prop } = resolveProperty(meta, rule.field)
      if (!columnName) continue
      const names = [...new Set([rule.field, columnName, prop?.name].filter((name): name is string => typeof name === 'string'))]
      const aggregateTenants = hasOrganizationColumn && map.entityId === accessLogRotationEntityId
        ? Array.from(aggregateAccessLogColumns).filter(([, columns]) => columns.includes(columnName)).map(([tenant]) => tenant)
        : []
      const aggregateScope = aggregateTenants.length
        ? 'OR (candidate.organization_id IS NULL AND candidate.tenant_id::text IN (SELECT jsonb_array_elements_text(?::jsonb)))'
        : ''
      const candidateOrgClause = hasOrganizationColumn
        ? 'AND (?::uuid IS NULL OR candidate.organization_id = ?::uuid)'
        : ''
      const mapOrgClause = hasOrganizationColumn
        ? `AND (map.organization_id IS NULL OR map.organization_id = candidate.organization_id ${aggregateScope})`
        : ''
      const ruleHashClause = hasOrganizationColumn
        ? "AND (map.organization_id IS NULL OR candidate.organization_id IS NOT NULL OR coalesce(rule->>'hashField', '') = '')"
        : ''
      const column = quoteMaintenanceIdentifier(columnName)
      const ciphertextPredicates = [`trim(both '"' from candidate.${column}::text) ~ ?`]
      const ciphertextParameters = [envelope]
      if (map.entityId === 'integrations:integration_credentials' && columnName === 'credentials') {
        ciphertextPredicates.push(`candidate.${column}::jsonb ->> ? ~ ?`)
        ciphertextParameters.push(ENCRYPTED_CREDENTIALS_BLOB_KEY, envelope)
      }
      const candidates = await connection.execute(
        `SELECT 1 FROM ${table} AS candidate
          WHERE candidate.tenant_id IS NOT NULL
            AND (?::uuid IS NULL OR candidate.tenant_id = ?::uuid)
            ${candidateOrgClause}
            AND (${ciphertextPredicates.join(' OR ')})
            AND NOT EXISTS (
              SELECT 1 FROM encryption_maps AS map
              WHERE map.entity_id = ? AND map.tenant_id = candidate.tenant_id
                ${mapOrgClause}
                AND map.deleted_at IS NULL AND map.is_active
                AND EXISTS (
                  SELECT 1 FROM jsonb_array_elements(map.fields_json) rule
                  WHERE rule->>'field' IN (SELECT jsonb_array_elements_text(?::jsonb))
                    ${ruleHashClause}
                )
            )
          LIMIT 1`,
        [
          tenantId,
          tenantId,
          ...(hasOrganizationColumn ? [organizationId, organizationId] : []),
          ...ciphertextParameters,
          map.entityId,
          ...(aggregateTenants.length ? [JSON.stringify(aggregateTenants)] : []),
          JSON.stringify(names),
        ],
      )
      if (!Array.isArray(candidates)) throw new Error('[internal] Invalid encryption map coverage result')
      if (candidates.length) missing.push(`${map.entityId}.${rule.field}`)
    }
  }
  return missing
}

function noticeRotationReindex(
  tenantId: string | null,
  organizationId: string | null,
  dryRun: boolean,
  translate: TranslateWithFallbackFn,
): void {
  const scope = (tenantId ? ` --tenant ${tenantId}` : '') + (organizationId ? ` --org ${organizationId}` : '')
  const tenantScope = tenantId ? ` --tenant ${tenantId}` : ''
  const notice = translate(
    'entities.rotation.reindex',
    'After rotation, rebuild entity index documents with "{queryIndexCommand}" and verify compact search token key versions with "{searchTokensStatusCommand}". If vector search is enabled, run "{vectorCommand}" and wait for its vector jobs before retiring the previous key.',
    {
      queryIndexCommand: `mercato query_index reindex${scope} --force`,
      searchTokensStatusCommand: `mercato query_index search-tokens:status${tenantScope}`,
      vectorCommand: `mercato search reindex${scope} --purgeFirst`,
    },
  )
  rotationNotice(`${dryRun ? '[dry-run] ' : ''}${notice}`)
}

function prepareDecryptionOptions(rest: string[]) {
  const args = parseArgs(rest)
  const { tenantId: tenantIdArg, organizationId: organizationIdArg } = readEntityEncryptionScope(args)
  const entityIdArg = (args.entity as string) || null
  const checkMode = Boolean(args.check)
  const dryRun = Boolean(args['dry-run'] || args.dry) || checkMode
  const deactivateMaps = Boolean(args['deactivate-maps'])
  const confirm = (args.confirm as string) || null
  const batchSize = Math.max(1, parseInt(String(args['batch-size'] || args.batchSize || '500'), 10) || 500)
  const sleepMs = Math.max(0, parseInt(String(args['sleep-ms'] || args.sleepMs || '0'), 10) || 0)
  const debug = Boolean(args.debug)

  if (!tenantIdArg) {
    failCli('--tenant <uuid> is required.')
  }

  if (!checkMode) {
    if (!confirm) {
      failCli('--confirm <tenantUuid> is required (safety gate). Pass the exact tenant UUID to confirm the operation.')
    }
    if (confirm !== tenantIdArg) {
      failCli(`--confirm value "${confirm}" does not match --tenant "${tenantIdArg}". Aborting.`)
    }
  }

  if (deactivateMaps && !dryRun && args['confirm-offline-maintenance'] !== tenantIdArg) {
    failCli('--deactivate-maps requires all application and worker writers stopped. Confirm offline maintenance with --confirm-offline-maintenance <tenantUuid>; restart every replica before resuming writes.')
  }

  return { args, tenantIdArg, organizationIdArg, entityIdArg, checkMode, dryRun, deactivateMaps, batchSize, sleepMs, debug }
}

type DecryptProcessingMap = {
  mapMeta: EncryptionMapMeta
  scope: { tenantId: string; organizationId: string | null }
}

async function resolveDecryptProcessingMaps(
  resolvedMaps: ReturnType<typeof resolveMapsOrFail>,
  allMaps: readonly EncryptionMap[],
  organizationIdArg: string | null,
  executeQuery: MaintenanceConnection['execute'],
): Promise<DecryptProcessingMap[]> {
  const groups = new Map<string, typeof resolvedMaps>()
  for (const entry of resolvedMaps) {
    const key = JSON.stringify([entry.mapMeta.tenantId, entry.mapMeta.entityId])
    groups.set(key, [...(groups.get(key) ?? []), entry])
  }
  const result: DecryptProcessingMap[] = []
  for (const entries of groups.values()) {
    const template = entries[0]!
    const { entityId, tenantId, meta } = template.mapMeta
    const table = meta.schema ? `"${meta.schema}"."${meta.tableName}"` : `"${meta.tableName}"`
    const scopes = new Set<string | null>(organizationIdArg ? [organizationIdArg] : [null])
    if (!organizationIdArg) {
      const rows = await executeQuery(`SELECT DISTINCT organization_id FROM ${table} WHERE tenant_id = ?`, [tenantId])
      for (const row of Array.isArray(rows) ? rows : []) scopes.add(row.organization_id ?? null)
    }
    for (const organizationId of scopes) {
      const hasExactPolicy = organizationId !== null && allMaps.some((map: EncryptionMap) => map.entityId === entityId && map.tenantId === tenantId && map.organizationId === organizationId)
      const applicable = organizationId === null ? [...entries].sort((left, right) => Number(Boolean(left.map.organizationId)) - Number(Boolean(right.map.organizationId))) : entries.filter(({ map }) => hasExactPolicy ? map.organizationId === organizationId : !map.organizationId)
      const fields = new Map<string, EncryptionMapMeta['fields'][number]>()
      for (const entry of applicable) {
        for (const field of entry.mapMeta.fields) {
          const existing = fields.get(field.field)
          fields.set(field.field, existing ? { ...existing, hashField: existing.hashField ?? field.hashField } : field)
        }
      }
      if (fields.size) result.push({ mapMeta: { ...template.mapMeta, fields: [...fields.values()] }, scope: { tenantId, organizationId } })
    }
  }
  return result
}

async function runDecryptCheck(
  conn: MaintenanceConnection,
  processingMaps: DecryptProcessingMap[],
  activeMapCount: number,
  getReadDeks: (tenantId: string) => Promise<TenantDek[]>,
): Promise<void> {
  const envValue = process.env.TENANT_DATA_ENCRYPTION ?? '(not set)'
  console.log(`TENANT_DATA_ENCRYPTION = ${envValue}`)
  console.log(`Active EncryptionMap records for scope: ${activeMapCount}`)
  let encryptedCandidatesSampled = 0
  let malformedPayloadCountSampled = 0
  // --check writes nothing, so an unreachable DEK is the diagnosis the operator came for,
  // not a reason to abort mid-inspection. Report every uninspectable entity, inspect the
  // rest, and let the closing gate below make the incomplete run exit non-zero.
  const uninspectableEntityIds: string[] = []
  const failedSampleScopes: string[] = []
  for (const { mapMeta, scope } of processingMaps) {
    const { entityId, meta, fields, tenantId } = mapMeta
    const deks = await getReadDeks(tenantId).catch((): TenantDek[] => [])
    if (!deks.length) {
      console.warn(`⚠ No DEK available for tenant ${tenantId}; cannot inspect ${entityId}.`)
      uninspectableEntityIds.push(entityId)
      continue
    }
    const pk = Array.isArray(meta?.primaryKeys) && meta.primaryKeys.length ? meta.primaryKeys[0] : 'id'
    const tableName = meta.tableName
    const schema = meta?.schema
    const qualifiedTable = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`
    const scopes = [scope]
    const fieldCols = fields.flatMap((field) => [
      resolveProperty(meta, field.field).columnName,
      field.hashField ? resolveProperty(meta, field.hashField).columnName : null,
    ].filter((column): column is string => Boolean(column)))
    const colList = Array.from(new Set([pk, ...fieldCols]))
    for (const scope of scopes) {
      let sampleRows: unknown
      try {
        sampleRows = await conn.execute(
          `SELECT ${colList.map((c: string) => `"${c}"`).join(', ')} FROM ${qualifiedTable} WHERE tenant_id = ? AND organization_id IS NOT DISTINCT FROM ? LIMIT 100`,
          [scope.tenantId, scope.organizationId],
        )
      } catch (error: unknown) {
        const scopeLabel = scope.organizationId ?? 'global'
        const errorMessage = error instanceof Error ? error.message : String(error)
        console.warn(`⚠ Could not sample ${entityId} for organization ${scopeLabel}: ${errorMessage}`)
        failedSampleScopes.push(`${entityId} (organization_id=${scopeLabel})`)
        continue
      }
      for (const row of Array.isArray(sampleRows) ? sampleRows : []) {
        let rowHasEncrypted = false
        for (const fieldRule of fields) {
          const resolved = resolveProperty(meta, fieldRule.field)
          const col = resolved?.columnName
          if (!col) continue
          const rawValue = row[col]
          if (rawValue === null || rawValue === undefined) continue
          try {
            decryptStrictWithReadDeks(String(rawValue), deks, {
              tenantId: mapMeta.tenantId,
              entityId,
              field: fieldRule.field,
              recordId: row[pk] != null ? String(row[pk]) : null,
            })
            rowHasEncrypted = true
          } catch (error: unknown) {
            if (isEncryptedPayloadShape(rawValue)) throw error
            if (error instanceof TenantDataEncryptionError && error.code === TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD) {
              malformedPayloadCountSampled++
            }
          }
        }
        if (rowHasEncrypted) encryptedCandidatesSampled++
      }
    }
  }
  console.log(`estimated encrypted candidates (sampled): ${encryptedCandidatesSampled}`)
  if (malformedPayloadCountSampled > 0) {
    console.warn(`⚠ malformed payloads (sampled): ${malformedPayloadCountSampled} — may indicate corruption`)
  } else {
    console.log(`malformed payloads (sampled): ${malformedPayloadCountSampled}`)
  }
  console.log('not a proof of absence — run full command + rerun --check to confirm')
  if (uninspectableEntityIds.length || failedSampleScopes.length) {
    const unavailableDekSummary = uninspectableEntityIds.length
      ? ` No DEK was available for ${uninspectableEntityIds.join(', ')}.`
      : ''
    const failedSampleSummary = failedSampleScopes.length
      ? ` Sample queries failed for ${failedSampleScopes.join(', ')}.`
      : ''
    failCli(
      `Encryption check incomplete.${unavailableDekSummary}${failedSampleSummary} `
        + 'The counts above cover only successfully inspected scopes.',
    )
  }
}

const decryptDatabase: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'decrypt-database',
  async run(rest) {
    const { args, tenantIdArg, organizationIdArg, entityIdArg, checkMode, dryRun, deactivateMaps, batchSize, sleepMs, debug } = prepareDecryptionOptions(rest)
    const container = await createRequestContainer()
    const { resolve } = container
    const em = resolve('em') as any
    const conn: any = em?.getConnection?.()
    if (!conn || typeof conn.execute !== 'function') {
      failCli('Unable to access raw database connection; aborting.')
    }

    if (!checkMode && !isTenantDataEncryptionEnabled()) {
      failCli('TENANT_DATA_ENCRYPTION is disabled; aborting. Data may already be decrypted.')
    }

    await runEncryptionMaintenance(
      container,
      {
        operation: 'encryption.entities.decrypt-database',
        dryRun,
        enterMaintenance: parseBooleanToken(String(args[ENTER_MAINTENANCE_FLAG] ?? '')) === true,
        exitMaintenance: parseBooleanToken(String(args[EXIT_MAINTENANCE_FLAG] ?? '')) === true,
      },
      async (maintenance) => {
    const metaByEntityId = buildEntityMetaRegistry(em)

    const mapWhere: any = { tenantId: tenantIdArg, deletedAt: null, isActive: true }
    if (organizationIdArg) mapWhere.$or = [{ organizationId: organizationIdArg }, { organizationId: null }]
    if (entityIdArg) mapWhere.entityId = entityIdArg
    const allMaps = await em.find(EncryptionMap, mapWhere, { orderBy: { organizationId: 'asc', createdAt: 'asc', id: 'asc' } })
    const systemScopedEntityIds = await getSystemScopedEntityIds()
    const maps = allMaps.filter((map: EncryptionMap) => {
      if (!systemScopedEntityIds.has(String(map.entityId))) return true
      console.warn(
        `Skipping ${map.entityId}: system-scoped entity. Its ciphertext is sealed under a system key that the tenant DEK cannot open, so this command leaves it untouched.`,
      )
      return false
    })

    if (!maps.length) {
      console.log('No active encryption maps found for the selected scope.')
      return
    }
    const resolvedMaps = resolveMapsOrFail(maps, metaByEntityId)
    const resolveProcessingMaps = (
      executeQuery: MaintenanceConnection['execute'] = (query, parameters) => conn.execute(query, parameters),
    ) => resolveDecryptProcessingMaps(resolvedMaps, allMaps, organizationIdArg, executeQuery)
    const processingMaps = await resolveProcessingMaps()


    const kms = createKmsService()
    const readDekCache = new Map<string, TenantDek[]>()
    const getReadDeks = async (tenantId: string): Promise<TenantDek[]> => {
      const cached = readDekCache.get(tenantId)
      if (cached) return cached
      const deks = await resolveReadDeks(kms, tenantId)
      readDekCache.set(tenantId, deks)
      return deks
    }

    if (checkMode) {
      await runDecryptCheck(conn, processingMaps, maps.length, getReadDeks)
      return
    }

    let totalRowsFetched = 0
    let totalRowsUpdated = 0
    let totalHashFieldsCleared = 0
    const totalHashFieldsSkipped = new Set<string>()
    let totalMalformedPayloadCount = 0
    const malformedByLocation = new Map<string, number>()
    let totalEntitiesProcessed = 0

    const deksByTenantId = new Map<string, TenantDek[]>()
    for (const { mapMeta } of resolvedMaps) {
      if (deksByTenantId.has(mapMeta.tenantId)) continue
      const deks = await getReadDeks(mapMeta.tenantId)
      if (!deks.length) {
        failCli(`No DEK available for tenant ${mapMeta.tenantId}. No rows were changed.`)
      }
      deksByTenantId.set(mapMeta.tenantId, deks)
    }

    for (const { mapMeta, scope } of processingMaps) {
      const { entityId, meta, fields, tenantId } = mapMeta
      const deks = deksByTenantId.get(tenantId)!
      const pk = Array.isArray(meta?.primaryKeys) && meta.primaryKeys.length ? meta.primaryKeys[0] : 'id'
      const tableName = meta.tableName
      const schema = meta?.schema
      const qualifiedTable = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`
      const columns = resolveEncryptionColumns(meta, [pk], fields)
      const selectList = selectEncryptionColumns(columns)
      totalEntitiesProcessed++

      const scopes = [scope]

      for (const scope of scopes) {
        let lastId: string | null = null
        let scopeMalformedCount = 0

        while (true) {
          await maintenance.assertLive()
          let selectSql = `SELECT ${selectList} FROM ${qualifiedTable} WHERE tenant_id = ? AND organization_id IS NOT DISTINCT FROM ?`
          const selectParams: unknown[] = [scope.tenantId, scope.organizationId]
          if (lastId !== null) {
            selectSql += ` AND "${pk}" > ?`
            selectParams.push(lastId)
          }
          selectSql += ` ORDER BY "${pk}" LIMIT ?`
          selectParams.push(batchSize)

          const batchRows = await conn.execute(selectSql, selectParams)
          const batch = Array.isArray(batchRows) ? batchRows : []
          if (!batch.length) break

          lastId = String(batch[batch.length - 1]![pk])
          totalRowsFetched += batch.length

          const batchStart = Date.now()
          await conn.execute('BEGIN')
          let batchCommitted = false
          try {
            for (const originalRow of batch) {
              const row = decodeEncryptionRow(originalRow, columns)
              const updates: Record<string, unknown> = {}
              let rowDecrypted = false

              for (const fieldRule of fields) {
                const resolved = resolveProperty(meta, fieldRule.field)
                const col = resolved?.columnName
                if (!col) continue
                const rawValue = row[col]
                if (rawValue === null || rawValue === undefined) continue
                try {
                  const decrypted = decryptStrictWithReadDeks(String(rawValue), deks, {
                    tenantId,
                    entityId,
                    field: fieldRule.field,
                    recordId: row[pk] != null ? String(row[pk]) : null,
                  })
                  updates[col] = formatDecryptedValueForColumn(decrypted, Boolean(columns.get(col)))
                  rowDecrypted = true
                } catch (error: unknown) {
                  if (error instanceof TenantDataEncryptionError) {
                    if (error.code === TenantDataEncryptionErrorCode.AUTH_FAILED) {
                      if (isEncryptedPayloadShape(rawValue)) throw error
                    } else if (error.code === TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD) {
                      scopeMalformedCount++
                      const locationKey = `${tableName}:${col}`
                      malformedByLocation.set(locationKey, (malformedByLocation.get(locationKey) ?? 0) + 1)
                      console.warn(`⚠ MALFORMED_PAYLOAD for ${entityId} field "${col}" row ${row[pk]}; skipping field.`)
                    } else {
                      throw error
                    }
                  } else {
                    throw error
                  }
                }
              }

              if (rowDecrypted) {
                for (const fieldRule of fields) {
                  if (!fieldRule.hashField) continue
                  const resolvedHash = resolveProperty(meta, fieldRule.hashField)
                  const hashCol = resolvedHash?.columnName
                  if (!hashCol) {
                    const skippedKey = `${tableName}:${fieldRule.hashField}`
                    if (!totalHashFieldsSkipped.has(skippedKey)) {
                      console.warn(`⚠ Hash column "${fieldRule.hashField}" not found in metadata for ${entityId}; skipping.`)
                      totalHashFieldsSkipped.add(skippedKey)
                    }
                    continue
                  }
                  updates[hashCol] = null
                  totalHashFieldsCleared++
                }
              }

              if (Object.keys(updates).length > 0) {
                if (!dryRun) {
                  await updateEncryptionColumns(conn, qualifiedTable, pk, originalRow, columns, updates, scope)
                }
                totalRowsUpdated++
              }
            }
            await conn.execute('COMMIT')
            batchCommitted = true
          } catch (fatalErr: any) {
            if (!batchCommitted) {
              try { await conn.execute('ROLLBACK') } catch {}
            }
            console.error(`Fatal error during batch processing for ${entityId}: ${(fatalErr as Error)?.message || String(fatalErr)}`)
            throw fatalErr
          }

          const batchDurationMs = Date.now() - batchStart
          if (debug) {
            console.log(
              `[debug] Batch ${entityId} org=${scope.organizationId ?? 'null'}: ${batch.length} rows in ${batchDurationMs}ms, scopeMalformed=${scopeMalformedCount}`,
            )
            if (batchDurationMs > 30_000) {
              console.warn('⚠ Batch took >30s; consider reducing --batch-size.')
            }
          }
          if (sleepMs > 0) {
            await new Promise<void>((r) => setTimeout(r, sleepMs))
          }
        }

        totalMalformedPayloadCount += scopeMalformedCount
      }
    }

    const prefix = dryRun ? '[dry-run] ' : ''
    console.log(`\n${prefix}Decryption summary:`)
    console.log(`  Rows fetched:        ${totalRowsFetched}`)
    console.log(`  Rows updated:        ${totalRowsUpdated}`)
    console.log(`  Entities processed:  ${totalEntitiesProcessed}`)
    console.log(`  Hash fields cleared: ${totalHashFieldsCleared}`)
    if (totalHashFieldsSkipped.size > 0) {
      console.log(`  Hash fields skipped (missing columns): ${Array.from(totalHashFieldsSkipped).join(', ')}`)
    }
    if (totalMalformedPayloadCount > 0) {
      console.warn(
        `  ⚠ ${totalMalformedPayloadCount} field value(s) returned MALFORMED_PAYLOAD and were skipped; these may be corrupted ciphertexts. Investigate before assuming decryption is complete.`,
      )
      if (debug && malformedByLocation.size > 0) {
        const top = Array.from(malformedByLocation.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
        console.log('  Top malformed locations:')
        for (const [loc, count] of top) {
          console.log(`    ${loc}: ${count}`)
        }
      }
      failCli(
        `${totalMalformedPayloadCount} field value(s) could not be decrypted because their ciphertext was malformed. Encryption maps were left active.`,
      )
    }

    const retiring = resolvedMaps.filter(({ map }) => !organizationIdArg || Boolean(map.organizationId))
    if (deactivateMaps && !dryRun) {
      if (retiring.length) {
        const policySignature = (policies: EncryptionMap[]) => JSON.stringify(policies.map((map) => [map.id, map.entityId, map.tenantId, map.organizationId, map.fieldsJson]).sort((left, right) => String(left[0]).localeCompare(String(right[0]))))
        const selectedPolicySignature = policySignature(allMaps)
        await maintenance.hold?.setReopenBarrier?.(null)
        await (em as EntityManager).transactional(async (transaction) => {
          const executeProtected = (query: string, parameters: unknown[] = []) =>
            transaction.getConnection().execute(query, parameters, 'all', transaction.getTransactionContext())
          const tables = Array.from(new Set(resolvedMaps.map(({ mapMeta }) => {
            const { meta } = mapMeta
            return meta.schema ? `"${meta.schema}"."${meta.tableName}"` : `"${meta.tableName}"`
          }))).sort((left, right) => left.localeCompare(right))
          await executeProtected(`LOCK TABLE encryption_maps, ${tables.join(', ')} IN SHARE ROW EXCLUSIVE MODE`)
          const lockedPolicies = await transaction.find(EncryptionMap, mapWhere, { refresh: true })
          if (policySignature(lockedPolicies) !== selectedPolicySignature) {
            failCli('[internal] Encryption policies changed during maintenance. Maps remain active; retry against the current policies.')
          }
          for (const { mapMeta, scope } of await resolveProcessingMaps(executeProtected)) {
            const { meta, fields, entityId, tenantId } = mapMeta
            const table = meta.schema ? `"${meta.schema}"."${meta.tableName}"` : `"${meta.tableName}"`
            const columns = fields.map((field) => resolveProperty(meta, field.field).columnName).filter((column): column is string => Boolean(column))
            const scopes = [scope]
            for (const scope of scopes) {
              const primaryKey = meta.primaryKeys?.[0] ?? 'id'
              const selectedColumns = [...new Set([primaryKey, ...columns])]
              let lastVerifiedId: string | null = null
              while (true) {
                let query = `SELECT ${selectedColumns.map((column) => `"${column}"`).join(', ')} FROM ${table} WHERE tenant_id = ? AND organization_id IS NOT DISTINCT FROM ?`
                const parameters: unknown[] = [scope.tenantId, scope.organizationId]
                if (lastVerifiedId !== null) {
                  query += ` AND "${primaryKey}" > ?`
                  parameters.push(lastVerifiedId)
                }
                query += ` ORDER BY "${primaryKey}" LIMIT ?`
                parameters.push(batchSize)
                const rows = await executeProtected(query, parameters)
                const batch = Array.isArray(rows) ? rows : []
                if (!batch.length) break
                if (batch.some((row) => columns.some((column) => isEncryptedPayloadShape(row[column])))) {
                  failCli('[internal] Encrypted values remain during the protected final sweep. Encryption maps remain active; stop writers and retry.')
                }
                lastVerifiedId = String(batch[batch.length - 1]![primaryKey])
              }
            }
          }
          const ids = retiring.map(({ map }) => map.id)
          if (ids.some((id) => typeof id !== 'string' || !id)) failCli('[internal] Cannot retire an encryption map without its identifier.')
          await executeProtected(`UPDATE encryption_maps SET is_active = false, deleted_at = now() WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(', ')}) AND deleted_at IS NULL`, [tenantIdArg, ...ids])
        })
        await maintenance.hold?.setReopenBarrier?.(new Date().toISOString())
        console.warn('⚠ Restart all application replicas before resuming writes — in-process map caches may still be active.')
      }
      if (organizationIdArg && resolvedMaps.some(({ map }) => !map.organizationId)) {
        console.warn('⚠ Tenant-wide fallback encryption maps remain active after organization-only decryption. Run a complete tenant sweep before retiring them.')
      }
    }

    if (deactivateMaps && dryRun) {
      console.log(`[dry-run] Would deactivate ${retiring.length} EncryptionMap record(s).`)
    }

    if (!dryRun && organizationIdArg) {
      console.log(`\n✅ Organization-scoped decryption complete. Keep tenant encryption enabled; tenant-wide fallback policies may still protect other organizations. Restart replicas before resuming writes.`)
    }
    if (!dryRun && !organizationIdArg) {
      console.log(`\n✅ Decryption complete. Required next steps:`)
      console.log(`   1. Set TENANT_DATA_ENCRYPTION=false in your environment / secrets`)
      console.log(`   2. Restart all application replicas`)
      console.log(`   3. Run: mercato query_index reindex --tenant ${tenantIdArg}  ← run after env flip + restart; search/filter degraded until this completes`)
      console.log(`   4. Run: mercato entities decrypt-database --tenant ${tenantIdArg} --check  to confirm no encrypted values remain`)
      console.log(`   NOTE: if the run was long and concurrent inserts occurred, run again before step 4 — it is idempotent.`)
    }
      },
    )
  },
}

/**
 * Encrypt rows that a **system-scoped** encryption map covers, and optionally rotate
 * already-encrypted system-scoped rows from a previous derived root key.
 *
 * `rotate-encryption-key` walks the `encryption_maps` table and skips every row without
 * a `tenant_id`, while system-scoped maps are declared in module code
 * (`defaultEncryptionMaps` with `keyScope: 'system'`) and cover pre-tenant records that
 * have no tenant at all — onboarding requests being the first such entity. Without a
 * backfill those historical rows stay plaintext forever, since only the write path
 * encrypts.
 *
 * Without `TENANT_DATA_ENCRYPTION_OLD_KEY`, the command is forward-only
 * (plaintext → ciphertext) and skips already-encrypted envelopes. When
 * `TENANT_DATA_ENCRYPTION_OLD_KEY` is set, any ciphertext that does not open under the
 * current system DEK is decrypted with the DEK derived from the old root
 * (`DerivedKeyKmsService`), resealed under the current system DEK, and has its lookup
 * hash recomputed; values that already open under the current system DEK are left
 * untouched, and values that open under neither key are left untouched, counted, and
 * cause the command to exit non-zero. It is idempotent, so a partial run can simply be
 * repeated.
 */
const backfillSystemEncryption: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'backfill-system-encryption',
  async run(rest) {
    const args = parseArgs(rest)
    const entityIdArg = (args.entity as string) || null
    const dryRun = Boolean(args['dry-run'] || args.dry)
    const batchSize = Math.max(1, parseInt(String(args['batch-size'] || args.batchSize || '500'), 10) || 500)
    const debug = Boolean(args.debug)
    const rawOldKey = process.env[OLD_ENCRYPTION_KEY_ENV]
    const oldKey = rawOldKey ? normalizeKeyInput(rawOldKey) || null : null
    const oldKms = oldKey ? new DerivedKeyKmsService(oldKey) : null

    if (!isTenantDataEncryptionEnabled()) {
      console.error('TENANT_DATA_ENCRYPTION is disabled; aborting. Enable encryption before backfilling.')
      return
    }

    const systemMaps = getDefaultEncryptionMaps(await resolveEncryptionMapModules()).filter((map) => map.keyScope === 'system')
    if (!systemMaps.length) {
      console.log('No system-scoped encryption maps are declared by the installed modules. Nothing to backfill.')
      return
    }
    const selectedMaps = entityIdArg ? systemMaps.filter((map) => map.entityId === entityIdArg) : systemMaps
    if (!selectedMaps.length) {
      console.error(`No system-scoped encryption map declared for entity "${entityIdArg}".`)
      console.error(`Known system-scoped entities: ${systemMaps.map((map) => map.entityId).join(', ')}`)
      return
    }

    const container = await createRequestContainer()
    const { resolve } = container
    const em = resolve('em') as any
    const conn: any = em?.getConnection?.()
    if (!conn || typeof conn.execute !== 'function') {
      console.error('Unable to access raw database connection; aborting.')
      return
    }

    const encryptionService = new TenantDataEncryptionService(em as any, {
      kms: createKmsService(),
      isolatedKeyCache: true,
      defaultEncryptionMaps: systemMaps,
      ...(oldKms ? { strictProvider: true } : {}),
    })
    if (!encryptionService.isEnabled()) {
      console.error('Encryption service is not enabled (KMS unhealthy). Aborting without touching any row.')
      return
    }

    await runEncryptionMaintenance(
      container,
      {
        operation: 'encryption.entities.backfill-system-encryption',
        dryRun,
        enterMaintenance: parseBooleanToken(String(args[ENTER_MAINTENANCE_FLAG] ?? '')) === true,
        exitMaintenance: parseBooleanToken(String(args[EXIT_MAINTENANCE_FLAG] ?? '')) === true,
      },
      async (maintenance) => {
    const metaByEntityId = buildEntityMetaRegistry(em)
    const prefix = dryRun ? '[dry-run] ' : ''
    let totalRowsScanned = 0
    let totalRowsUpdated = 0
    let totalRowsUnchanged = 0
    let totalUnreadableFields = 0
    const unreadableSamples: Array<{ entityId: string; field: string }> = []
    const recordUnreadable = (entityId: string, field: string) => {
      totalUnreadableFields += 1
      if (unreadableSamples.length < 20) unreadableSamples.push({ entityId, field })
      console.warn(
        `Skipping ${entityId}.${field}: its ciphertext opens under neither the current nor the previous system key. Re-run with the key that sealed it.`,
      )
    }

    for (const map of selectedMaps) {
      const entityId = map.entityId
      const meta = metaByEntityId.get(entityId)
      if (!meta) {
        console.warn(`Skipping ${entityId}: entity metadata not found (is the owning module enabled?).`)
        continue
      }
      const tableName = meta?.tableName
      if (!tableName) {
        console.warn(`Skipping ${entityId}: entity has no table name.`)
        continue
      }
      const primaryKey = Array.isArray(meta?.primaryKeys) && meta.primaryKeys.length ? meta.primaryKeys[0] : 'id'
      const { columnName: primaryKeyColumn } = resolveProperty(meta, primaryKey)
      const pkColumn = primaryKeyColumn ?? primaryKey
      const qualifiedTable = meta?.schema ? `"${meta.schema}"."${tableName}"` : `"${tableName}"`

      const columns = new Set<string>([pkColumn])
      for (const rule of map.fields) {
        const resolved = resolveProperty(meta, rule.field)
        if (resolved.columnName) columns.add(resolved.columnName)
        if (rule.hashField) {
          const resolvedHash = resolveProperty(meta, rule.hashField)
          if (resolvedHash.columnName) columns.add(resolvedHash.columnName)
        }
      }
      const columnList = Array.from(columns)
      const selectList = columnList.map((column) => `"${column}"`).join(', ')

      // Same dry-run guarantee as rotate-encryption-key: previewing must not make
      // the KMS provision this entity's system DEK as a side effect (#5950).
      const keyId = resolveEncryptionKeyId(entityId, 'system', null)
      let currentDekLoaded = dryRun
      let currentDek: TenantDek | null = dryRun && keyId
        ? await encryptionService.getWriteDek(keyId)
        : null
      const systemDekAvailable = dryRun ? Boolean(currentDek) : true
      if (!systemDekAvailable) {
        console.warn(
          `[dry-run] ${entityId} has no system data-encryption key yet. Reporting the rows a real run would encrypt; no key material was provisioned.`,
        )
      }
      const loadCurrentDek = async (): Promise<TenantDek | null> => {
        if (currentDekLoaded) return currentDek
        currentDekLoaded = true
        currentDek = keyId ? await encryptionService.getWriteDek(keyId) : null
        return currentDek
      }
      const oldDek = oldKms && keyId ? await oldKms.getTenantDek(keyId) : null

      let cursor: unknown = null
      let entityRowsScanned = 0
      let entityRowsUpdated = 0
      let entityRowsUnchanged = 0

      for (;;) {
        await maintenance.assertLive()
        const selectSql = cursor === null
          ? `select ${selectList} from ${qualifiedTable} order by "${pkColumn}" asc limit ?`
          : `select ${selectList} from ${qualifiedTable} where "${pkColumn}" > ? order by "${pkColumn}" asc limit ?`
        const params = cursor === null ? [batchSize] : [cursor, batchSize]
        const rows = await conn.execute(selectSql, params)
        const list = Array.isArray(rows) ? rows : []
        if (!list.length) break

        for (const row of list) {
          entityRowsScanned += 1
          cursor = row[pkColumn]
          const recordId = row[pkColumn] != null ? String(row[pkColumn]) : null
          const payload: Record<string, unknown> = {}
          const rotatedFields = new Set<string>()
          let hasWork = false
          for (const rule of map.fields) {
            const resolved = resolveProperty(meta, rule.field)
            if (!resolved.columnName) continue
            const rawValue = row[resolved.columnName]
            // Without an old key, only plaintext belongs in the payload (#5951). With
            // `TENANT_DATA_ENCRYPTION_OLD_KEY`, ciphertext that already opens under the
            // current system DEK stays untouched; ciphertext that opens under the old
            // derived DEK is decrypted so it can be resealed and rehashed; unreadable
            // ciphertext is left untouched, counted, and fails the run at the end.
            if (rawValue !== null && rawValue !== undefined && isEncryptedPayloadShape(rawValue)) {
              if (!oldKms) continue
              const aadContext: AesGcmAadContext = { tenantId: keyId, entityId, field: rule.field, recordId }
              const activeDek = await loadCurrentDek()
              if (activeDek?.key && decryptWithEntityKey(rawValue, activeDek, aadContext) !== null) {
                continue
              }
              const decrypted = decryptWithOldKey(rawValue, oldDek, aadContext)
              if (decrypted === null) {
                recordUnreadable(entityId, rule.field)
                continue
              }
              payload[rule.field] = decrypted
              rotatedFields.add(rule.field)
              hasWork = true
              if (rule.hashField) {
                const resolvedHash = resolveProperty(meta, rule.hashField)
                if (resolvedHash.columnName) payload[rule.hashField] = row[resolvedHash.columnName]
              }
              continue
            }
            payload[rule.field] = rawValue
            if (rawValue !== null && rawValue !== undefined) hasWork = true
            if (rule.hashField) {
              const resolvedHash = resolveProperty(meta, rule.hashField)
              if (resolvedHash.columnName) payload[rule.hashField] = row[resolvedHash.columnName]
            }
          }
          if (!hasWork) continue
          if (!systemDekAvailable) {
            // `hasWork` already means a real run would rewrite this row.
            entityRowsUpdated += 1
            continue
          }

          const encrypted = await encryptionService.encryptEntityPayload(
            entityId,
            payload,
            null,
            null,
            { createMissingDek: !dryRun, recordId },
          )
          const updates: Record<string, unknown> = {}
          for (const rule of map.fields) {
            if (!Object.prototype.hasOwnProperty.call(payload, rule.field)) continue
            const resolved = resolveProperty(meta, rule.field)
            if (resolved.columnName) {
              const nextValue = encrypted[rule.field]
              if (rotatedFields.has(rule.field)) {
                if (typeof nextValue !== 'string' || nextValue === payload[rule.field] || !isEncryptedPayloadShape(nextValue)) {
                  failCli(`Current system DEK is unavailable for ${entityId}.${rule.field}; refusing to overwrite ciphertext with plaintext.`)
                }
              }
              if (nextValue !== undefined && nextValue !== row[resolved.columnName]) {
                updates[resolved.columnName] = formatValueForColumn(resolved.prop, nextValue)
              }
            }
            if (rule.hashField) {
              const resolvedHash = resolveProperty(meta, rule.hashField)
              const nextHash = encrypted[rule.hashField]
              if (resolvedHash.columnName && nextHash !== undefined && nextHash !== row[resolvedHash.columnName]) {
                updates[resolvedHash.columnName] = formatValueForColumn(resolvedHash.prop, nextHash)
              }
            }
          }
          if (!Object.keys(updates).length) {
            entityRowsUnchanged += 1
            if (debug) console.warn(`[backfill-system-encryption] ${entityId} ${String(row[pkColumn])}: plaintext left unchanged`)
            continue
          }
          if (!dryRun) {
            const setSql = Object.keys(updates).map((column) => `"${column}" = ?`).join(', ')
            await conn.execute(
              `update ${qualifiedTable} set ${setSql} where "${pkColumn}" = ?`,
              [...Object.values(updates), row[pkColumn]],
            )
          }
          entityRowsUpdated += 1
        }

        if (list.length < batchSize) break
      }

      totalRowsScanned += entityRowsScanned
      totalRowsUpdated += entityRowsUpdated
      totalRowsUnchanged += entityRowsUnchanged
      console.log(`${prefix}${entityId}: scanned ${entityRowsScanned}, encrypted ${entityRowsUpdated}`)
    }

    console.log(`\n${prefix}Backfill summary:`)
    console.log(`  Rows scanned:   ${totalRowsScanned}`)
    console.log(`  Rows encrypted: ${totalRowsUpdated}`)
    if (totalUnreadableFields > 0) {
      console.log(`  Unreadable fields: ${totalUnreadableFields}`)
    }
    if (totalRowsUnchanged > 0) {
      console.warn(
        `  ⚠ ${totalRowsUnchanged} row(s) held plaintext that could not be encrypted — the system DEK was unavailable. Verify the KMS/fallback key, then re-run (use --debug to list the rows).`,
      )
    }
    if (totalUnreadableFields > 0) {
      const maxListed = 20
      console.warn(
        `  ⚠ ${totalUnreadableFields} field value(s) could not be opened under either the current or previous system key and were left untouched.`,
      )
      for (const sample of unreadableSamples.slice(0, maxListed)) {
        console.warn(`    - ${sample.entityId}.${sample.field}`)
      }
      if (totalUnreadableFields > maxListed) {
        console.warn(`    ... and ${totalUnreadableFields - maxListed} more`)
      }
      failCli(
        `${totalUnreadableFields} system-encrypted field value(s) could not be decrypted under the current or previous system key. The command left them untouched and did not complete successfully.`,
      )
    }
    if (!dryRun && totalRowsUpdated > 0) {
      console.log('\n✅ Backfill complete. Re-run with --dry-run to confirm no plaintext rows remain.')
    }
      },
    )
  },
}

const checkKmsReadiness: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'check-kms-readiness',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantIdRaw = (args.tenant as string) || (args.tenantId as string) || null
    const tenantId = tenantIdRaw ? tenantIdRaw.trim() : null
    if (tenantId && !z.uuid().safeParse(tenantId).success) {
      failCli(`--tenant "${tenantId}" is not a valid UUID.`)
    }
    const batchSizeRaw = args['batch-size'] ?? args.batchSize
    const batchSize = batchSizeRaw !== undefined
      ? Math.max(1, Number.parseInt(String(batchSizeRaw), 10) || 500)
      : 500

    const container = await createRequestContainer()
    try {
      const { resolve } = container
      const em = resolve('em') as EntityManager
      const conn = em?.getConnection?.() as { execute?: (sql: string, params?: unknown[]) => Promise<unknown> } | undefined
      if (!conn || typeof conn.execute !== 'function') {
        failCli('Unable to access raw database connection; aborting.')
      }

      const modules = getCliModules()
      const loadedModuleIds = modules.map((mod) => mod.id)
      const declaredMaps = getDefaultEncryptionMaps(await resolveEncryptionMapModules())
      const systemScopedEntityIds = new Set(
        declaredMaps.filter((map) => map.keyScope === 'system').map((map) => map.entityId),
      )
      const declaredFieldsByEntityId = new Map<string, Set<string>>()
      for (const map of declaredMaps) {
        const set = declaredFieldsByEntityId.get(map.entityId) ?? new Set<string>()
        for (const f of map.fields) set.add(f.field)
        declaredFieldsByEntityId.set(map.entityId, set)
      }

      const entityMetadata: EntityTableMetadata[] = []
      for (const meta of listEntityMetadata(em)) {
        if (!meta.tableName) continue
        const entityId = resolveEntityIdFromMetadata(meta)
        if (!entityId) continue
        const declaredFields = declaredFieldsByEntityId.get(entityId)
        const encryptedColumns = new Set<string>()
        if (declaredFields) {
          for (const field of declaredFields) {
            const prop = meta.properties?.[field]
            if (prop?.fieldNames?.[0]) encryptedColumns.add(prop.fieldNames[0])
            else encryptedColumns.add(field)
          }
        }
        entityMetadata.push({
          schemaName: meta.schema ?? 'public',
          tableName: meta.tableName,
          entityId,
          encryptedColumns,
        })
      }

      const sources = discoverKmsReadinessSourcesFromContainer(container as unknown as {
        registrations?: Record<string, unknown>
        resolve?: (name: string, opts?: { allowUnregistered?: boolean }) => unknown
      })

      const result = await runKmsReadinessCheck({
        query: async (sql, params) => {
          const rows = await conn.execute!(sql, params ? [...params] : [])
          return Array.isArray(rows) ? rows as ReadonlyArray<Record<string, unknown>> : []
        },
        tenantId,
        batchSize,
        loadedModuleIds,
        entityMetadata,
        systemScopedEntityIds,
        sources,
        onProgress: (msg) => console.log(msg),
      })

      console.log(formatKmsReadinessReport(result))
      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode
      }
    } finally {
      await (container as { dispose?: () => Promise<void> }).dispose?.()
    }
  },
}

// Keep default export stable (install first for help listing)
export default [seedDefs, reinstallDefs, addField, seedEncryptionMaps, rotateEncryptionKey, decryptDatabase, backfillSystemEncryption, rehashLookups, checkKmsReadiness]
