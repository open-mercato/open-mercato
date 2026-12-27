import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { asValue, createContainer } from 'awilix'
import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
  type DataExitContext,
} from '@open-mercato/shared/modules/data-exit'
import attachmentsDataExit from '@open-mercato/core/modules/attachments/data-exit'
import { DefaultAttachmentService } from '@open-mercato/core/modules/attachments/lib/attachment-service'
import { DOCUMENT_ATTACHMENT_PARTITION_CODE } from '../commands/attachments'
import { attachmentAccessResolvers, protectedAttachmentTargets } from '../data/attachment-access'
import documentsDataExit from '../data-exit'
import documentsEncryptionMaps from '../encryption'
import { DOCUMENTS_ENTITY_IDS } from '../lib/constants'
import documentsPrivacy from '../privacy'

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    attachments: {
      attachment: 'attachments:attachment',
      attachment_partition: 'attachments:attachment_partition',
    },
    documents: {
      document: 'documents:document',
    },
  },
}), { virtual: true })

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(),
}), { virtual: true })

jest.mock('@open-mercato/core/modules/attachments/lib/scoped-upload-service', () => ({
  createScopedAttachmentUpload: jest.fn(),
  releaseScopedAttachmentUpload: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const DOC_ID = '44444444-4444-4444-8444-444444444444'
const FOLDER_ID = '55555555-5555-4555-8555-555555555555'
const USER_ID = '66666666-6666-4666-8666-666666666666'
const ATT_DOC_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const ATT_DOC_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const ATT_FOREIGN_ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
const ATT_FOREIGN_TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'
const ATT_DATA_EXIT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_ENTITIES = Object.values(DOCUMENTS_ENTITY_IDS).sort()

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

function loadDocumentsOrmAndSnapshot() {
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
      entityId: `documents:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function makeDataExitContext(
  scope: { tenantId: string; organizationId: string | null },
  registrations: Record<string, unknown>,
  signal: AbortSignal = new AbortController().signal,
): DataExitContext {
  const container = createContainer()
  for (const [key, value] of Object.entries(registrations)) {
    container.register(key, asValue(value))
  }
  return {
    scope,
    mode: 'plain',
    cursor: null,
    em: {} as DataExitContext['em'],
    container,
    signal,
    readRows: async () => ({ rows: [], cursor: null }),
  }
}

describe('documents data-exit GDPR return declaration', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('validates against the shared Data Exit contract, stays inert, and preserves standard Data Exit and privacy registration', () => {
    const validated = validateDataExitDeclaration('documents', documentsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'documents', declaration: documentsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('documents')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registration unchanged.
    expect(documentsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'documents.staff_attribution',
        subjectKinds: ['auth:user'],
        identifierKinds: ['user_id'],
        tables: ['documents', 'document_folders', 'document_versions', 'document_comments', 'document_attachments', 'document_templates'],
        handler: 'documentsActorPrivacyHandler',
        eraseMode: 'anonymize',
        erasePhase: 'dependant',
        eraseOrder: 60,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['erase', 'retention'],
      }),
      expect.objectContaining({
        id: 'documents.user_links',
        subjectKinds: ['auth:user', 'customers:person'],
        identifierKinds: ['user_id', 'person_id'],
        tables: ['document_favorites', 'document_watchers', 'document_shares', 'document_entity_links'],
        handler: 'documentsPrivacyHandler',
        eraseMode: 'anonymize',
        erasePhase: 'dependant',
        eraseOrder: 60,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase', 'retention'],
      }),
    ])
    expect(Object.keys(documentsPrivacy.exemptTables ?? {}).sort()).toEqual(['document_contents'])
  })

  it('covers 100% of documents ORM entities and migration snapshot tables with strict scoping and safe allowlists', () => {
    const { entities, snapshotTables } = loadDocumentsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(11)

    const declaredEntities = documentsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every documents table carries non-null tenant_id and non-null organization_id.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('yjs_state')
        expect(field).not.toBe('yjs_snapshot')
        expect(field).not.toBe('mentions')
        expect(field).not.toBe('context_slots')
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

    // Encrypted scalar columns in encryption.ts are allowlisted so plain-mode decryption exports them cleanly.
    for (const map of documentsEncryptionMaps) {
      const policy = declaredEntities[map.entityId]
      expect(policy).toBeDefined()
      for (const encryptedField of map.fields) {
        expect(policy.allowFields).toContain(encryptedField.field)
      }
    }
  })

  it('omits raw Yjs binary blobs, comment mention object arrays, template context_slots object arrays, and unreviewed anchor keys', () => {
    const contentResult = projectGdprReturnRecord(
      {
        id: '77777777-7777-4777-8777-777777777701',
        document_id: DOC_ID,
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        yjs_state: Buffer.from('RAW_YJS_CRDT_STATE_BINARY'),
        content_html: '<p>Quarterly architecture notes</p>',
        content_text: 'Quarterly architecture notes',
        collaboration_generation: 3,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_content'],
    )
    expect(contentResult.projected).toEqual({
      id: '77777777-7777-4777-8777-777777777701',
      document_id: DOC_ID,
      organization_id: ORG_A,
      content_html: '<p>Quarterly architecture notes</p>',
      content_text: 'Quarterly architecture notes',
      collaboration_generation: 3,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(contentResult.omittedFields).toEqual(['tenant_id', 'yjs_state'])
    expect(JSON.stringify(contentResult.projected)).not.toContain('RAW_YJS_CRDT_STATE_BINARY')

    const versionResult = projectGdprReturnRecord(
      {
        id: '77777777-7777-4777-8777-777777777702',
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        document_id: DOC_ID,
        label: 'Signed v1',
        yjs_snapshot: Buffer.from('RAW_YJS_SNAPSHOT_BINARY'),
        content_html: '<p>Signed v1 body</p>',
        created_by_user_id: USER_ID,
        created_at: '2026-12-02T11:00:00.000Z',
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_version'],
    )
    expect(versionResult.projected).toEqual({
      id: '77777777-7777-4777-8777-777777777702',
      organization_id: ORG_A,
      document_id: DOC_ID,
      label: 'Signed v1',
      content_html: '<p>Signed v1 body</p>',
      created_by_user_id: USER_ID,
      created_at: '2026-12-02T11:00:00.000Z',
    })
    expect(versionResult.omittedFields).toEqual(['tenant_id', 'yjs_snapshot'])
    expect(JSON.stringify(versionResult.projected)).not.toContain('RAW_YJS_SNAPSHOT_BINARY')

    const v2CommentResult = projectGdprReturnRecord(
      {
        id: '77777777-7777-4777-8777-777777777703',
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        document_id: DOC_ID,
        parent_comment_id: null,
        author_user_id: USER_ID,
        body: 'Please verify section 2',
        anchor: {
          version: 2,
          relativeFrom: 'AQIDBA==',
          relativeTo: 'BQYHCA==',
          legacyOpaqueMeta: 'OMIT_ANCHOR_EXTRA',
          nestedDebug: { secretToken: 'OMIT_NESTED_TOKEN' },
        },
        mentions: [{ userId: USER_ID }],
        resolved_at: null,
        resolved_by_user_id: null,
        created_at: '2026-12-02T12:00:00.000Z',
        updated_at: '2026-12-02T12:00:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_comment'],
    )
    expect(v2CommentResult.projected.anchor).toEqual({
      version: 2,
      relativeFrom: 'AQIDBA==',
      relativeTo: 'BQYHCA==',
    })
    expect(v2CommentResult.omittedFields).toEqual(['mentions', 'tenant_id'])
    expect(v2CommentResult.omittedNestedPaths).toEqual([
      'anchor.legacyOpaqueMeta',
      'anchor.nestedDebug.secretToken',
    ])
    expect(JSON.stringify(v2CommentResult.projected)).not.toContain('OMIT_ANCHOR_EXTRA')
    expect(JSON.stringify(v2CommentResult.projected)).not.toContain('OMIT_NESTED_TOKEN')

    const v1CommentResult = projectGdprReturnRecord(
      {
        id: '77777777-7777-4777-8777-777777777704',
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        document_id: DOC_ID,
        parent_comment_id: null,
        author_user_id: USER_ID,
        body: 'Legacy numeric anchor comment',
        anchor: { from: 12, to: 42 },
        mentions: null,
        resolved_at: null,
        resolved_by_user_id: null,
        created_at: '2026-12-02T12:10:00.000Z',
        updated_at: '2026-12-02T12:10:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_comment'],
    )
    expect(v1CommentResult.projected.anchor).toEqual({ from: 12, to: 42 })
    expect(v1CommentResult.omittedNestedPaths).toEqual([])

    const templateResult = projectGdprReturnRecord(
      {
        id: '77777777-7777-4777-8777-777777777705',
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        name: 'Sales Proposal',
        description: 'Standard B2B proposal template',
        body_html: '<h1>{{deal.title}}</h1>',
        context_slots: [{ slot: 'deal', entityType: 'deal', required: true }],
        seed_key: 'sales-proposal',
        created_by_user_id: USER_ID,
        is_active: true,
        created_at: '2026-12-01T09:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_template'],
    )
    expect(templateResult.projected).toMatchObject({
      name: 'Sales Proposal',
      body_html: '<h1>{{deal.title}}</h1>',
      seed_key: 'sales-proposal',
    })
    expect(templateResult.omittedFields).toEqual(['context_slots', 'tenant_id'])
  })

  it('projects document, folder, share, favorite, watcher, and attachment link records cleanly while omitting tenant_id', () => {
    const docResult = projectGdprReturnRecord(
      {
        id: DOC_ID,
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        title: 'Onboarding Handbook',
        folder_id: FOLDER_ID,
        owner_user_id: USER_ID,
        created_by_user_id: USER_ID,
        is_active: true,
        archived_at: null,
        created_at: '2026-12-01T09:00:00.000Z',
        updated_at: '2026-12-02T09:00:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document'],
    )
    expect(docResult.projected.title).toBe('Onboarding Handbook')
    expect(docResult.omittedFields).toEqual(['tenant_id'])

    const folderResult = projectGdprReturnRecord(
      {
        id: FOLDER_ID,
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        name: 'Operations',
        parent_folder_id: null,
        owner_user_id: USER_ID,
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-01T08:00:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_folder'],
    )
    expect(folderResult.projected.name).toBe('Operations')
    expect(folderResult.omittedFields).toEqual(['tenant_id'])

    const shareResult = projectGdprReturnRecord(
      {
        id: '77777777-7777-4777-8777-777777777706',
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        document_id: DOC_ID,
        principal_type: 'user',
        principal_id: USER_ID,
        permission: 'editor',
        created_by_user_id: USER_ID,
        created_at: '2026-12-01T09:10:00.000Z',
        updated_at: '2026-12-01T09:10:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_share'],
    )
    expect(shareResult.projected.permission).toBe('editor')
    expect(shareResult.omittedFields).toEqual(['tenant_id'])

    const favoriteResult = projectGdprReturnRecord(
      {
        id: '77777777-7777-4777-8777-777777777707',
        document_id: DOC_ID,
        user_id: USER_ID,
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        created_at: '2026-12-01T09:15:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_favorite'],
    )
    expect(favoriteResult.projected.user_id).toBe(USER_ID)
    expect(favoriteResult.omittedFields).toEqual(['tenant_id'])

    const watcherResult = projectGdprReturnRecord(
      {
        id: '77777777-7777-4777-8777-777777777708',
        document_id: DOC_ID,
        user_id: USER_ID,
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        created_at: '2026-12-01T09:16:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_watcher'],
    )
    expect(watcherResult.projected.user_id).toBe(USER_ID)
    expect(watcherResult.omittedFields).toEqual(['tenant_id'])

    const attachmentLinkResult = projectGdprReturnRecord(
      {
        id: '77777777-7777-4777-8777-777777777709',
        organization_id: ORG_A,
        tenant_id: TENANT_A,
        document_id: DOC_ID,
        attachment_id: ATT_DOC_1,
        created_by_user_id: USER_ID,
        created_at: '2026-12-01T09:20:00.000Z',
        updated_at: '2026-12-01T09:20:00.000Z',
        deleted_at: null,
      },
      documentsDataExit.gdprReturn!.entities!['documents:document_attachment'],
    )
    expect(attachmentLinkResult.projected).toEqual({
      id: '77777777-7777-4777-8777-777777777709',
      organization_id: ORG_A,
      document_id: DOC_ID,
      attachment_id: ATT_DOC_1,
      created_by_user_id: USER_ID,
      created_at: '2026-12-01T09:20:00.000Z',
      updated_at: '2026-12-01T09:20:00.000Z',
      deleted_at: null,
    })
    expect(attachmentLinkResult.omittedFields).toEqual(['tenant_id'])
  })

  it('encrypts, decrypts, and projects document_entity_link.label_snapshot cleanly with zero ciphertext leakage', async () => {
    const previousEnabled = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      const key = crypto.randomBytes(32).toString('base64')
      const em = {
        execute: jest.fn(async (sql: string, params: unknown[] = []) => {
          const entityId = /entity_id = \?/.test(sql) ? params[0] : null
          return documentsEncryptionMaps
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
      const customerId = '88888888-8888-4888-8888-888888888881'
      const encrypted = await encryption.encryptEntityPayload(
        'documents:document_entity_link',
        {
          id: '88888888-8888-4888-8888-888888888882',
          organization_id: ORG_A,
          tenant_id: TENANT_A,
          document_id: DOC_ID,
          customer_entity_id: customerId,
          customer_kind: 'person',
          deal_id: null,
          product_id: null,
          catalog_offer_id: null,
          quote_id: null,
          sales_order_id: null,
          linked_document_id: null,
          label_snapshot: 'Ada Lovelace',
          href_snapshot: `/backend/customers/people/${customerId}`,
          source: 'chip',
          created_by_user_id: USER_ID,
          created_at: '2026-12-01T10:00:00.000Z',
          updated_at: '2026-12-01T10:00:00.000Z',
          deleted_at: null,
        },
        TENANT_A,
        ORG_A,
      )
      expect(isEncryptedPayloadShape(encrypted.label_snapshot)).toBe(true)

      const decrypted = await encryption.decryptEntityPayload(
        'documents:document_entity_link',
        encrypted,
        TENANT_A,
        ORG_A,
      )
      const result = projectGdprReturnRecord(
        decrypted,
        documentsDataExit.gdprReturn!.entities!['documents:document_entity_link'],
      )
      expect(result.projected.label_snapshot).toBe('Ada Lovelace')
      expect(result.projected.href_snapshot).toBe(`/backend/customers/people/${customerId}`)
      expect(result.omittedFields).toEqual(['tenant_id'])
      expect(Object.values(result.projected).some((val) => isEncryptedPayloadShape(val))).toBe(false)
    } finally {
      if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
    }
  })

  it('verifies document_attachments binary ownership is covered by attachments.files external source without duplicate externalObjects', async () => {
    // 1. documents stores attachment link rows only and registers access guards on documents:document.
    expect(DOCUMENT_ATTACHMENT_PARTITION_CODE).toBe('privateAttachments')
    expect(attachmentAccessResolvers).toEqual([
      expect.objectContaining({
        id: 'documents.document-attachments',
        targetEntity: 'documents:document',
      }),
    ])
    expect(protectedAttachmentTargets).toEqual([
      expect.objectContaining({
        resolverId: 'documents.document-attachments',
        targetEntity: 'documents:document',
      }),
    ])
    expect(documentsDataExit.gdprReturn?.externalObjects).toBeUndefined()

    // 2. Combined declarations expose attachments.files (kind: 'attachment') as the single authoritative file owner.
    const combined = collectDataExitDeclarations([
      { moduleId: 'documents', declaration: documentsDataExit },
      { moduleId: 'attachments', declaration: attachmentsDataExit },
    ])
    const externalSources = combined.flatMap((entry) =>
      (entry.gdprReturn?.externalObjects ?? []).map((source) => ({
        moduleId: entry.moduleId,
        id: source.id,
        kind: source.kind,
        source,
      })),
    )
    expect(externalSources.map(({ moduleId, id, kind }) => ({ moduleId, id, kind }))).toEqual([
      { moduleId: 'attachments', id: 'attachments.files', kind: 'attachment' },
    ])

    // 3. attachments.files enumerates documents:document privateAttachments strictly in scope and never leaks raw storage paths.
    const attachmentsSource = externalSources[0].source
    findWithDecryptionMock.mockResolvedValueOnce([
      {
        id: ATT_DOC_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        entityId: 'documents:document',
        recordId: DOC_ID,
        partitionCode: DOCUMENT_ATTACHMENT_PARTITION_CODE,
        mimeType: 'application/pdf',
        fileSize: 4096,
        storagePath: `org_${ORG_A}/tenant_${TENANT_A}/doc-spec.pdf`,
      },
      {
        id: ATT_FOREIGN_ORG,
        tenantId: TENANT_A,
        organizationId: ORG_B,
        entityId: 'documents:document',
        recordId: DOC_ID,
        partitionCode: DOCUMENT_ATTACHMENT_PARTITION_CODE,
        mimeType: 'application/pdf',
        fileSize: 512,
        storagePath: `org_${ORG_B}/tenant_${TENANT_A}/other-org.pdf`,
      },
      {
        id: ATT_FOREIGN_TENANT,
        tenantId: TENANT_B,
        organizationId: ORG_A,
        entityId: 'documents:document',
        recordId: DOC_ID,
        partitionCode: DOCUMENT_ATTACHMENT_PARTITION_CODE,
        mimeType: 'application/pdf',
        fileSize: 512,
        storagePath: `org_${ORG_A}/tenant_${TENANT_B}/other-tenant.pdf`,
      },
      {
        id: ATT_DATA_EXIT,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        entityId: 'documents:document',
        recordId: DOC_ID,
        partitionCode: 'data_exit',
        mimeType: 'application/zip',
        fileSize: 9999,
        storagePath: `org_${ORG_A}/tenant_${TENANT_A}/part-0001.zip`,
      },
    ])

    const resolveForPartition = jest.fn(async () => ({ read: jest.fn() }))
    const attachmentService = new DefaultAttachmentService({} as never, { resolveForPartition } as never)

    const orgRefs = await attachmentsSource.enumerate(
      makeDataExitContext({ tenantId: TENANT_A, organizationId: ORG_A }, { attachmentService }),
    )
    expect(orgRefs).toEqual([
      {
        id: ATT_DOC_1,
        path: `files/${ATT_DOC_1}`,
        contentType: 'application/pdf',
        sizeBytes: 4096,
      },
    ])
    expect(JSON.stringify(orgRefs)).not.toContain('doc-spec.pdf')
    expect(JSON.stringify(orgRefs)).not.toContain('privateAttachments')
    expect(resolveForPartition).toHaveBeenCalledWith(DOCUMENT_ATTACHMENT_PARTITION_CODE, {
      tenantId: TENANT_A,
      organizationId: ORG_A,
    })

    // 4. Tenant-wide enumeration includes both orgs' document attachments and rejects boundary violations fail-closed.
    findWithDecryptionMock.mockResolvedValueOnce([
      {
        id: ATT_DOC_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        partitionCode: DOCUMENT_ATTACHMENT_PARTITION_CODE,
        mimeType: 'image/png',
        fileSize: 1024,
        storagePath: `org_${ORG_A}/tenant_${TENANT_A}/diagram.png`,
      },
      {
        id: ATT_DOC_2,
        tenantId: TENANT_A,
        organizationId: ORG_B,
        partitionCode: DOCUMENT_ATTACHMENT_PARTITION_CODE,
        mimeType: 'application/pdf',
        fileSize: 2048,
        storagePath: `org_${ORG_B}/tenant_${TENANT_A}/contract.pdf`,
      },
    ])
    const tenantRefs = await attachmentsSource.enumerate(
      makeDataExitContext({ tenantId: TENANT_A, organizationId: null }, { attachmentService }),
    )
    expect(tenantRefs.map((ref) => ref.id)).toEqual([ATT_DOC_1, ATT_DOC_2])

    // 5. Out-of-scope storagePath fails closed without leaking the raw path.
    findWithDecryptionMock.mockResolvedValueOnce([
      {
        id: ATT_DOC_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        partitionCode: DOCUMENT_ATTACHMENT_PARTITION_CODE,
        mimeType: 'application/pdf',
        fileSize: 128,
        storagePath: `org_${ORG_B}/tenant_${TENANT_A}/cross-org-leak.pdf`,
      },
    ])
    await expect(
      attachmentsSource.enumerate(
        makeDataExitContext({ tenantId: TENANT_A, organizationId: ORG_A }, { attachmentService }),
      ),
    ).rejects.toThrow('[internal] attachments_data_exit_storage_boundary_violation')
  })
})
