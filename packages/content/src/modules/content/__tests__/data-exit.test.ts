import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import contentDataExit from '../data-exit'
import contentPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const LEGAL_DOC_ID = '22222222-2222-4222-8222-222222222221'
const DOMAIN_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

// Non-secret SHA-256 content fingerprint explicitly permitted in Data Exit's ALLOWED_SECRET_LIKE_COLUMNS.
const ALLOWED_SECRET_LIKE_COLUMNS = new Set(['content_hash'])

const EXPECTED_ENTITIES = [
  'content:legal_document',
  'content:legal_document_domain',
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

function loadContentOrmAndSnapshot() {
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
      entityId: `content:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function collectRuntimeSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === '__integration__' || entry.name === 'migrations') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectRuntimeSourceFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(full)
    }
  }
  return results
}

describe('content data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard Data Exit and privacy registration', () => {
    const validated = validateDataExitDeclaration('content', contentDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'content', declaration: contentDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('content')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registration unchanged.
    expect(contentPrivacy.dataClasses).toEqual([])
    expect(Object.keys(contentPrivacy.exemptTables ?? {}).sort()).toEqual([
      'legal_document_domains',
      'legal_documents',
    ])
  })

  it('covers 100% of content ORM entities and migration snapshot tables with exact scope semantics and safe allowlists', () => {
    const { entities, snapshotTables } = loadContentOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    const declaredEntities = contentDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))
      expect(physicalColumns.has('tenant_id')).toBe(true)

      if (entry.tableName === 'legal_documents') {
        // Nullable tenant_id (instance rows never exported into tenant scope) and nullable organization_id.
        expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(true)
        expect(physicalColumns.has('organization_id')).toBe(true)
        expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(true)
      } else if (entry.tableName === 'legal_document_domains') {
        // Tenant-only table (non-null tenant_id, no organization_id -> tenant_only_in_organization_scope in org scope).
        expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
        expect(physicalColumns.has('organization_id')).toBe(false)
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      expect(policy.allowNestedPaths).toBeUndefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('locales')
        expect(field).not.toBe('published_locales')
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
        if (SECRET_COLUMN_PATTERN.test(field)) {
          expect(ALLOWED_SECRET_LIKE_COLUMNS.has(field)).toBe(true)
        }
      }
    }
  })

  it('projects legal_document metadata and content_hash while omitting dynamic BCP-47 locales maps and tenant_id', () => {
    const result = projectGdprReturnRecord(
      {
        id: LEGAL_DOC_ID,
        tenant_id: TENANT_ID,
        organization_id: null,
        kind: 'privacy',
        version: 2,
        status: 'published',
        locales: {
          en: { title: 'Privacy Policy', markdown: '# Privacy Policy\nDraft EN body' },
          'en-US': { title: 'US Privacy Notice', markdown: '# US Notice\nDraft US body' },
        },
        published_locales: {
          en: { title: 'Privacy Policy', markdown: '# Privacy Policy\nPublished EN body' },
          'en-US': { title: 'US Privacy Notice', markdown: '# US Notice\nPublished US body' },
        },
        content_hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        effective_at: '2026-12-01T00:00:00.000Z',
        published_at: '2026-11-28T12:00:00.000Z',
        created_at: '2026-11-25T09:00:00.000Z',
        updated_at: '2026-11-28T12:00:00.000Z',
        deleted_at: null,
      },
      contentDataExit.gdprReturn!.entities!['content:legal_document'],
    )

    expect(result.projected).toEqual({
      id: LEGAL_DOC_ID,
      organization_id: null,
      kind: 'privacy',
      version: 2,
      status: 'published',
      content_hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      effective_at: '2026-12-01T00:00:00.000Z',
      published_at: '2026-11-28T12:00:00.000Z',
      created_at: '2026-11-25T09:00:00.000Z',
      updated_at: '2026-11-28T12:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['locales', 'published_locales', 'tenant_id'])
    expect(result.omittedNestedPaths).toEqual([])
    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('Published EN body')
    expect(serialized).not.toContain('US Privacy Notice')
    expect(serialized).not.toContain(TENANT_ID)
  })

  it('projects legal_document_domain fields cleanly while omitting tenant_id', () => {
    const result = projectGdprReturnRecord(
      {
        id: DOMAIN_ID,
        hostname: 'legal.acme.example',
        tenant_id: TENANT_ID,
        created_at: '2026-11-20T08:00:00.000Z',
        updated_at: '2026-11-21T08:00:00.000Z',
        deleted_at: null,
      },
      contentDataExit.gdprReturn!.entities!['content:legal_document_domain'],
    )

    expect(result.projected).toEqual({
      id: DOMAIN_ID,
      hostname: 'legal.acme.example',
      created_at: '2026-11-20T08:00:00.000Z',
      updated_at: '2026-11-21T08:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['tenant_id'])
    expect(result.omittedNestedPaths).toEqual([])
  })

  it('verifies content owns no out-of-database storage-driver files or attachments requiring externalObjects', () => {
    expect(contentDataExit.gdprReturn?.externalObjects).toBeUndefined()

    const moduleRoot = path.resolve(__dirname, '..')
    const runtimeFiles = collectRuntimeSourceFiles(moduleRoot)
    expect(runtimeFiles.length).toBeGreaterThan(0)

    for (const file of runtimeFiles) {
      const src = fs.readFileSync(file, 'utf8')
      expect(src).not.toMatch(/\bStorageDriver\b|\bstorageDriverFactory\b|\battachmentService\b/)
      expect(src).not.toMatch(/\bwriteFile(?:Sync)?\b|\bcreateWriteStream\b/)
    }
  })
})
