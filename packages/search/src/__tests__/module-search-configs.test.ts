import fs from 'node:fs'
import path from 'node:path'
import type { AwilixContainer } from 'awilix'
import { isProjectMoneyField } from '@open-mercato/core/modules/staff/lib/timesheets-projects/projectListVisibility'
import type { SearchBuildContext, SearchEntityConfig, SearchIndexSource, SearchModuleConfig } from '@open-mercato/shared/modules/search'
import { SearchIndexer } from '../indexer/search-indexer'
import { extractSearchableFields } from '../lib/field-policy'
import { pickReturnableSearchFields } from '../lib/returnable-fields'
import { withoutSecretFields } from '../lib/secret-fields'
import type { SearchService } from '../service'
import type { IndexableRecord } from '../types'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
/** Deliberately broader than the production rule, so a column the rule misses fails here. */
const SECRET_LOOKING = /passw|passcode|passphrase|pwd|hash|digest|token|secret|credential|(?:api|access|private|signing|encryption)_?key/i
const SECRET_CUSTOM_FIELD = 'portal_api_key'

type Snapshot = { tables: Array<{ columns: Record<string, unknown> }> }
type ConfiguredEntity = { entityId: string; config: SearchEntityConfig; columns: string[] }

function listModuleDirs(): string[] {
  const roots = [
    ...fs.readdirSync(path.join(REPO_ROOT, 'packages')).map((name) => path.join(REPO_ROOT, 'packages', name, 'src/modules')),
    path.join(REPO_ROOT, 'apps/mercato/src/modules'),
    path.join(REPO_ROOT, 'packages/create-app/template/src/modules'),
  ]
  return roots
    .filter((root) => fs.existsSync(root))
    .flatMap((root) => fs.readdirSync(root).map((name) => path.join(root, name)))
    .filter((dir) => fs.existsSync(path.join(dir, 'search.ts')))
}

/** Every column of the module's tables, in both spellings a record can use. */
function readModuleColumns(moduleDir: string): string[] {
  const snapshotPath = path.join(moduleDir, 'migrations/.snapshot-open-mercato.json')
  if (!fs.existsSync(snapshotPath)) return []
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as Snapshot
  const columns = snapshot.tables.flatMap((table) => Object.keys(table.columns))
  const camelCase = columns.map((column) => column.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase()))
  return [...new Set([...columns, ...camelCase])]
}

const moduleDirs = listModuleDirs()
const entities: ConfiguredEntity[] = moduleDirs.flatMap((moduleDir) => {
  const { default: config } = jest.requireActual<{ default: SearchModuleConfig }>(path.join(moduleDir, 'search.ts'))
  const columns = readModuleColumns(moduleDir)
  return config.entities.map((entity) => ({ entityId: String(entity.entityId), config: entity, columns }))
})

function snake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

function deniedNames({ fieldPolicy }: SearchEntityConfig): Set<string> {
  return new Set([...(fieldPolicy?.excluded ?? []), ...(fieldPolicy?.hashOnly ?? [])].map(snake))
}

/** A record whose every value names the column it came from, so any output shows which columns it used. */
function buildMarkedRecord(columns: string[]): Record<string, unknown> {
  return Object.fromEntries(columns.map((column) => [column, `<${column}>`]))
}

function findSecretValues(output: unknown, columns: string[]): string[] {
  const text = JSON.stringify(output) ?? ''
  return columns.filter((column) => SECRET_LOOKING.test(column) && text.includes(`<${column}>`))
}

/** The columns that the module keeps out of search and that still show up in the output. */
function findDeniedValues(output: unknown, columns: string[], config: SearchEntityConfig): string[] {
  const text = JSON.stringify(output) ?? ''
  const denied = deniedNames(config)
  return columns.filter((column) => denied.has(snake(column)) && text.includes(`<${column}>`))
}

const buildContext = (columns: string[]) => ({
  record: { ...buildMarkedRecord(columns), ...buildMarkedRecord([`cf:${SECRET_CUSTOM_FIELD}`, `cf_${SECRET_CUSTOM_FIELD}`]) },
  customFields: buildMarkedRecord([SECRET_CUSTOM_FIELD, 'region']),
  tenantId: 'tenant-1',
  organizationId: 'organization-1',
  container: {
    resolve: () => ({ isEnabled: () => false, getEncryptedFieldNames: async () => [] }),
  } as unknown as AwilixContainer,
})

