/** @jest-environment node */
import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import { normalizeFilters } from '@open-mercato/shared/lib/query/join-utils'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import {
  clearSearchFieldPolicyCache,
  isPlaintextBypassField,
  resolveEntitySearchFieldPolicy,
} from '@open-mercato/shared/lib/search/fieldPolicy'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { HybridQueryEngine, clearBaseColumnsCache, clearBaseTableExistsCache } from '@open-mercato/core/modules/query_index/lib/engine'
import { collectNormalizedSearchTokens } from '@open-mercato/core/modules/query_index/lib/search-tokens'
import { buildExecutionSearchBranches } from '../lib/processes/executionSearch'
import { uuidPrefixRange } from '../data/validators'
import { mapProcessListRow, mapProcessProjection } from '../components/processTypes'
import agentOrchestratorSearchConfig, { config as agentOrchestratorSearchConfigAlias } from '../search'

/**
 * Issues #5989 & #12599 — the Processes list search matches all plaintext
 * reference columns (`subject_label`, `idempotency_key`, `subject_id`) plus a
 * prefix range on `workflow_instance_id`, and a blank or whitespace-only
 * `subject_label` degrades to the short workflow instance id instead of
 * rendering an empty Subject cell.
 */
describe('Processes list search (#5989, #12599)', () => {
  const moduleRoot = path.resolve(__dirname, '..')
  const read = (rel: string) => fs.readFileSync(path.join(moduleRoot, rel), 'utf8')
  const locales = ['en', 'pl', 'de', 'es', 'ko'] as const

  describe('buildExecutionSearchBranches', () => {
    it('matches plaintext references and the SHORT id the list shows, case-insensitively', () => {
      const branches = buildExecutionSearchBranches('05CF8116')
      expect(branches).toEqual([
        { subject_label: { $ilike: '%05CF8116%' } },
        { idempotency_key: { $ilike: '%05CF8116%' } },
        { subject_id: { $ilike: '%05CF8116%' } },
        {
          workflow_instance_id: {
            $gte: '05cf8116-0000-0000-0000-000000000000',
            $lte: '05cf8116-ffff-ffff-ffff-ffffffffffff',
          },
        },
      ])
      expect(buildExecutionSearchBranches('05cf8116')?.[3]).toEqual(branches?.[3])
    })

    it('narrows workflow_instance_id to a single row for a pasted full id, dashes and all', () => {
      const full = '05cf8116-4b7d-4c21-9d10-0123456789ab'
      const range = uuidPrefixRange(full)
      expect(range).toEqual({ from: full, to: full })
      expect(buildExecutionSearchBranches(full.toUpperCase())?.[3]).toEqual({
        workflow_instance_id: { $gte: full, $lte: full },
      })
    })

    it('matches subject_label, idempotency_key, and subject_id for non-id terms', () => {
      expect(buildExecutionSearchBranches('CASE-2026-04417')).toEqual([
        { subject_label: { $ilike: '%CASE-2026-04417%' } },
        { idempotency_key: { $ilike: '%CASE-2026-04417%' } },
        { subject_id: { $ilike: '%CASE-2026-04417%' } },
      ])
      // Below the 4-hex-char floor the range would sweep a sixteenth of the
      // table for no signal, so the uuid range branch stays out.
      expect(buildExecutionSearchBranches('05c')).toEqual([
        { subject_label: { $ilike: '%05c%' } },
        { idempotency_key: { $ilike: '%05c%' } },
        { subject_id: { $ilike: '%05c%' } },
      ])
    })

    it('matches exact idempotencyKey and subject_id business references', () => {
      expect(buildExecutionSearchBranches('idem:order-9912')).toEqual([
        { subject_label: { $ilike: '%idem:order-9912%' } },
        { idempotency_key: { $ilike: '%idem:order-9912%' } },
        { subject_id: { $ilike: '%idem:order-9912%' } },
      ])
      expect(buildExecutionSearchBranches('ord_01J9XYZ')).toEqual([
        { subject_label: { $ilike: '%ord\\_01J9XYZ%' } },
        { idempotency_key: { $ilike: '%ord\\_01J9XYZ%' } },
        { subject_id: { $ilike: '%ord\\_01J9XYZ%' } },
      ])
    })

    it('escapes like wildcards across all plaintext branches so a pasted `%` or `_` cannot widen the match', () => {
      expect(buildExecutionSearchBranches('100%_case')).toEqual([
        { subject_label: { $ilike: '%100\\%\\_case%' } },
        { idempotency_key: { $ilike: '%100\\%\\_case%' } },
        { subject_id: { $ilike: '%100\\%\\_case%' } },
      ])
    })

    it('returns null for an empty or whitespace-only term', () => {
      expect(buildExecutionSearchBranches('')).toBeNull()
      expect(buildExecutionSearchBranches('   ')).toBeNull()
    })
  })

  describe('the where clause the query engine compiles', () => {
    const branches = buildExecutionSearchBranches('05CF8116')!

    it('is a real OR across all four columns when the term is a uuid prefix', () => {
      const normalized = normalizeFilters({ $or: branches })
      const groups = new Set(normalized.map((filter) => filter.orGroup))
      expect(groups.size).toBe(4)
      expect(normalized.filter((filter) => filter.field === 'subject_label')).toHaveLength(1)
      expect(normalized.filter((filter) => filter.field === 'idempotency_key')).toHaveLength(1)
      expect(normalized.filter((filter) => filter.field === 'subject_id')).toHaveLength(1)
      expect(normalized.filter((filter) => filter.field === 'workflow_instance_id')).toHaveLength(2)
    })

    it('is a real OR across the three plaintext columns for non-uuid terms', () => {
      const textBranches = buildExecutionSearchBranches('idem-key-42')!
      const normalized = normalizeFilters({ $or: textBranches })
      const groups = new Set(normalized.map((filter) => filter.orGroup))
      expect(groups.size).toBe(3)
      expect(normalized.filter((filter) => filter.field === 'subject_label')).toHaveLength(1)
      expect(normalized.filter((filter) => filter.field === 'idempotency_key')).toHaveLength(1)
      expect(normalized.filter((filter) => filter.field === 'subject_id')).toHaveLength(1)
      expect(normalized.filter((filter) => filter.field === 'workflow_instance_id')).toHaveLength(0)
    })

    it('still ANDs a facet scope over every branch (the tab counts stay honest)', () => {
      const normalized = normalizeFilters({ $or: branches, subject_fraud: { $eq: true } })
      const fraud = normalized.filter((filter) => filter.field === 'subject_fraud')
      expect(fraud).toHaveLength(1)
      // Lifted out of the disjunction => ANDed with it, never OR'd into a branch.
      expect(fraud[0].orGroup).toBeUndefined()
    })
  })

  describe('route + page wiring', () => {
    const route = read('api/executions/route.ts')

    it('the executions route ORs the branches instead of matching subject_label alone', () => {
      expect(route).toContain('buildExecutionSearchBranches(query.q)')
      expect(route).toContain('filters.$or = searchBranches')
      expect(route).not.toContain('filters.subject_label =')
    })

    it('keeps the row-level tenant/organization scope the factory applies', () => {
      expect(route).toContain("orgField: 'organizationId'")
      expect(route).toContain("tenantField: 'tenantId'")
      expect(route).not.toContain('omitAutomaticTenantOrgScope')
    })

    it('the list still renders the short id when there is no subject reference', () => {
      const instanceId = '05cf8116-4b7d-4c21-9d10-0123456789ab'
      const row = mapProcessListRow({ workflow_instance_id: instanceId, status: 'running' })

      // Asserted against the search branches rather than the source text, so
      // the two halves of the feature cannot drift: what the list SHOWS has to
      // be what typing it FINDS.
      expect(row?.subjectLabel).toBe('05CF8116')
      expect(buildExecutionSearchBranches(row!.subjectLabel)?.[3]).toEqual({
        workflow_instance_id: {
          $gte: '05cf8116-0000-0000-0000-000000000000',
          $lte: '05cf8116-ffff-ffff-ffff-ffffffffffff',
        },
      })
    })

    it('falls back to the short id when subject_label is empty or whitespace-only', () => {
      const instanceId = '05cf8116-4b7d-4c21-9d10-0123456789ab'
      for (const blank of ['', '   ', '\t\n']) {
        const projection = mapProcessProjection({
          workflow_instance_id: instanceId,
          subject_label: blank,
          status: 'running',
        })
        expect(projection?.subjectLabel).toBeNull()

        const row = mapProcessListRow({
          workflow_instance_id: instanceId,
          subject_label: blank,
          status: 'running',
        })
        expect(row?.subjectLabel).toBe('05CF8116')
      }

      const trimmedRow = mapProcessListRow({
        workflow_instance_id: instanceId,
        subject_label: '  CASE-2026-04417  ',
        status: 'running',
      })
      expect(trimmedRow?.subjectLabel).toBe('CASE-2026-04417')
    })
  })

  describe('honest copy', () => {
    it.each(locales)('locale %s advertises id and idempotency key search', (locale) => {
      const data = JSON.parse(read(`i18n/${locale}.json`)) as Record<string, string>
      const placeholder = data['agent_orchestrator.process.list.searchPlaceholder']
      const hint = data['agent_orchestrator.process.list.searchHint']
      expect(placeholder).toBeTruthy()
      expect(hint).toBeTruthy()
      const combined = `${placeholder} ${hint}`.toLowerCase()
      expect(combined).toContain('id')
      expect(combined).toMatch(/idempoten|멱등/)
    })
  })

  describe('search.ts policy and HybridQueryEngine plaintext bypass (#14331)', () => {
    const originalEnv = { ...process.env }
    let previousConfigs: ReturnType<typeof getSearchModuleConfigs>

    const database = new Kysely<Record<string, Record<string, unknown>>>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const makeBase = (table: string) => database.selectFrom(`${table} as b`).select('b.id')
    type Builder = ReturnType<typeof makeBase>
    type HybridInternals = {
      applyColumnFilter: (
        builder: Builder,
        column: string,
        filter: { field: string; op: 'ilike' | 'like'; value: string },
        search: Record<string, unknown>,
      ) => Builder
    }
    const hybrid = new HybridQueryEngine(
      { getKysely: () => database } as unknown as EntityManager,
      {} as never,
    ) as unknown as HybridInternals

    beforeAll(() => {
      previousConfigs = getSearchModuleConfigs()
    })

    beforeEach(() => {
      process.env = {
        ...originalEnv,
        OM_SEARCH_ENABLED: 'true',
        OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS: 'false',
      }
      clearSearchFieldPolicyCache()
      clearSearchTokenPresenceCache()
      clearEncryptedLikeFieldsCache()
      clearBaseColumnsCache()
      clearBaseTableExistsCache()
      registerSearchModuleConfigs([agentOrchestratorSearchConfig])
    })

    afterAll(() => {
      process.env = originalEnv
      registerSearchModuleConfigs(previousConfigs)
      clearSearchFieldPolicyCache()
    })

    it('declares a policy-only search config for agent_orchestrator:process_instance', () => {
      expect(agentOrchestratorSearchConfigAlias).toBe(agentOrchestratorSearchConfig)
      expect(agentOrchestratorSearchConfig.entities).toEqual([
        {
          entityId: 'agent_orchestrator:process_instance',
          enabled: false,
          fieldPolicy: {
            literalSearchFields: ['idempotency_key'],
          },
          aclFeatures: ['agent_orchestrator.processes.view'],
        },
      ])
    })

    it('routes idempotency_key $ilike queries to SQL ILIKE while producing zero search_tokens', () => {
      const entity = 'agent_orchestrator:process_instance'
      const config = {
        enabled: true,
        minTokenLength: 3,
        enablePartials: true,
        hashAlgorithm: 'sha256' as const,
        storeRawTokens: false,
        blocklistedFields: [],
        useIlikeForNonEncryptedFields: false,
      }
      const fieldPolicy = resolveEntitySearchFieldPolicy(entity, config)
      expect(isPlaintextBypassField(fieldPolicy, 'idempotency_key')).toBe(true)

      const tokens = collectNormalizedSearchTokens({
        entityType: entity,
        recordId: '11111111-1111-4111-8111-111111111111',
        doc: {
          idempotency_key: 'idem:order-9912',
          subject_label: 'CASE-2026-04417',
        },
        guardCiphertext: false,
        encryptedFields: new Set(),
        config,
      })
      expect(tokens.some((entry) => entry.field === 'idempotency_key')).toBe(false)
      expect(tokens.some((entry) => entry.field === 'subject_label')).toBe(true)

      let seq = 0
      const compiled = hybrid.applyColumnFilter(
        makeBase('process_instances'),
        'b.idempotency_key',
        { field: 'idempotency_key', op: 'ilike', value: '%idem:order-9912%' },
        {
          enabled: true,
          config,
          fieldPolicy,
          tenantId: 'tenant-1',
          organizationScope: null,
          searchSources: [{ entity, recordIdColumn: 'b.id' }],
          mintAlias: () => `st_${seq++}`,
          encryptedFields: null,
          knownEncryptedFields: new Set(['input', 'failure_reason', 'subject_title', 'subject_facets']),
          entity,
          field: 'idempotency_key',
          recordIdColumn: 'b.id',
        },
      ).compile()

      expect(compiled.sql).not.toContain('search_tokens')
      expect(compiled.sql).toContain('"b"."idempotency_key" ilike')
      expect(compiled.parameters).toContain('%idem:order-9912%')
    })
  })
})
