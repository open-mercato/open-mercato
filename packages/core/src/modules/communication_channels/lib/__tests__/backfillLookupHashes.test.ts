import type { EntityManager } from '@mikro-orm/postgresql'
import { Kysely, PostgresDialect, type PostgresPoolClient } from 'kysely'
import * as containerModule from '@open-mercato/shared/lib/di/container'
import {
  decryptWithAesGcm,
  encryptWithAesGcm,
  generateDek,
  hashForLookup,
} from '@open-mercato/shared/lib/encryption/aes'
import cliCommands, { FILL_LOOKUP_HASHES_USAGE, parseFillLookupHashesArgs } from '../../cli'
import * as backfillModule from '../backfillLookupHashes'
import {
  backfillCommunicationChannelsLookupHashes,
  type CommunicationChannelsLookupHashBackfillReport,
} from '../backfillLookupHashes'

const tenantId = '00000000-0000-4000-8000-000000000001'
const tenantWithoutOrgId = '00000000-0000-4000-8000-000000000009'
const organizationId = '00000000-0000-4000-8000-000000000002'
const otherOrganizationId = '00000000-0000-4000-8000-000000000003'
const entityId = 'communication_channels:external_message'
const defaultRule = [{ field: 'sender_identifier', hashField: 'sender_identifier_hash' }]

type StoredRow = {
  id: string
  tenantId?: string
  organizationId?: string | null
  source: string
  hash?: string | null
}

function fixture(
  records: StoredRow[] = [],
  options: {
    organizations?: Array<{ id: string; tenant_id: string }>
    raceId?: string
    failUpdate?: boolean
    filterTenantId?: string
    filterOrganizationId?: string
  } = {},
) {
  const dek = generateDek()
  const organizations = options.organizations ?? [{ id: organizationId, tenant_id: tenantId }]
  const execute = jest.fn(async (statement: string, params: readonly unknown[]) => {
    const sql = statement.trim()
    if (sql.includes('from "organizations"')) {
      const selected = organizations.filter((org) => {
        if (options.filterTenantId && org.tenant_id !== options.filterTenantId) return false
        if (options.filterOrganizationId && org.id !== options.filterOrganizationId) return false
        return true
      })
      return { command: 'SELECT', rowCount: selected.length, rows: selected }
    }
    if (sql.includes('select distinct tenant_id from "external_messages"')) {
      const tenants = Array.from(
        new Set(
          records
            .filter((row) => (row.organizationId === null) && !row.hash)
            .map((row) => row.tenantId ?? tenantId)
            .filter((tenant) => !options.filterTenantId || tenant === options.filterTenantId),
        ),
      )
        .sort()
        .map((tenant) => ({ tenant_id: tenant }))
      return { command: 'SELECT', rowCount: tenants.length, rows: tenants }
    }
    if (sql.startsWith('select')) {
      const isNullOrg = sql.includes('organization_id is null')
      const reqTenant = String(params[0])
      const reqOrg = isNullOrg ? null : String(params[1])
      const cursor = isNullOrg
        ? (params.length > 2 ? String(params[1]) : '')
        : (params.length > 3 ? String(params[2]) : '')
      const limit = Number(params.at(-1))
      const selected = records
        .filter((row) => {
          const rowTenant = row.tenantId ?? tenantId
          const rowOrg = row.organizationId === undefined ? organizationId : row.organizationId
          return rowTenant === reqTenant && rowOrg === reqOrg && !row.hash && row.id > cursor
        })
        .sort((left, right) => left.id.localeCompare(right.id))
        .slice(0, limit)
      return { command: 'SELECT', rowCount: selected.length, rows: selected }
    }

    const isNullOrg = sql.includes('organization_id is null')
    const hash = String(params[0])
    const id = String(params[1])
    const reqTenant = String(params[2])
    const reqOrg = isNullOrg ? null : String(params[3])
    const source = isNullOrg ? String(params[3]) : String(params[4])
    const row = records.find((candidate) => {
      const rowTenant = candidate.tenantId ?? tenantId
      const rowOrg = candidate.organizationId === undefined ? organizationId : candidate.organizationId
      return candidate.id === id && rowTenant === reqTenant && rowOrg === reqOrg && candidate.source === source && !candidate.hash
    })
    if (!row || id === options.raceId) return { command: 'UPDATE', rowCount: 0, rows: [] }
    if (options.failUpdate) throw new Error(`Database rejected sensitive value: ${source}`)
    row.hash = hash
    return { command: 'UPDATE', rowCount: 1, rows: [{ id }] }
  })

  const db = new Kysely({
    dialect: new PostgresDialect({
      pool: {
        options: {},
        end: async () => {},
        connect: async () => ({
          query: execute as unknown as PostgresPoolClient['query'],
          release: () => {},
        }),
      },
    }),
  })
  const em = { getKysely: () => db } as unknown as EntityManager
  const encryption = {
    getEncryptedFieldNames: jest.fn(async () => ['sender_identifier']),
    getLookupHashRules: jest.fn(async () => defaultRule),
    decryptEntityPayload: jest.fn(async (_entityId, payload: Record<string, unknown>) => {
      const [[field, value]] = Object.entries(payload)
      return { [field]: decryptWithAesGcm(String(value), dek) ?? value }
    }),
  }
  const reports: CommunicationChannelsLookupHashBackfillReport[] = []
  const run = (dryRun = false, runOpts?: { tenantId?: string; organizationId?: string }) =>
    backfillCommunicationChannelsLookupHashes(
      em,
      encryption,
      {
        tenantId: runOpts?.tenantId ?? options.filterTenantId,
        organizationId: runOpts?.organizationId ?? options.filterOrganizationId,
        dryRun,
      },
      (report) => reports.push(report),
    )

  return { dek, encryption, execute, reports, run }
}

