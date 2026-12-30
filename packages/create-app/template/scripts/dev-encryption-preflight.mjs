import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { parseEnv } from 'node:util'

const FAILURE = '[setup] Encryption compatibility could not be verified; database writes are blocked. Restore the original TENANT_DATA_ENCRYPTION settings and encryption keys, and check Vault/KMS access (including historical tenant keys and FORMS_ENCRYPTION_MASTER_KEY). Do not regenerate keys or reinstall this database. Confirm DATABASE_URL targets the intended database and matching application packages are installed and built. Inspect permissions and unsupported encrypted stores with your administrator, or select a separate empty database. No preflight database or KMS writes were performed.'
const PUBLISHED_KEY_EXIT = 78
const BUDGET_FAILURES = {
  'timed-out': '[setup] Encryption compatibility check timed out or its database query was canceled; database writes are blocked. Check database load and retry setup after resolving the resource bottleneck, or raise OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS for a large database. No preflight database or KMS writes were performed.',
  'invalid-timeout': '[setup] OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS must be a whole number of milliseconds between 1000 and 3600000; database writes are blocked. Correct or remove the value and retry setup. No preflight database or KMS writes were performed.',
  'limit-exceeded': '[setup] Encryption compatibility check exceeded its sample row or byte limit; database writes are blocked. Ask your administrator to inspect large candidate rows or stores before retrying setup. No preflight database or KMS writes were performed.',
}
const MAX_ROWS = 100_000
const SAMPLE_ROWS_PER_SCOPE = 5
const ENVELOPE_MARKER = '==:v'
const ENVELOPE_PATTERN = `[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]*={0,2}:[A-Za-z0-9+/]{22}${ENVELOPE_MARKER}[0-9]+`
const ENVELOPE_CANDIDATE = new RegExp(`^(?:[A-Za-z0-9._-]{1,32}:)?${ENVELOPE_PATTERN}$`)
const OPAQUE_BINARY_COLUMNS = new Set([
  'document_contents.yjs_state',
  'document_versions.yjs_snapshot',
  'enterprise_kms_dek_envelopes.wrapped_dek_blob',
])
const SEARCH_TOKEN_TABLES = new Set(['search_tokens', 'search_tokens_v2', 'search_tokens_legacy'])
const SCALAR_TEXT_TYPES = new Set(['text', 'varchar', 'bpchar'])
const SCALAR_NON_ENVELOPE_TYPES = new Set(['uuid', 'timestamp', 'timestamptz', 'date', 'int2', 'int4', 'int8', 'bool'])
const MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 300_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 3_600_000
const CLIENT_TIMEOUT_GRACE_MS = 5_000
const PROCESS_TIMEOUT_GRACE_MS = 10_000

function requireFrom(projectDir) {
  return createRequire(path.join(projectDir, 'package.json'))
}

async function importFrom(projectDir, name) {
  return import(pathToFileURL(requireFrom(projectDir).resolve(name)).href)
}

const FILE_KEY_NAMES = ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY', 'OM_SEARCH_TOKEN_INSTANCE_KEY', 'LOOKUP_HASH_PEPPER', 'FORMS_ENCRYPTION_MASTER_KEY']

