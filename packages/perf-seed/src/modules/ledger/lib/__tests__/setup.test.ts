/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import {
  parseAnchorDate,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { ledgerNamespace } from '../generator'
import { LEDGER_PERF_PROFILES } from '../profile'
import { ensureLedgerPerfSetup } from '../setup'
import { ALL_LEDGER_SEED_TABLES, type LedgerLinkedRefs } from '../types'

const SYNTHETIC_LINKED: LedgerLinkedRefs = {
  mode: 'synthetic',
  invoices: [],
  orders: [],
  pools: [],
}

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

function makeSchema(): TableSchemaInfo {
  const columns = new Map<string, Set<string>>()
  for (const table of ALL_LEDGER_SEED_TABLES) {
    columns.set(table, new Set(['id', 'tenant_id', 'organization_id']))
  }
  return {
    columns,
    jsonbColumns: new Map(),
    softDeleteTables: new Set(['fiscal_periods', 'ledger_account_types', 'ledger_accounts']),
  }
}

function createFakeSetupDb(handlers: {
  currencies: Array<Record<string, unknown>>
  accounts?: Array<Record<string, unknown>>
}): { db: PerfSeedDb; queries: Array<{ sql: string; parameters: readonly unknown[] }> } {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = []
  const connection: DatabaseConnection = {
    executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
      const normalized = compiledQuery.sql.replace(/\s+/g, ' ').trim().toLowerCase()
      queries.push({ sql: normalized, parameters: compiledQuery.parameters })
      if (normalized.startsWith('select') && normalized.includes('from currencies')) {
        return { rows: handlers.currencies as R[] }
      }
      if (normalized.startsWith('select') && normalized.includes('from ledger_account_groups')) {
        return {
          rows: [
            { id: '00000000-0000-4000-8000-000000000001', jurisdiction: 'PL', code: '1', name: 'Group 1' },
          ] as R[],
        }
      }
      if (normalized.startsWith('select') && normalized.includes('from ledger_account_types')) {
        return {
          rows: [
            {
              id: '00000000-0000-4000-8000-000000000130',
              number: '130',
              name: 'Bank accounts',
              normal_balance: 'debit',
              account_group_id: '00000000-0000-4000-8000-000000000001',
            },
          ] as R[],
        }
      }
      if (normalized.startsWith('select') && normalized.includes('from ledger_accounts')) {
        return { rows: (handlers.accounts ?? []) as R[] }
      }
      return { rows: [] as R[] }
    },
    streamQuery: async function* () {
      return
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const db = new Kysely<PerfSeedDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('ledger perfSeed setup invariants', () => {
  it('reactivates an existing inactive non-deleted base currency instead of creating a second base currency', async () => {
    const usdId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    const eurId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
    const { db, queries } = createFakeSetupDb({
      currencies: [
        {
          id: usdId,
          code: 'USD',
          name: 'US Dollar',
          decimal_places: 2,
          is_base: true,
          is_active: false,
          deleted_at: null,
        },
        {
          id: eurId,
          code: 'EUR',
          name: 'Euro',
          decimal_places: 2,
          is_base: true,
          is_active: false,
          deleted_at: new Date('2026-01-01T00:00:00.000Z'),
        },
      ],
    })

    const profile = LEDGER_PERF_PROFILES['perf-v1']
    const namespace = ledgerNamespace({ profile, seed: 42, scope: SCOPE })
    const anchor = parseAnchorDate('2026-11-26')
    const result = await ensureLedgerPerfSetup({
      em: {} as EntityManager,
      db,
      scope: SCOPE,
      namespace,
      profile,
      anchor,
      owners: [],
      extraAccountCount: 0,
      costCenterCount: 2,
      journalEntryCount: 10,
      startingSequenceNumber: 1,
      linked: SYNTHETIC_LINKED,
      schema: makeSchema(),
      now: anchor,
    })

    expect(result.refs.baseCurrency.id).toBe(usdId)
    expect(result.refs.baseCurrency.code).toBe('USD')
    expect(result.refs.foreignCurrency.id).toBe(eurId)
    expect(result.refs.foreignCurrency.code).toBe('EUR')

    // Reactivated existing USD base currency, did NOT insert a second PLN base currency
    expect(queries.some((q) => q.sql.includes('update currencies set is_active = true') && q.parameters.includes(usdId))).toBe(true)
    expect(queries.some((q) => q.sql.includes('insert into "currencies"'))).toBe(false)
    // Revived soft-deleted EUR as foreign with is_base = false
    expect(queries.some((q) => q.sql.includes('set is_base = false, is_active = true, deleted_at = null') && q.parameters.includes(eurId))).toBe(true)
  })

  it('rejects an existing 130-2 account pinned to the base currency instead of foreignCurrency', async () => {
    const plnId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
    const eurId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
    const { db } = createFakeSetupDb({
      currencies: [
        {
          id: plnId,
          code: 'PLN',
          name: 'Polish Zloty',
          decimal_places: 2,
          is_base: true,
          is_active: true,
          deleted_at: null,
        },
        {
          id: eurId,
          code: 'EUR',
          name: 'Euro',
          decimal_places: 2,
          is_base: false,
          is_active: true,
          deleted_at: null,
        },
      ],
      accounts: [
        {
          id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
          number: '130-2',
          account_type_id: '00000000-0000-4000-8000-000000000130',
          currency_id: plnId,
          description: 'Conflicting PLN 130-2',
        },
      ],
    })

    const profile = LEDGER_PERF_PROFILES['perf-v1']
    const namespace = ledgerNamespace({ profile, seed: 42, scope: SCOPE })
    const anchor = parseAnchorDate('2026-11-26')

    await expect(
      ensureLedgerPerfSetup({
        em: {} as EntityManager,
        db,
        scope: SCOPE,
        namespace,
        profile,
        anchor,
        owners: [],
        extraAccountCount: 0,
        costCenterCount: 2,
        journalEntryCount: 10,
        startingSequenceNumber: 1,
        linked: SYNTHETIC_LINKED,
        schema: makeSchema(),
        now: anchor,
      }),
    ).rejects.toThrow(/Existing ledger account 130-2 is pinned to currency/i)
  })
})
