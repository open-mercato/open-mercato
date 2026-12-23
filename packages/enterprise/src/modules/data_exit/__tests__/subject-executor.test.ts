import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { PrivacyHandler } from '@open-mercato/shared/modules/privacy'
import type { ExecutorCheckpoint } from '../lib/runExecutor'
import { buildSubjectPlanItems, executeSubjectExport, type SubjectExportDocument } from '../lib/subjectExecutor'
import { estimateSubjects } from '../lib/subjectEstimator'
import {
  assertKnownSubjectKinds,
  buildSubjectPrivacyRegistry,
  getCanonicalSubjectKinds,
  type SubjectPrivacyRegistry,
} from '../lib/subjectRegistry'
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

  it('preserves the sealed files and related subjects when a completed class is skipped on restart', async () => {
    const related = { kind: 'customers:person', id: '00000000-0000-4000-8000-000000000099' }
    const file = Buffer.alloc(4096, 65)
    const handlers: Record<string, PrivacyHandler> = {
      customerAccountsPrivacyHandler: {
        exportSubject: jest.fn(async () => ({
          sections: [{ key: 'portal_user', records: [{ id: portalUserId }] }],
          files: [{ attachmentId: 'att-resume', fileName: 'resume.pdf' }],
          related: [related],
        })),
      },
      customersPrivacyHandler: {
        exportSubject: async () => ({
          sections: [{ key: 'person', records: [{ id: personId, notes: 'a'.repeat(8192) }] }],
        }),
      },
    }
    const input = {
      runId: 'run-subject-resume',
      scope: { tenantId, organizationId: null },
      subjectRequest: {
        subjects: [
          { kind: 'customers:person', id: personId },
          { kind: 'customer_accounts:user', id: portalUserId },
        ],
      },
      includeFiles: true,
      partSizeBytes: 6400,
      workspaceDir,
      registry: buildSubjectPrivacyRegistry(modules),
    }
    const checkpoints: ExecutorCheckpoint[] = []
    const onSeal = async (part: { filePath: string; seq: number }, checkpoint: ExecutorCheckpoint) => {
      await fs.copyFile(part.filePath, path.join(workspaceDir, `saved-${part.seq}.zip`))
      checkpoints.push(checkpoint)
    }
    const deps = {
      resolveHandler: (dataClass: { handler: string }) => handlers[dataClass.handler] ?? null,
      readAttachmentsByIds: async () => [{
        id: 'att-resume',
        fileName: 'resume.pdf',
        mimeType: 'application/pdf',
        fileSize: file.length,
        partitionCode: 'privateAttachments',
        entityId: 'customer_accounts:customer_user',
        recordId: portalUserId,
        openStream: async () => Readable.from([file]),
      }],
      onSeal,
    }
    await expect(executeSubjectExport(input, {
      ...deps,
      onProgress: async (progress) => {
        if (progress.partsSealed > 0) throw new Error('simulated restart')
      },
    })).rejects.toThrow('simulated restart')

    expect(checkpoints).toHaveLength(1)
    const { subjectRequest, ...resume } = checkpoints[0]
    expect(subjectRequest).toBeDefined()
    expect(resume.items[0].status).toBe('done')
    const firstPart = new Map(readZip(path.join(workspaceDir, 'saved-1.zip')).map((entry) => [entry.name, entry.data]))
    expect(firstPart.get('files/att-resume')).toEqual(file)
    expect(firstPart.has('modules/customer_accounts/portal_user.jsonl')).toBe(true)

    const result = await executeSubjectExport({ ...input, subjectRequest: subjectRequest!, resume }, deps)
    expect(handlers.customerAccountsPrivacyHandler.exportSubject).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('completed')
    expect(result.totals).toMatchObject({ records: 2, files: 1, parts: 2 })
    const finalPart = new Map(readZip(path.join(workspaceDir, 'saved-2.zip')).map((entry) => [entry.name, entry.data]))
    expect(finalPart.has('modules/customers/person.jsonl')).toBe(true)
    expect(finalPart.has('files/att-resume')).toBe(false)
    const document: SubjectExportDocument = JSON.parse(finalPart.get('subject.json')!.toString('utf8'))
    expect(document.files.ok).toEqual([{ attachmentId: 'att-resume', fileName: 'resume.pdf', path: 'files/att-resume' }])
    expect(document.related).toEqual([related])
    const index = JSON.parse(finalPart.get('index.json')!.toString('utf8'))
    expect(index.parts).toMatchObject([
      { seq: 1, file: 'part-0001.zip', sha256: resume.parts[0].sha256 },
      { seq: 2, file: 'part-0002.zip', final: true },
    ])
  })

  it.each([
    ['handler_failed', { exportSubject: async () => { throw new Error('boom') } }],
    ['handler_unavailable', null],
  ] as const)('reports %s in subject.json and still exports other classes', async (errorCode, customerHandler) => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const sealedPaths: string[] = []

    const handlers: Record<string, PrivacyHandler | null> = {
      customersPrivacyHandler: customerHandler,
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
    const doc: SubjectExportDocument = JSON.parse(entries.get('subject.json')!.toString('utf8'))
    expect(doc.status).toBe('incomplete')
    expect(doc.classes.find((entry) => entry.classId === 'customers.people')).toMatchObject({
      status: 'failed',
      errorCode,
    })
    expect(doc.classes.find((entry) => entry.classId === 'customer_accounts.users')).toMatchObject({
      status: 'done',
    })
    if (errorCode === 'handler_unavailable') {
      expect(doc.notCovered).toContainEqual({ moduleId: 'customers', reason: errorCode })
    }
  })

  it('encrypts the subject export archive with AES-256 when archivePassword is provided and never writes the password inside', async () => {
    const password = 'Subject-Export-Secret-2026!'
    const registry = buildSubjectPrivacyRegistry(modules)
    const handlers: Record<string, PrivacyHandler> = {
      customersPrivacyHandler: {
        async exportSubject() {
          return {
            sections: [
              {
                key: 'person',
                records: [{ id: personId, displayName: 'Anna Nowak', primaryEmail: 'anna@example.com' }],
              },
            ],
          }
        },
      },
      customerAccountsPrivacyHandler: {
        async exportSubject() {
          return { sections: [] }
        },
      },
    }

    const sealedPaths: string[] = []
    const result = await executeSubjectExport(
      {
        runId: 'run-encrypted-subject-1',
        scope: { tenantId, organizationId: null },
        subjectRequest: {
          subjects: [{ kind: 'customers:person', id: personId, maskedLabel: 'A*** N****' }],
          identifiers: [{ kind: 'email', value: 'anna@example.com' }],
        },
        includeFiles: false,
        partSizeBytes: 10 * 1024 * 1024,
        workspaceDir,
        registry,
        archivePassword: password,
      },
      {
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
        onSeal: async (part) => {
          const copyPath = path.join(workspaceDir, `sealed-enc-${part.seq}.zip`)
          await fs.copyFile(part.filePath, copyPath)
          sealedPaths.push(copyPath)
        },
      },
    )

    expect(result.status).toBe('completed')
    expect(sealedPaths).toHaveLength(1)

    const rawArchive = await fs.readFile(sealedPaths[0], 'latin1')
    expect(rawArchive).not.toContain('anna@example.com')
    expect(rawArchive).not.toContain(password)

    expect(() => readZip(sealedPaths[0])).toThrow(/Password required/)
    expect(() => readZip(sealedPaths[0], { password: 'wrong-password-123' })).toThrow(/Wrong password/)

    const decrypted = readZip(sealedPaths[0], { password })
    expect(decrypted.every((entry) => entry.encrypted)).toBe(true)
    const entryMap = new Map(decrypted.map((entry) => [entry.name, entry.data.toString('utf8')]))
    expect(entryMap.get('README.txt')).toContain('AES-256 (WinZip AE-2, password-protected)')
    expect(entryMap.get('modules/customers/person.jsonl')).toContain('anna@example.com')
    expect(entryMap.get('subject.json')).not.toContain(password)
    expect(entryMap.get('README.txt')).not.toContain(password)
  })

  it('skips unknown subject kinds in buildSubjectPlanItems and estimateSubjects even for wildcard dataClasses', async () => {
    const registryWithWildcard = buildSubjectPrivacyRegistry([
      ...modules,
      {
        id: 'attachments',
        privacy: {
          dataClasses: [
            {
              id: 'attachments.files',
              subjectKinds: [],
              tables: ['attachments'],
              handler: 'attachmentsPrivacyHandler',
              eraseMode: 'delete' as const,
              capabilities: ['export' as const],
            },
          ],
        },
      },
    ])

    const forgedSubject = { kind: 'sales:sales_order', id: '00000000-0000-4000-8000-000000000999' }
    const planItems = buildSubjectPlanItems(registryWithWildcard, [forgedSubject])
    expect(planItems).toEqual([])

    const attachmentCountSpy = jest.fn(async () => ({ sections: [{ key: 'attachments', records: 5 }], files: 5 }))
    const estimate = await estimateSubjects(
      {
        container: {} as any,
        registry: registryWithWildcard,
        resolveHandler: () => ({ countSubject: attachmentCountSpy, exportSubject: async () => ({ sections: [] }) }),
      },
      {
        scope: { tenantId },
        subjects: [forgedSubject],
      },
    )
    expect(estimate.classes).toEqual([])
    expect(attachmentCountSpy).not.toHaveBeenCalled()
  })

  it('derives canonical subject kinds from classes when legacy callers omit SubjectPrivacyRegistry.subjectKinds', async () => {
    const built = buildSubjectPrivacyRegistry(modules)
    const legacyRegistry: SubjectPrivacyRegistry = {
      declarations: built.declarations,
      classes: built.classes,
      identifierKinds: built.identifierKinds,
      normalizeModes: built.normalizeModes,
      notCovered: built.notCovered,
    }

    expect(Array.from(getCanonicalSubjectKinds(legacyRegistry)).sort()).toEqual([
      'customer_accounts:user',
      'customers:person',
    ])

    const validSubject = { kind: 'customers:person', id: personId }
    const forgedSubject = { kind: 'sales:sales_order', id: '00000000-0000-4000-8000-000000000999' }
    expect(() => assertKnownSubjectKinds(legacyRegistry, [validSubject])).not.toThrow()
    expect(() => assertKnownSubjectKinds(legacyRegistry, [forgedSubject])).toThrow(/Unknown subject kind/)

    const planItems = buildSubjectPlanItems(legacyRegistry, [validSubject, forgedSubject])
    expect(planItems).toHaveLength(1)
    expect(planItems[0].dataClass.id).toBe('customers.people')
    expect(planItems[0].subjects).toEqual([validSubject])

    const countSpy = jest.fn(async () => ({ sections: [{ key: 'person', records: 1 }], files: 0 }))
    const estimate = await estimateSubjects(
      {
        container: {} as any,
        registry: legacyRegistry,
        resolveHandler: (dc) =>
          dc.handler === 'customersPrivacyHandler'
            ? { countSubject: countSpy, exportSubject: async () => ({ sections: [] }) }
            : null,
      },
      {
        scope: { tenantId },
        subjects: [validSubject, forgedSubject],
      },
    )
    expect(estimate.classes).toHaveLength(1)
    expect(estimate.classes[0].classId).toBe('customers.people')
    expect(countSpy).toHaveBeenCalledTimes(1)
  })
})