function settingsFor(projectDir, envFiles, env) {
  const settings = {}
  for (const file of [...envFiles, path.join(projectDir, '.env')]) {
    let parsed
    try { parsed = parseEnv(fs.readFileSync(file, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw new Error(FAILURE); continue }
    for (const [key, value] of Object.entries(parsed)) {
      if (FILE_KEY_NAMES.includes(key) && !(value ?? '').trim() && (settings[key] ?? '').trim()) continue
      settings[key] = value
    }
  }
  const merged = { ...settings, ...env }
  for (const key of FILE_KEY_NAMES) {
    if (!(env[key] ?? '').trim() && (settings[key] ?? '').trim()) merged[key] = settings[key]
  }
  return merged
}

class EncryptionCompatibilityError extends Error {
  constructor(reason, message) {
    super(message ?? (Object.hasOwn(BUDGET_FAILURES, reason) ? BUDGET_FAILURES[reason] : FAILURE))
    this.name = 'EncryptionCompatibilityError'
    this.reason = reason
  }
}

export function resolvePreflightTimeoutMs(env) {
  const raw = (env.OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS ?? '').trim()
  if (!raw) return DEFAULT_TIMEOUT_MS
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
  if (!(value >= MIN_TIMEOUT_MS && value <= MAX_TIMEOUT_MS)) throw new EncryptionCompatibilityError('invalid-timeout')
  return value
}

export function resolveDatabaseSslConfig(env) {
  const databaseUrl = env.DATABASE_URL ?? ''
  const requireSsl = databaseUrl.includes('sslmode=require') || databaseUrl.includes('ssl=true') || env.DB_SSL === 'true'
  return requireSsl ? { rejectUnauthorized: env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' } : undefined
}

export async function assertEncryptionCompatible({ projectDir = process.cwd(), envFiles = [], env = process.env, runProbe = runIsolatedProbe } = {}) {
  try {
    const settings = settingsFor(projectDir, envFiles, env)
    resolvePreflightTimeoutMs(settings)
    const status = await runProbe(projectDir, settings)
    if (!['empty', 'plaintext-only', 'verified'].includes(status)) throw new EncryptionCompatibilityError(status)
    return { status, settings }
  } catch (error) {
    if (error instanceof EncryptionCompatibilityError) throw error
    throw new EncryptionCompatibilityError()
  }
}

function runIsolatedProbe(projectDir, settings) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--encryption-probe', projectDir], {
      cwd: projectDir,
      env: { ...settings, TENANT_DATA_ENCRYPTION_DEBUG: 'off', OM_LOG_DESTINATION: 'stderr', OM_LOG_LEVEL: 'error' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    let status
    let publishedKeyMessage
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, resolvePreflightTimeoutMs(settings) + PROCESS_TIMEOUT_GRACE_MS)
    child.on('message', message => {
      if (typeof message === 'string') status = message
      else if (typeof message?.publishedKeyMessage === 'string') publishedKeyMessage = message.publishedKeyMessage
    })
    child.once('error', () => { clearTimeout(timer); reject(new Error(FAILURE)) })
    child.once('exit', code => {
      clearTimeout(timer)
      if (timedOut) reject(new EncryptionCompatibilityError('timed-out'))
      else if (code === PUBLISHED_KEY_EXIT && publishedKeyMessage) reject(new EncryptionCompatibilityError('published-key', publishedKeyMessage))
      else if (code === 0 && status) resolve(status)
      else reject(new Error(FAILURE))
    })
  })
}

