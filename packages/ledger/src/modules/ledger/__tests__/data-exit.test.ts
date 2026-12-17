import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import {
  parseDecryptedFieldValue,
  TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import ledgerDataExit from '../data-exit'
import ledgerEncryptionMaps from '../encryption'
import ledgerPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const GROUP_ID = '33333333-3333-4333-8333-333333333333'
const TYPE_ID = '44444444-4444-4444-8444-444444444444'
const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'
const CURRENCY_ID = '66666666-6666-4666-8666-666666666666'
const ENTRY_ID = '77777777-7777-4777-8777-777777777777'
const LINE_ID = '88888888-8888-4888-8888-888888888888'
const CONTRACTOR_ID = '99999999-9999-4999-8999-999999999999'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_ENTITIES = [
  'ledger:fiscal_period',
  'ledger:journal_entry',
  'ledger:journal_entry_line',
  'ledger:journal_entry_sequence',
  'ledger:ledger_account',
  'ledger:ledger_account_group',
  'ledger:ledger_account_type',
  'ledger:ledger_idempotency_receipt',
  'ledger:ledger_scope_state',
]

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string; nullable?: boolean }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadLedgerOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `ledger:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('ledger data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard export and privacy registration', () => {
    const validated = validateDataExitDeclaration('ledger', ledgerDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'ledger', declaration: ledgerDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('ledger')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy registration unchanged.
    expect(ledgerPrivacy.dataClasses).toEqual([])
    expect(Object.keys(ledgerPrivacy.exemptTables ?? {}).sort()).toEqual([
      'fiscal_periods',
      'journal_entries',
      'journal_entry_lines',
      'journal_entry_sequences',
      'ledger_account_groups',
      'ledger_account_types',
      'ledger_accounts',
      'ledger_idempotency_receipts',
      'ledger_scope_states',
    ])
  })

  it('covers 100% of ledger ORM entities and migration snapshot tables with strict scoping, safe allowlists, and encryption parity', () => {
    const { entities, snapshotTables } = loadLedgerOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(9)

    const declaredEntities = ledgerDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every ledger table carries non-null tenant_id and non-null organization_id.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('contractor_snapshot')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }

      for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(column)).toBe(true)
        expect(entry.table.columns[column].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          for (const segment of leafPath.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }
    }

    // Encrypted columns in ledger/encryption.ts are explicitly covered by allowFields or allowNestedPaths.
    for (const map of ledgerEncryptionMaps) {
      const policy = declaredEntities[map.entityId]
      expect(policy).toBeDefined()
      for (const encryptedField of map.fields) {
        const covered =
          policy.allowFields.includes(encryptedField.field) ||
          Boolean(policy.allowNestedPaths?.[encryptedField.field]?.length)
        expect(covered).toBe(true)
      }
    }
  })

  it('projects chart-of-accounts, fiscal period, journal entry, and sequence rows while omitting tenant_id', () => {
    const period = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        start_date: '2026-01-01',
        end_date: '2026-12-31',
        is_locked: true,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        deleted_at: null,
      },
      ledgerDataExit.gdprReturn!.entities!['ledger:fiscal_period'],
    )
    expect(period.projected.is_locked).toBe(true)
    expect(period.omittedFields).toEqual(['tenant_id'])

    const group = projectGdprReturnRecord(
      {
        id: GROUP_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        jurisdiction: 'PL',
        code: '4',
        name: 'Koszty według rodzajów',
        created_at: '2026-01-01T00:00:00.000Z',
      },
      ledgerDataExit.gdprReturn!.entities!['ledger:ledger_account_group'],
    )
    expect(group.projected.jurisdiction).toBe('PL')
    expect(group.omittedFields).toEqual(['tenant_id'])

    const accountType = projectGdprReturnRecord(
      {
        id: TYPE_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        number: '400',
        name: 'Operating Expense',
        normal_balance: 'DEBIT',
        account_group_id: GROUP_ID,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        deleted_at: null,
      },
      ledgerDataExit.gdprReturn!.entities!['ledger:ledger_account_type'],
    )
    expect(accountType.projected.normal_balance).toBe('DEBIT')
    expect(accountType.omittedFields).toEqual(['tenant_id'])

    const account = projectGdprReturnRecord(
      {
        id: ACCOUNT_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        number: '401-01',
        account_type_id: TYPE_ID,
        currency_id: CURRENCY_ID,
        description: 'Materials and Energy',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        deleted_at: null,
      },
      ledgerDataExit.gdprReturn!.entities!['ledger:ledger_account'],
    )
    expect(account.projected.number).toBe('401-01')
    expect(account.omittedFields).toEqual(['tenant_id'])

    const entry = projectGdprReturnRecord(
      {
        id: ENTRY_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        sequence_number: 1001,
        posted_at: '2026-12-10T10:00:00.000Z',
        operation_date: '2026-12-09',
        document_type: 'INVOICE',
        document_number: 'FV/2026/12/001',
        document_date: '2026-12-09',
        posted_by: 'user-123',
        description: 'Sales invoice posting',
        type: 'NORMAL',
        currency_id: CURRENCY_ID,
        exchange_rate: '1.00000000',
        reference_type: 'sales_invoice',
        reference_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      },
      ledgerDataExit.gdprReturn!.entities!['ledger:journal_entry'],
    )
    expect(entry.projected.sequence_number).toBe(1001)
    expect(entry.projected.posted_by).toBe('user-123')
    expect(entry.omittedFields).toEqual(['tenant_id'])

    const sequence = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        next_value: 1002,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      ledgerDataExit.gdprReturn!.entities!['ledger:journal_entry_sequence'],
    )
    expect(sequence.projected.next_value).toBe(1002)
    expect(sequence.omittedFields).toEqual(['tenant_id'])
  })

  it('encrypts, decrypts, parses, and projects journal_entry_line contractor_snapshot leaf paths while omitting unreviewed keys and tenant_id', async () => {
    const previousEnabled = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      const key = crypto.randomBytes(32).toString('base64')
      const em = {
        execute: jest.fn(async (sql: string, params: unknown[] = []) => {
          const entityId = /entity_id = \?/.test(sql) ? params[0] : null
          return ledgerEncryptionMaps
            .filter((entry) => entityId === null || entry.entityId === entityId)
            .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
        }),
      }
      const kms: KmsService = {
        isHealthy: () => true,
        getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
        createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
      }
      const encryption = new TenantDataEncryptionService(em as never, { kms })
      const encrypted = await encryption.encryptEntityPayload(
        'ledger:journal_entry_line',
        {
          id: LINE_ID,
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
          journal_entry_id: ENTRY_ID,
          account_id: ACCOUNT_ID,
          debit: '1230.0000',
          credit: '0.0000',
          currency_id: CURRENCY_ID,
          exchange_rate: '1.00000000',
          amount_currency: '1230.0000',
          contractor_snapshot: {
            source: 'payment',
            contractorId: CONTRACTOR_ID,
            name: 'Acme Sp. z o.o.',
            taxId: 'PL5261040828',
            bankAccountMasked: '****1234',
            rawIban: 'OMIT_RAW_FULL_IBAN',
            whitelistCheck: {
              status: 'WHITELISTED',
              checkedAt: '2026-12-10T09:00:00.000Z',
              requestId: 'req-mf-2026-01',
              rawMinistryPayload: 'OMIT_RAW_MINISTRY_PAYLOAD',
            },
          },
        },
        TENANT_ID,
        ORG_ID,
      )
      expect(isEncryptedPayloadShape(encrypted.contractor_snapshot)).toBe(true)

      const decrypted = await encryption.decryptEntityPayload(
        'ledger:journal_entry_line',
        encrypted,
        TENANT_ID,
        ORG_ID,
      )
      const parsedSnapshot =
        typeof decrypted.contractor_snapshot === 'string'
          ? parseDecryptedFieldValue(decrypted.contractor_snapshot)
          : decrypted.contractor_snapshot

      const result = projectGdprReturnRecord(
        { ...decrypted, contractor_snapshot: parsedSnapshot },
        ledgerDataExit.gdprReturn!.entities!['ledger:journal_entry_line'],
      )

      expect(result.projected).toEqual({
        id: LINE_ID,
        organization_id: ORG_ID,
        journal_entry_id: ENTRY_ID,
        account_id: ACCOUNT_ID,
        debit: '1230.0000',
        credit: '0.0000',
        currency_id: CURRENCY_ID,
        exchange_rate: '1.00000000',
        amount_currency: '1230.0000',
        contractor_snapshot: {
          source: 'payment',
          contractorId: CONTRACTOR_ID,
          name: 'Acme Sp. z o.o.',
          taxId: 'PL5261040828',
          bankAccountMasked: '****1234',
          whitelistCheck: {
            status: 'WHITELISTED',
            checkedAt: '2026-12-10T09:00:00.000Z',
            requestId: 'req-mf-2026-01',
          },
        },
      })
      expect(result.omittedFields).toEqual(['tenant_id'])
      expect(result.omittedNestedPaths).toEqual([
        'contractor_snapshot.rawIban',
        'contractor_snapshot.whitelistCheck.rawMinistryPayload',
      ])
      expect(isEncryptedPayloadShape(result.projected.contractor_snapshot)).toBe(false)
      expect(JSON.stringify(result.projected)).not.toContain('OMIT_')
      expect(JSON.stringify(result.projected)).not.toContain(TENANT_ID)
    } finally {
      if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
    }
  })
})