/** What the indexer hands to the strategies for a record, next to the source the module built for it. */
async function buildIndexOutput(config: SearchEntityConfig, { container, record, ...context }: ReturnType<typeof buildContext>) {
  const { buildSource } = config
  const indexed: IndexableRecord[] = []
  const sources: Array<SearchIndexSource | null> = []
  const entity: SearchEntityConfig = {
    ...config,
    enabled: true,
    shouldIndex: undefined,
    buildSource: buildSource && (async (ctx: SearchBuildContext) => {
      const source = await buildSource({ ...ctx, container })
      sources.push(source)
      return source
    }),
  }
  const searchService = { index: async (built: IndexableRecord) => { indexed.push(built) } } as unknown as SearchService
  const indexer = new SearchIndexer(searchService, [{ entities: [entity] }], {
    encryptedCustomFieldKeysResolver: async () => new Set<string>(),
  })
  await indexer.indexRecord({ ...context, entityId: config.entityId, recordId: 'record-1', record: { ...record } })
  expect(sources).toHaveLength(buildSource ? 1 : 0)
  return { indexed: indexed[0], source: sources[0] }
}

describe('search configuration of every module', () => {
  it('covers the modules of all packages and real secret columns', () => {
    expect(entities.map(({ entityId }) => entityId)).toEqual(expect.arrayContaining([
      'checkout:checkout_link',
      'customer_accounts:customer_user',
      'sales:sales_quote',
      'staff:staff_time_project',
    ]))
    const columns = new Set(entities.flatMap((entity) => entity.columns))
    expect([...columns]).toEqual(expect.arrayContaining(['password_hash', 'acceptance_token', 'email_hash']))
  })

  it.each(entities)('$entityId declares no secret or excluded field as searchable or returnable', ({ config }) => {
    const denied = deniedNames(config)
    const declared = [...(config.fieldPolicy?.searchable ?? []), ...(config.fieldPolicy?.returnable ?? [])]
    expect(declared.filter((field) => SECRET_LOOKING.test(field) || denied.has(snake(field)))).toEqual([])
  })

  it.each(entities)('$entityId declares only existing columns as returnable', ({ config, columns }) => {
    expect((config.fieldPolicy?.returnable ?? []).filter((field) => !columns.includes(field))).toEqual([])
  })

  it('leaves only the text of notes and addresses of sales records without a declaration', () => {
    const undeclared = entities
      .filter(({ entityId, config }) => entityId.startsWith('sales:')
        && !config.fieldPolicy?.searchable?.length && !config.fieldPolicy?.returnable?.length)
      .map(({ entityId }) => entityId)
    expect(undeclared.sort()).toEqual(['sales:sales_document_address', 'sales:sales_note'])
  })

  it('keeps notes, addresses, contact data and metadata of sales records out of the returnable fields', () => {
    const returnable = entities
      .filter(({ entityId }) => entityId.startsWith('sales:'))
      .flatMap(({ config }) => config.fieldPolicy?.returnable ?? [])
    expect(returnable).toEqual(expect.arrayContaining(['order_number', 'quote_number', 'invoice_number', 'grand_total_gross_amount']))
    expect(returnable.filter((field) => /note|comment|reason|address|contact|email|phone|snapshot|metadata|customer_(?!reference)/.test(field))).toEqual([])
  })

  it.each(entities)('$entityId returns no secret or excluded field of a record', ({ config, columns }) => {
    const denied = deniedNames(config)
    const returned = Object.keys(pickReturnableSearchFields(buildMarkedRecord(columns), config.fieldPolicy))
    expect(returned.filter((field) => SECRET_LOOKING.test(field) || denied.has(snake(field)))).toEqual([])
  })

  it.each(entities)('$entityId keeps secret and excluded fields out of its index and display data', async ({ config, columns }) => {
    const context = buildContext(columns)
    const toIndexFields = (fields: Record<string, unknown>) =>
      extractSearchableFields(withoutSecretFields(fields), { fieldPolicy: config.fieldPolicy })
    const { indexed, source } = await buildIndexOutput(config, context)
    const shown = {
      text: indexed.text,
      presenter: indexed.presenter,
      result: await config.formatResult?.(context),
    }
    const output = {
      ...shown,
      recordFields: toIndexFields(context.record),
      sourceFields: toIndexFields(source?.fields ?? {}),
      links: indexed.links,
      url: indexed.url,
    }
    expect(findSecretValues(output, [...columns, SECRET_CUSTOM_FIELD])).toEqual([])
    expect(findDeniedValues(shown, columns, config)).toEqual([])
  })

  it('passes ordinary custom fields to the index text', async () => {
    const product = entities.find(({ entityId }) => entityId === 'catalog:catalog_product')
    const { indexed } = await buildIndexOutput(product!.config, buildContext(product!.columns))
    expect(JSON.stringify(indexed.text)).toContain('<region>')
  })

  it('excludes every money field of a time project from search', () => {
    const project = entities.find(({ entityId }) => entityId === 'staff:staff_time_project')
    const moneyColumns = (project?.columns ?? []).map(snake).filter(isProjectMoneyField)
    expect(moneyColumns).toEqual(expect.arrayContaining(['hourly_rate', 'budget_value']))
    expect(project?.config.fieldPolicy?.excluded).toEqual(expect.arrayContaining(moneyColumns))
    expect(project?.config.fieldPolicy?.tokenExcluded).toEqual(expect.arrayContaining(moneyColumns))
  })
})