function quote(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`
}

function envelopePrefilter(columns, types) {
  if (!columns.every(column => SCALAR_TEXT_TYPES.has(types.get(column)) || SCALAR_NON_ENVELOPE_TYPES.has(types.get(column)))) return ''
  const textColumns = columns.filter(column => SCALAR_TEXT_TYPES.has(types.get(column)))
  if (!textColumns.length) return 'false'
  return textColumns.map(column => `pg_catalog.strpos(${quote(column)}::text, '${ENVELOPE_MARKER}') > 0`).join(' OR ')
}

function byteBuffer(value) {
  if (typeof value !== 'string' || !/^\\x(?:[0-9a-f]{2})+$/i.test(value)) throw new Error(FAILURE)
  return Buffer.from(value.slice(2), 'hex')
}

function toSnakeCaseField(field) {
  return String(field)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase()
}

export async function inspectEncryptionCompatibility({ client, kms, decrypt, resolveKeyId, loadForms, encryptionEnabled = true, searchEnabled = true, assertSearchTokenKeyConfigured, maxRows = MAX_ROWS, maxBytes = MAX_BYTES, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  let rowsRead = 0
  let bytesRead = 0
  let ciphertexts = 0
  let applicationRows = 0
  const scopes = new Set()
  const keys = new Map()
  const entityIdsByField = new Map()
  const allEntityIds = new Set()
  let forms
  const getForms = async () => forms ??= await loadForms()
  const candidateEntityIdsFor = (context) => {
    const candidates = []
    const seen = new Set()
    const push = (id) => {
      if (typeof id === 'string' && id && !seen.has(id)) {
        seen.add(id)
        candidates.push(id)
      }
    }
    if (context?.entityType) {
      push(context.entityType)
      if (
        context.entityType === 'customers:customer_person_profile'
        || context.entityType === 'customers:customer_company_profile'
      ) {
        push('customers:customer_entity')
      }
    }
    if (context?.tableName === 'onboarding_requests') {
      push('onboarding:onboarding_request')
    }
    for (const fieldName of context?.fieldNames ?? []) {
      const normalizedField = toSnakeCaseField(fieldName)
      const matched = entityIdsByField.get(normalizedField)
      if (matched) {
        for (const id of matched) push(id)
      }
    }
    for (const id of allEntityIds) push(id)
    return candidates
  }
  const decryptEnvelope = (value, keyId, deks, context) => {
    for (const dek of deks) {
      const plaintext = decrypt(value, dek.key)
      if (plaintext !== null) return plaintext
    }
    const fieldNames = context?.fieldNames?.length ? context.fieldNames : []
    if (!value.endsWith(':v2') || fieldNames.length === 0) return null
    const candidates = candidateEntityIdsFor(context)
    const recordIds = []
    const seenRecordIds = new Set()
    for (const candidateRecordId of context?.recordIds ?? []) {
      if (candidateRecordId != null && String(candidateRecordId).trim() !== '' && !seenRecordIds.has(String(candidateRecordId))) {
        seenRecordIds.add(String(candidateRecordId))
        recordIds.push(String(candidateRecordId))
      }
    }
    recordIds.push(null)
    for (const dek of deks) {
      for (const entityId of candidates) {
        for (const fieldName of fieldNames) {
          for (const recordId of recordIds) {
            const bound = decrypt(value, dek.key, {
              aad: {
                tenantId: keyId,
                entityId,
                field: fieldName,
                recordId,
              },
            })
            if (bound !== null) return bound
          }
        }
      }
    }
    return null
  }
  const inspectValue = async (value, keyId, depth = 0, context = null) => {
    if (depth > 32) throw new Error(FAILURE)
    if (typeof value === 'string') {
      if (ENVELOPE_CANDIDATE.test(value)) {
        if (!encryptionEnabled || !keyId) throw new Error(FAILURE)
        let deks = keys.get(keyId)
        if (!deks) {
          const found = typeof kms.getTenantReadDeks === 'function'
            ? await kms.getTenantReadDeks(keyId)
            : [await kms.getTenantDek(keyId)]
          deks = (found ?? []).filter(dek => dek?.key)
          if (!deks.length) throw new Error(FAILURE)
          keys.set(keyId, deks)
        }
        const plaintext = decryptEnvelope(value, keyId, deks, context)
        if (plaintext === null) throw new Error(FAILURE)
        ciphertexts += 1
        await inspectValue(plaintext, keyId, depth + 1, context)
      } else if (/^\s*[\[{]/.test(value)) {
        let parsed
        try { parsed = JSON.parse(value) } catch { return }
        await inspectValue(parsed, keyId, depth + 1, context)
      }
    } else if (Array.isArray(value)) {
      for (const item of value) await inspectValue(item, keyId, depth + 1, context)
    } else if (value && typeof value === 'object') {
      const nestedRecordIds = [...(context?.recordIds ?? [])]
      if (value.id != null && !nestedRecordIds.includes(value.id)) nestedRecordIds.unshift(value.id)
      if (value.entity_id != null && !nestedRecordIds.includes(value.entity_id)) nestedRecordIds.unshift(value.entity_id)
      const entityType = typeof value.entity_type === 'string' ? value.entity_type : context?.entityType ?? null
      for (const [entryKey, item] of Object.entries(value)) {
        const nextFieldNames = depth === 0
          ? [entryKey]
          : [entryKey, ...(context?.fieldNames ?? []).filter(name => name !== entryKey)]
        const nextContext = {
          tableName: context?.tableName ?? null,
          entityType,
          fieldNames: nextFieldNames,
          recordIds: nestedRecordIds,
        }
        await inspectValue(item, keyId, depth + 1, nextContext)
      }
    }
  }
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    await client.query(`SET LOCAL statement_timeout = '${timeoutMs}ms'`)
    await client.query('SET LOCAL row_security = off')
    const { rows: tables } = await client.query(`SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
      c.relrowsecurity AS rls, a.attname AS column, COALESCE(base.typname, t.typname) AS type,
      t.typnamespace = 'pg_catalog'::regnamespace AS builtin_type
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_type base ON base.oid = NULLIF(t.typbasetype, 0)
      WHERE c.relkind IN ('r', 'p', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
      ORDER BY n.nspname, c.relname, a.attnum`)
    const inventory = new Map()
    for (const column of tables) {
      if (column.rls || column.kind === 'f') throw new Error(FAILURE)
      const id = `${quote(column.schema)}.${quote(column.name)}`
      if (!inventory.has(id)) inventory.set(id, { ...column, binary: [], columns: [], types: new Map() })
      inventory.get(id).columns.push(column.column)
      if (column.builtin_type) inventory.get(id).types.set(column.column, column.type)
      if (['bytea', '_bytea'].includes(column.type)) inventory.get(id).binary.push(column.column)
    }
    for (const [table, metadata] of inventory) {
      if (metadata.name === 'encryption_maps' && metadata.columns.includes('entity_id')) {
        const fieldsSelect = metadata.columns.includes('fields_json') ? `, ${quote('fields_json')}` : ''
        const { rows: mapRows } = await client.query(`SELECT DISTINCT ${quote('entity_id')}${fieldsSelect} FROM ${table}`)
        for (const mapRow of mapRows) {
          const entityId = typeof mapRow?.entity_id === 'string' ? mapRow.entity_id : null
          if (!entityId) continue
          allEntityIds.add(entityId)
          const rawFields = typeof mapRow?.fields_json === 'string'
            ? (() => { try { return JSON.parse(mapRow.fields_json) } catch { return [] } })()
            : mapRow?.fields_json
          if (Array.isArray(rawFields)) {
            for (const entry of rawFields) {
              const fieldName = typeof entry?.field === 'string' ? entry.field : null
              if (!fieldName) continue
              const normalized = toSnakeCaseField(fieldName)
              if (!entityIdsByField.has(normalized)) entityIdsByField.set(normalized, new Set())
              entityIdsByField.get(normalized).add(entityId)
            }
          }
        }
      }
    }
    for (const [table, metadata] of inventory) {
      const presenceSql = metadata.name === 'search_token_backfill_state' && metadata.columns.includes('scope_key')
        ? `SELECT EXISTS(SELECT 1 FROM ${table} WHERE ${quote('scope_key')} <> '__migration__') AS populated`
        : `SELECT EXISTS(SELECT 1 FROM ${table}) AS populated`
      const { rows: presence } = await client.query(presenceSql)
      if (!presence[0]?.populated) continue
      if (!metadata.name.startsWith('mikro_orm_migrations')) applicationRows += 1
      if (SEARCH_TOKEN_TABLES.has(metadata.name)) continue
      if (metadata.columns.includes('tenant_id') && metadata.name !== 'onboarding_requests') {
        const scopesQuery = metadata.types.get('tenant_id') === 'uuid'
          ? `SELECT tenant_id::text AS scope FROM (SELECT DISTINCT tenant_id FROM ${table} WHERE tenant_id IS NOT NULL) AS distinct_scopes`
          : `SELECT DISTINCT tenant_id::text AS scope FROM ${table} WHERE tenant_id IS NOT NULL`
        const { rows: tenantScopes } = await client.query(scopesQuery)
        for (const { scope } of tenantScopes) scopes.add(scope)
      }
      if (metadata.name === 'onboarding_requests') scopes.add(resolveKeyId('onboarding:onboarding_request', 'system', null))
      const selectedColumns = metadata.columns.filter(column => !OPAQUE_BINARY_COLUMNS.has(`${metadata.name}.${column}`))
      const binaryColumns = metadata.binary.filter(column => selectedColumns.includes(column))
      const knownForms = metadata.name === 'forms_encryption_key' || metadata.name === 'forms_form_submission_revision' || metadata.name === 'forms_form_attachment'
      if (binaryColumns.length && !knownForms) {
        const { rows: binaryPresence } = await client.query(`SELECT EXISTS(SELECT 1 FROM ${table} WHERE ${binaryColumns.map(column => `${quote(column)} IS NOT NULL`).join(' OR ')}) AS populated`)
        if (binaryPresence[0]?.populated) throw new Error(FAILURE)
      }
      const prefilter = envelopePrefilter(selectedColumns, metadata.types)
      const projection = selectedColumns.length
        ? `SELECT ${selectedColumns.map(quote).join(', ')} FROM ${table}`
        : `SELECT NULL AS empty FROM ${table} WHERE false`
      const binaryPredicate = binaryColumns.map(column => `record->>'${column.replaceAll("'", "''")}' IS NOT NULL`).join(' OR ')
      const partition = metadata.name.startsWith('forms_') ? "record->>'organization_id', record->>'key_version', record->>'encryption_key_version'" : "record->>'tenant_id'"
      const envelopeMatch = `record::text ~ '${ENVELOPE_PATTERN}'`
      const candidatePredicate = prefilter ? `CASE WHEN possible_envelope THEN ${envelopeMatch} ELSE false END` : envelopeMatch
      await client.query(`DECLARE encryption_preflight NO SCROLL CURSOR FOR
        WITH projected AS (SELECT to_jsonb(source.*) AS record${prefilter ? `, ${prefilter} AS possible_envelope` : ''} FROM (${projection}) source),
        candidates AS (SELECT record, row_number() OVER (PARTITION BY ${partition} ORDER BY record->>'id') AS sample
          FROM projected WHERE ${candidatePredicate} ${binaryPredicate ? `OR ${binaryPredicate}` : ''})
        SELECT record FROM candidates WHERE sample <= ${SAMPLE_ROWS_PER_SCOPE}`)
      while (true) {
        const { rows } = await client.query('FETCH FORWARD 100 FROM encryption_preflight')
        if (rows.length === 0) break
        for (const { record } of rows) {
          rowsRead += 1
          bytesRead += Buffer.byteLength(JSON.stringify(record))
          if (rowsRead > maxRows || bytesRead > maxBytes) throw new EncryptionCompatibilityError('limit-exceeded')
          const keyId = metadata.name === 'onboarding_requests'
            ? resolveKeyId('onboarding:onboarding_request', 'system', record.tenant_id)
            : record.tenant_id
          if (keyId) scopes.add(keyId)
          for (const column of binaryColumns) {
            const value = record[column]
            if (value === null) continue
            const adapter = await getForms()
            if (metadata.name === 'forms_encryption_key' && column === 'wrapped_dek') {
              await adapter.unwrap(byteBuffer(value))
            } else if ((metadata.name === 'forms_form_submission_revision' && column === 'data')
              || (metadata.name === 'forms_form_attachment' && column === 'payload_inline')) {
              await adapter.decrypt(record.organization_id, byteBuffer(value))
            } else throw new Error(FAILURE)
            ciphertexts += 1
            delete record[column]
          }
          await inspectValue(record, keyId, 0, {
            tableName: metadata.name,
            entityType: typeof record.entity_type === 'string' ? record.entity_type : null,
            fieldNames: [],
            recordIds: [record.entity_id, record.id].filter(candidate => candidate != null),
          })
        }
      }
      await client.query('CLOSE encryption_preflight')
    }
    if (applicationRows && searchEnabled && typeof assertSearchTokenKeyConfigured === 'function') {
      assertSearchTokenKeyConfigured(kms)
    }
    if (applicationRows && encryptionEnabled) {
      for (const scope of scopes) {
        if (!keys.has(scope) && !await kms.getTenantDek(scope)) throw new Error(FAILURE)
      }
    }
    return ciphertexts ? 'verified' : applicationRows ? 'plaintext-only' : 'empty'
  } catch (error) {
    if (error?.code === '57014') throw new EncryptionCompatibilityError('timed-out')
    throw error
  } finally { await client.query('ROLLBACK') }
}

