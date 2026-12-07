import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { PrivacyHandler } from '@open-mercato/shared/modules/privacy'
import { executeSubjectExport } from '../lib/subjectExecutor'
import { buildSubjectPrivacyRegistry } from '../lib/subjectRegistry'
import { readZip } from './helpers/zip-reader'

describe('executeSubjectExport', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const personId = '00000000-0000-4000-8000-000000000020'
  const portalUserId = '00000000-0000-4000-8000-000000000030'

  const modules = [
    {
      id: 'customers',
      privacy: {
        dataClasses: [
          {
            id: 'customers.people',
            subjectKinds: ['customers:person'],
            tables: ['customer_entities'],
            handler: 'customersPrivacyHandler',
            eraseMode: 'delete' as const,
            identifierKinds: ['email', 'person_id'],
          },
        ],
      },
    },
    {
      id: 'customer_accounts',
      privacy: {
        dataClasses: [
          {
            id: 'customer_accounts.users',
            subjectKinds: ['customer_accounts:user'],
            tables: ['customer_users'],
            handler: 'customerAccountsPrivacyHandler',
            eraseMode: 'anonymize' as const,
            identifierKinds: ['email', 'portal_user_id'],
          },
        ],
      },
    },
    { id: 'example' },
  ]

  let workspaceDir: string

  beforeEach(async () => {
    workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-subject-exec-'))
  })

  afterEach(async () => {
    await fs.rm(workspaceDir, { recursive: true, force: true })
  })

  it('writes subject.json, per-module JSONL and deduped attachment files without raw identifier values', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const sealedPaths: string[] = []

    const handlers: Record<string, PrivacyHandler> = {
      customersPrivacyHandler: {
        exportSubject: async () => ({
          sections: [
            { key: 'person', records: [{ id: personId, displayName: 'Jane Doe', primaryEmail: 'jane@example.com' }] },
          ],
          files: [{ attachmentId: 'att-1', fileName: 'contract.pdf' }],
        }),
      },
      customerAccountsPrivacyHandler: {
        exportSubject: async () => ({
          sections: [
            { key: 'portal_user', records: [{ id: portalUserId, email: 'jane@example.com' }] },
          ],
          files: [{ attachmentId: 'att-1', fileName: 'contract.pdf' }],
          related: [{ kind: 'customers:person', id: '00000000-0000-4000-8000-000000000099' }],
        }),
      },
    }

    const result = await executeSubjectExport(
      {
        runId: 'run-subject-1',
        scope: { tenantId, organizationId: null },
        subjectRequest: {
          subjects: [
            { kind: 'customers:person', id: personId, maskedLabel: 'J*** D**' },
            { kind: 'customer_accounts:user', id: portalUserId, maskedLabel: 'j***@e******.com' },
          ],
          identifiers: [{ kind: 'national_id', value: '90010112345' }],
        },
        includeFiles: true,
        partSizeBytes: 10 * 1024 * 1024,
        workspaceDir,
        registry,
      },
      {
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
        readAttachmentsByIds: async (_scope, ids) =>
          ids.map((id) => ({
            id,
            fileName: 'contract.pdf',
            mimeType: 'application/pdf',
            fileSize: 9,
            partitionCode: 'privateAttachments',
            entityId: 'customers:customer_entity',
            recordId: personId,
            openStream: async () => Readable.from(Buffer.from('PDF-BYTES')),
          })),
        onSeal: async (part) => {
          const copyPath = path.join(workspaceDir, `sealed-${part.seq}.zip`)
          await fs.copyFile(part.filePath, copyPath)
          sealedPaths.push(copyPath)
        },
      },
    )

    expect(result.status).toBe('completed')
    expect(result.totals.records).toBe(2)
    expect(result.totals.files).toBe(1) // deduped across both classes!
    expect(sealedPaths).toHaveLength(1)

    const entries = new Map(readZip(sealedPaths[0]).map((e) => [e.name, e.data]))
    expect(entries.has('subject.json')).toBe(true)
    expect(entries.has('index.json')).toBe(true)
    expect(entries.has('modules/customers/person.jsonl')).toBe(true)
    expect(entries.has('modules/customer_accounts/portal_user.jsonl')).toBe(true)
    expect(entries.get('files/att-1')?.toString('utf8')).toBe('PDF-BYTES')

    const subjectJsonText = entries.get('subject.json')!.toString('utf8')
    expect(subjectJsonText).not.toContain('90010112345')
    const subjectDoc = JSON.parse(subjectJsonText)
    expect(subjectDoc.status).toBe('complete')
    expect(subjectDoc.request.identifierKinds).toEqual(['national_id'])
    expect(subjectDoc.request.maskedIdentifiers).toEqual([{ kind: 'national_id', maskedValue: '9***45' }])
    expect(subjectDoc.notCovered).toEqual([{ moduleId: 'example', reason: 'no_privacy_declaration' }])
    expect(subjectDoc.related).toEqual([{ kind: 'customers:person', id: '00000000-0000-4000-8000-000000000099' }])
  })

  it('marks failing class as failed, names it in subject.json, continues others and ends incomplete', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const sealedPaths: string[] = []

    const handlers: Record<string, PrivacyHandler> = {
      customersPrivacyHandler: {
        exportSubject: async () => {
          throw new Error('boom')
        },
      },
      customerAccountsPrivacyHandler: {
        exportSubject: async () => ({
          sections: [{ key: 'portal_user', records: [{ id: portalUserId, email: 'jane@example.com' }] }],
        }),
      },
    }

    const result = await executeSubjectExport(
      {
        runId: 'run-subject-2',
        scope: { tenantId, organizationId: null },
        subjectRequest: {
          subjects: [
            { kind: 'customers:person', id: personId },
            { kind: 'customer_accounts:user', id: portalUserId },
          ],
        },
        includeFiles: false,
        partSizeBytes: 10 * 1024 * 1024,
        workspaceDir,
        registry,
      },
      {
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
        onSeal: async (part) => {
          const copyPath = path.join(workspaceDir, `sealed-fail-${part.seq}.zip`)
          await fs.copyFile(part.filePath, copyPath)
          sealedPaths.push(copyPath)
        },
      },
    )

    expect(result.status).toBe('incomplete')
    expect(result.totals.records).toBe(1)
    const entries = new Map(readZip(sealedPaths[0]).map((e) => [e.name, e.data]))
    const doc = JSON.parse(entries.get('subject.json')!.toString('utf8'))
    expect(doc.status).toBe('incomplete')
    expect(doc.classes.find((c: any) => c.classId === 'customers.people')).toMatchObject({
      status: 'failed',
      errorCode: 'handler_failed',
    })
    expect(doc.classes.find((c: any) => c.classId === 'customer_accounts.users')).toMatchObject({
      status: 'done',
    })
  })
})