function clearLookupSecrets() {
  delete process.env.LOOKUP_HASH_PEPPER
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env })
  clearLookupSecrets()
  process.env.LOOKUP_HASH_PEPPER = 'comm-channels-backfill-test-pepper'
})

afterEach(() => jest.restoreAllMocks())

describe('backfillCommunicationChannelsLookupHashes', () => {
  it('backfills org-scoped plaintext and ciphertext rows, preserves existing hashes, and is idempotent', async () => {
    const rows: StoredRow[] = [
      { id: '001-existing', source: 'existing@example.test', hash: 'v2:keep' },
      { id: '002-foreign', source: 'foreign@example.test', organizationId: otherOrganizationId },
      { id: '003-plaintext', source: ' Plaintext@Example.test ' },
    ]
    const { dek, encryption, execute, reports, run } = fixture(rows, {
      filterTenantId: tenantId,
      filterOrganizationId: organizationId,
    })
    encryption.getLookupHashRules.mockResolvedValue([
      { field: 'senderIdentifier', hashField: 'senderIdentifierHash' },
    ])
    const sealed = encryptWithAesGcm(' Sealed@Example.test ', dek).raw
    rows.push({ id: '004-sealed', source: sealed })

    await expect(run()).resolves.toBe(true)

    expect(rows.map((row) => row.hash)).toEqual([
      'v2:keep',
      undefined,
      hashForLookup('plaintext@example.test'),
      hashForLookup('sealed@example.test'),
    ])
    expect(encryption.decryptEntityPayload).toHaveBeenCalledTimes(1)
    expect(encryption.decryptEntityPayload).toHaveBeenCalledWith(
      entityId,
      { sender_identifier: sealed },
      tenantId,
      organizationId,
      expect.objectContaining({ em: expect.anything() }),
    )
    const writes = execute.mock.calls.filter(([sql]) => sql.trimStart().startsWith('update'))
    expect(writes).toHaveLength(2)
    expect(writes[0][0]).toContain('where id = $2 and tenant_id = $3 and organization_id = $4')
    expect(writes[0][0]).toContain('and "sender_identifier" = $5 and "sender_identifier_hash" is null')
    expect(writes[0][0]).not.toContain('updated_at')
    expect(reports).toEqual([
      {
        tenantId,
        organizationId,
        field: 'sender_identifier',
        status: 'processed',
        changed: 2,
        undecryptable: 0,
        concurrentChanges: 0,
      },
    ])

    // Second run is idempotent with zero updates
    await expect(run()).resolves.toBe(true)
    expect(reports[1]).toMatchObject({ status: 'processed', changed: 0 })
    expect(execute.mock.calls.filter(([sql]) => sql.trimStart().startsWith('update'))).toHaveLength(2)
  })

  it('backfills tenant-wide rows with organization_id IS NULL when organizationId is omitted', async () => {
    const rows: StoredRow[] = [
      { id: '001-org-row', tenantId, organizationId, source: 'org@example.test' },
      { id: '002-null-org', tenantId, organizationId: null, source: 'tenantwide@example.test' },
      { id: '003-no-orgs-tenant', tenantId: tenantWithoutOrgId, organizationId: null, source: 'solo@example.test' },
    ]
    const { execute, reports, run } = fixture(rows)

    await expect(run()).resolves.toBe(true)
    expect(rows.map((row) => row.hash)).toEqual([
      hashForLookup('org@example.test'),
      hashForLookup('tenantwide@example.test'),
      hashForLookup('solo@example.test'),
    ])
    expect(reports).toEqual([
      { tenantId, organizationId, field: 'sender_identifier', status: 'processed', changed: 1, undecryptable: 0, concurrentChanges: 0 },
      { tenantId, organizationId: null, field: 'sender_identifier', status: 'processed', changed: 1, undecryptable: 0, concurrentChanges: 0 },
      { tenantId: tenantWithoutOrgId, organizationId: null, field: 'sender_identifier', status: 'processed', changed: 1, undecryptable: 0, concurrentChanges: 0 },
    ])
    const nullOrgWrites = execute.mock.calls.filter(
      ([sql]) => sql.trimStart().startsWith('update') && sql.includes('organization_id is null'),
    )
    expect(nullOrgWrites).toHaveLength(2)
  })

  it('skips organization_id IS NULL scan when an explicit organizationId filter is passed', async () => {
    const rows: StoredRow[] = [
      { id: '001-org-row', tenantId, organizationId, source: 'org@example.test' },
      { id: '002-null-org', tenantId, organizationId: null, source: 'tenantwide@example.test' },
    ]
    const { reports, run } = fixture(rows, { filterTenantId: tenantId, filterOrganizationId: organizationId })

    await expect(run()).resolves.toBe(true)
    expect(rows[0].hash).toBe(hashForLookup('org@example.test'))
    expect(rows[1].hash).toBeUndefined()
    expect(reports).toHaveLength(1)
  })

  it('reports undecryptable ciphertext and concurrent changes as incomplete', async () => {
    const wrongDek = generateDek()
    const rows: StoredRow[] = [
      { id: '001-sealed', source: encryptWithAesGcm('alice@example.test', wrongDek).raw },
      { id: '002-race', source: 'race@example.test' },
    ]
    const { reports, run } = fixture(rows, {
      filterTenantId: tenantId,
      filterOrganizationId: organizationId,
      raceId: '002-race',
    })

    await expect(run()).resolves.toBe(false)
    expect(rows.every((row) => !row.hash)).toBe(true)
    expect(reports[0]).toMatchObject({
      status: 'processed',
      changed: 0,
      undecryptable: 1,
      concurrentChanges: 1,
    })
  })

  it('previews all pages under dry-run without writing updates', async () => {
    const rows: StoredRow[] = Array.from({ length: 501 }, (_, idx) => ({
      id: String(idx).padStart(4, '0'),
      source: 'sender@example.test',
    }))
    const { execute, reports, run } = fixture(rows, {
      filterTenantId: tenantId,
      filterOrganizationId: organizationId,
    })

    await expect(run(true)).resolves.toBe(true)
    expect(execute.mock.calls.some(([sql]) => sql.trimStart().startsWith('update'))).toBe(false)
    expect(reports[0]).toMatchObject({ status: 'processed', changed: 501 })
  })

  it.each([
    { encryptedFields: [], expected: 'unprotected-field', complete: true },
    { encryptedFields: ['sender_display_name'], expected: 'unprotected-field', complete: true },
    { encryptedFields: ['sender_identifier'], expected: 'unreconciled-map', complete: false },
  ])('handles missing lookup hash rule for encrypted fields $encryptedFields', async ({ encryptedFields, expected, complete }) => {
    const { encryption, reports, run } = fixture([], {
      filterTenantId: tenantId,
      filterOrganizationId: organizationId,
    })
    encryption.getEncryptedFieldNames.mockResolvedValue(encryptedFields)
    encryption.getLookupHashRules.mockResolvedValue([])

    await expect(run()).resolves.toBe(complete)
    expect(reports.map((report) => report.status)).toEqual([expected])
  })

  it('fails closed with no-pepper before reading rows when lookup pepper is unavailable', async () => {
    clearLookupSecrets()
    const { encryption, reports, run } = fixture([], {
      filterTenantId: tenantId,
      filterOrganizationId: organizationId,
    })

    await expect(run()).resolves.toBe(false)
    expect(reports.map((report) => report.status)).toEqual(['no-pepper'])
    expect(encryption.decryptEntityPayload).not.toHaveBeenCalled()
  })

  it('sanitizes database write errors so sender identifiers never leak', async () => {
    const { run } = fixture(
      [{ id: '001-row', source: 'secret-sender@example.test' }],
      { filterTenantId: tenantId, filterOrganizationId: organizationId, failUpdate: true },
    )

    await expect(run()).rejects.toThrow(
      '[internal] Communication channels lookup hash update failed. Check the database connection and permissions before retrying.',
    )
  })
})