async function probe(projectDir) {
  const { assertEncryptionKeyPolicy } = await importFrom(projectDir, '@open-mercato/shared/lib/encryption/keyPolicy')
  assertEncryptionKeyPolicy()
  if (!process.env.DATABASE_URL?.trim()) throw new Error(FAILURE)
  const { Client } = createRequire(requireFrom(projectDir).resolve('@open-mercato/cli'))('pg')
  const timeoutMs = resolvePreflightTimeoutMs(process.env)
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: resolveDatabaseSslConfig(process.env), connectionTimeoutMillis: 5000, query_timeout: timeoutMs + CLIENT_TIMEOUT_GRACE_MS })
  client.on('error', () => {})
  let closeDriver
  try {
    if (process.env.OM_KMS_DRIVER !== undefined) {
      const { prepareKmsDriverFromAppRoot } = await importFrom(projectDir, '@open-mercato/shared/lib/bootstrap/dynamicLoader')
      const driver = await importFrom(projectDir, '@open-mercato/shared/lib/encryption/kms-driver')
      closeDriver = driver.closeKmsDriver
      await prepareKmsDriverFromAppRoot(projectDir)
    }
    try { await client.connect() }
    catch (error) { if (error.code === '3D000') return 'empty'; throw error }
    const { createKmsService } = await importFrom(projectDir, '@open-mercato/shared/lib/encryption/kms')
    const { decryptWithAesGcm } = await importFrom(projectDir, '@open-mercato/shared/lib/encryption/aes')
    const { resolveEncryptionKeyId } = await importFrom(projectDir, '@open-mercato/shared/lib/encryption/tenantDataEncryptionService')
    const { isTenantDataEncryptionEnabled } = await importFrom(projectDir, '@open-mercato/shared/lib/encryption/toggles')
    const { parseBooleanWithDefault } = await importFrom(projectDir, '@open-mercato/shared/lib/boolean')
    const { assertSearchTokenKeyConfigured } = await importFrom(projectDir, '@open-mercato/shared/lib/search/tokenKey')
    return await inspectEncryptionCompatibility({
      encryptionEnabled: isTenantDataEncryptionEnabled(),
      searchEnabled: parseBooleanWithDefault(process.env.OM_SEARCH_ENABLED, true),
      assertSearchTokenKeyConfigured,
      timeoutMs,
      client, kms: createKmsService(), decrypt: decryptWithAesGcm, resolveKeyId: resolveEncryptionKeyId,
      loadForms: async () => {
        const { resolveKmsAdapter, FormsEncryptionService } = await importFrom(projectDir, '@open-mercato/core/modules/forms/services/encryption-service')
        const adapter = resolveKmsAdapter(process.env)
        const service = new FormsEncryptionService({ kmsAdapter: adapter, emFactory: () => ({
          findOne: async (_entity, { organizationId, keyVersion }) => {
            const { rows } = await client.query('SELECT wrapped_dek FROM forms_encryption_key WHERE organization_id = $1 AND key_version = $2', [organizationId, keyVersion])
            return rows[0] ? { wrappedDek: rows[0].wrapped_dek } : null
          },
        }) })
        return { unwrap: value => adapter.unwrap(value), decrypt: (organizationId, value) => service.decrypt(organizationId, value) }
      },
    })
  } finally {
    try { await closeDriver?.() }
    finally { await client.end() }
  }
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch { return false }
}

if (isEntryPoint() && process.argv[2] === '--encryption-probe') {
  let status
  let exitCode = 0
  try {
    status = await probe(process.argv[3])
  } catch (error) {
    if (error?.[Symbol.for('@open-mercato/shared/encryption/PublishedEncryptionKeyError')] === true) {
      status = { publishedKeyMessage: error.message }
      exitCode = PUBLISHED_KEY_EXIT
    } else {
      if (!(error instanceof EncryptionCompatibilityError) || !Object.hasOwn(BUDGET_FAILURES, error.reason)) process.exit(1)
      status = error.reason
    }
  }
  try {
    await new Promise((resolve, reject) => process.send(status, error => error ? reject(error) : resolve()))
    process.exit(exitCode)
  }
  catch { process.exit(1) }
}


export async function runEncryptionGuardedSetupCommand(command, { projectDir = process.cwd(), verify = assertEncryptionCompatible, spawnCommand = spawn, loginShell = true } = {}) {
  const compatibility = await verify({ projectDir })
  const child = spawnCommand('sh', [loginShell ? '-lc' : '-c', command], { cwd: projectDir, env: compatibility.settings, stdio: 'inherit' })
  const interrupt = () => child.kill('SIGINT')
  const terminate = () => child.kill('SIGTERM')
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', terminate)
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', () => reject(new Error(FAILURE)))
      child.once('exit', code => resolve(code ?? 1))
    })
  } finally {
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', terminate)
  }
}

if (isEntryPoint() && process.argv[2] === '--run-setup-command') {
  try {
    const loginShell = process.argv[4] !== '--non-login-shell'
    process.exit(await runEncryptionGuardedSetupCommand(process.argv[3], { loginShell }))
  }
  catch (error) {
    console.error(error instanceof EncryptionCompatibilityError ? error.message : FAILURE)
    process.exit(78)
  }
}