describe('communication_channels fill-lookup-hashes CLI', () => {
  it('registers fill-lookup-hashes with tenant-or-maintenance databaseAccess', () => {
    const cmd = cliCommands.find((entry) => entry.command === 'fill-lookup-hashes')
    expect(cmd).toBeDefined()
    expect(cmd?.databaseAccess).toBe('tenant-or-maintenance')
    expect(cmd?.help).toBe(FILL_LOOKUP_HASHES_USAGE)
  })

  it('parses canonical flags, aliases recognized by runDatabaseCliCommand, case-insensitive duplicates, and dry-run variants', () => {
    expect(parseFillLookupHashesArgs([])).toEqual({ tenantId: undefined, organizationId: undefined, dryRun: false })
    expect(
      parseFillLookupHashesArgs(['--tenant', tenantId, '--org', organizationId, '--dry-run']),
    ).toEqual({ tenantId, organizationId, dryRun: true })
    expect(
      parseFillLookupHashesArgs(['--tenantId', tenantId.toUpperCase(), '--tenant', tenantId, '--organization', organizationId, '--dry-run=false']),
    ).toEqual({ tenantId, organizationId, dryRun: false })
    expect(
      parseFillLookupHashesArgs([`--tenant_id=${tenantId}`, `--organization_id=${organizationId}`, '--dry-run', 'true']),
    ).toEqual({ tenantId, organizationId, dryRun: true })
  })

  it('rejects unknown flags, unsupported --tenant-id/--organization-id flags, positional args, empty dry-run, invalid UUIDs, and conflicting duplicates', () => {
    expect(() => parseFillLookupHashesArgs(['unexpected-positional'])).toThrow(/Usage:/)
    expect(() => parseFillLookupHashesArgs(['--dry-run', 'true', 'stray'])).toThrow(/Usage:/)
    expect(() => parseFillLookupHashesArgs(['--dry-run', ''])).toThrow(/Invalid value for --dry-run/)
    expect(() => parseFillLookupHashesArgs(['--dry-run='])).toThrow(/Invalid value for --dry-run/)
    expect(() => parseFillLookupHashesArgs(['--dry-run=maybe'])).toThrow(/Invalid value for --dry-run/)
    expect(() => parseFillLookupHashesArgs(['--dry-run', '--dry-run=false'])).toThrow(/Conflicting values/)
    expect(() => parseFillLookupHashesArgs(['--unknown', '1'])).toThrow(/Usage:/)
    expect(() => parseFillLookupHashesArgs(['--tenant-id', tenantId])).toThrow(/Usage:/)
    expect(() => parseFillLookupHashesArgs(['--organization-id', organizationId])).toThrow(/Usage:/)
    expect(() => parseFillLookupHashesArgs(['--tenant', 'not-a-uuid'])).toThrow(/Usage:/)
    expect(() => parseFillLookupHashesArgs(['--tenant'])).toThrow(/Usage:/)
    expect(() => parseFillLookupHashesArgs(['--tenant', tenantId, '--tenant', tenantWithoutOrgId])).toThrow(
      /Conflicting values/,
    )
    expect(() => parseFillLookupHashesArgs(['--tenant', tenantId, '--tenantId', tenantWithoutOrgId])).toThrow(
      /Conflicting values/,
    )
    expect(() => parseFillLookupHashesArgs(['--org', organizationId, '--org', otherOrganizationId])).toThrow(
      /Conflicting values/,
    )
    expect(() => parseFillLookupHashesArgs(['--org', organizationId, '--organizationId', otherOrganizationId])).toThrow(
      /Conflicting values/,
    )
  })

  it('disposes the request container on success, incomplete backfill, and thrown errors', async () => {
    const cmd = cliCommands.find((entry) => entry.command === 'fill-lookup-hashes')!
    const fakeEm = {} as EntityManager
    const fakeEncryption = {}
    const dispose = jest.fn(async () => undefined)
    const resolve = jest.fn((token: string) => {
      if (token === 'em') return fakeEm
      if (token === 'tenantEncryptionService') return fakeEncryption
      throw new Error(`Unexpected token: ${token}`)
    })
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve,
      dispose,
    } as never)
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const backfillSpy = jest.spyOn(backfillModule, 'backfillCommunicationChannelsLookupHashes')

    backfillSpy.mockImplementationOnce(async (_em, _encryption, _opts, onReport) => {
      onReport({
        tenantId,
        organizationId,
        field: 'sender_identifier',
        status: 'processed',
        changed: 2,
        undecryptable: 0,
        concurrentChanges: 0,
      })
      return true
    })
    await expect(cmd.run(['--tenant', tenantId, '--org', organizationId, '--dry-run'])).resolves.toBeUndefined()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('2 to update'))

    backfillSpy.mockImplementationOnce(async (_em, _encryption, _opts, onReport) => {
      onReport({
        tenantId,
        organizationId: null,
        field: 'sender_identifier',
        status: 'no-pepper',
      })
      return false
    })
    await expect(cmd.run(['--tenant', tenantId])).rejects.toThrow(/incomplete/i)
    expect(dispose).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('LOOKUP_HASH_PEPPER'))

    backfillSpy.mockRejectedValueOnce(new Error('boom'))
    await expect(cmd.run([])).rejects.toThrow('boom')
    expect(dispose).toHaveBeenCalledTimes(3)
  })
})
