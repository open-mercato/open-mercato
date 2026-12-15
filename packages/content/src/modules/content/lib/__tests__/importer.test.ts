import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LegalDocument, type LegalDocumentLocalesMap } from '../../data/entities'
import { LegalDocumentService } from '../service'
import { runImportLegalDocuments } from '../importer'

jest.mock('../../events', () => ({
  emitContentEvent: jest.fn(async () => undefined),
}))

describe('import-legal-documents CLI logic', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-legal-import-'))
    fs.writeFileSync(
      path.join(tmpDir, 'privacy.en.md'),
      '# Privacy Policy\n\nOperated by {{controllerName}} ({{controllerEmail}}).\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(tmpDir, 'privacy.pl.md'),
      '# Polityka prywatności\n\nOperator: {{controllerName}}.\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(tmpDir, 'terms.en.md'),
      '# Terms of Service\n\nTerms for {{controllerName}}.\n',
      'utf8',
    )
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function createHarness(identity: { name: string; email?: string } | null) {
    const docs: LegalDocument[] = []
    let idCounter = 0

    const em = {
      fork() {
        return this
      },
      findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>, opts?: { orderBy?: Record<string, string> }) => {
        let matches = docs.filter((d) => {
          if (where.id && d.id !== where.id) return false
          if ('tenantId' in where && (d.tenantId ?? null) !== (where.tenantId ?? null)) return false
          if (where.kind && d.kind !== where.kind) return false
          if (where.status && d.status !== where.status) return false
          if ('deletedAt' in where && where.deletedAt === null && d.deletedAt != null) return false
          return true
        })
        if (opts?.orderBy?.version === 'DESC') {
          matches = [...matches].sort((a, b) => b.version - a.version)
        }
        return matches[0] ?? null
      }),
      flush: jest.fn(async () => undefined),
    }

    const commandBus = {
      execute: jest.fn(async (_id: string, payload: { input: { kind: string; locales: LegalDocumentLocalesMap; tenantId?: string | null } }) => {
        const { kind, locales, tenantId = null } = payload.input
        const maxVersion = docs
          .filter((d) => (d.tenantId ?? null) === tenantId && d.kind === kind && !d.deletedAt)
          .reduce((max, d) => Math.max(max, d.version), 0)
        idCounter += 1
        const doc = Object.assign(new LegalDocument(), {
          id: `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`,
          tenantId,
          organizationId: null,
          kind,
          version: maxVersion + 1,
          status: 'draft' as const,
          locales,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        docs.push(doc)
        return { result: { id: doc.id, version: doc.version } }
      }),
    }

    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        if (name === 'legalDocumentService') return service
        if (name === 'legalEntityService') {
          return {
            resolve: async () => ({
              identity,
              source: identity ? 'instance' : 'none',
            }),
          }
        }
        throw new Error(`missing ${name}`)
      },
    }
    const service = new LegalDocumentService(em as never, container)
    return { docs, commandBus, container }
  }

  it('imports and publishes on first run, reports unchanged on second run, and increments version on change', async () => {
    const { docs, commandBus, container } = createHarness({ name: 'Acme Corp', email: 'legal@acme.test' })

    // Dry run writes nothing
    const dry = await runImportLegalDocuments(container, { dir: tmpDir, scope: 'instance', publish: true, dryRun: true })
    expect(dry.ok).toBe(true)
    expect(dry.results.map((r) => r.action)).toEqual(['dry_run_publish', 'dry_run_publish'])
    expect(commandBus.execute).not.toHaveBeenCalled()

    // First run creates + publishes collapsing all locales of privacy into 1 version
    const first = await runImportLegalDocuments(container, { dir: tmpDir, scope: 'instance', publish: true })
    expect(first.ok).toBe(true)
    expect(first.exitCode).toBe(0)
    expect(first.results).toHaveLength(2)
    expect(commandBus.execute).toHaveBeenCalledWith('content.legal_documents.create', expect.objectContaining({
      input: expect.objectContaining({ tenantId: null }),
      ctx: expect.objectContaining({ auth: null, tenantId: null }),
    }))
    expect(first.results.find((r) => r.kind === 'privacy')).toMatchObject({
      locales: ['en', 'pl'],
      action: 'published',
      version: 1,
    })
    const privacyV1 = docs.find((d) => d.kind === 'privacy' && d.version === 1)!
    expect(privacyV1.publishedLocales?.en.markdown).toContain('Acme Corp (legal@acme.test)')
    const v1Hash = privacyV1.contentHash

    // Immediate re-run writes nothing and reports unchanged
    commandBus.execute.mockClear()
    const second = await runImportLegalDocuments(container, { dir: tmpDir, scope: 'instance', publish: true })
    expect(second.ok).toBe(true)
    expect(second.results.every((r) => r.action === 'unchanged')).toBe(true)
    expect(commandBus.execute).not.toHaveBeenCalled()

    // Changing one markdown file creates version 2 while keeping v1 immutable
    fs.writeFileSync(
      path.join(tmpDir, 'privacy.en.md'),
      '# Privacy Policy\n\nUpdated policy for {{controllerName}}.\n',
      'utf8',
    )
    const third = await runImportLegalDocuments(container, { dir: tmpDir, scope: 'instance', publish: true })
    expect(third.ok).toBe(true)
    expect(third.results.find((r) => r.kind === 'privacy')).toMatchObject({ action: 'published', version: 2 })
    expect(third.results.find((r) => r.kind === 'terms')).toMatchObject({ action: 'unchanged', version: 1 })
    expect(privacyV1.contentHash).toBe(v1Hash)
  })

  it('refuses --publish when no identity is configured, leaving drafts only, unless --allow-unconfigured-identity is passed', async () => {
    const { docs, container } = createHarness(null)

    const refused = await runImportLegalDocuments(container, { dir: tmpDir, scope: 'instance', publish: true })
    expect(refused.ok).toBe(false)
    expect(refused.exitCode).toBe(1)
    expect(refused.hint).toContain('set-legal-entity')
    expect(docs.every((d) => d.status === 'draft')).toBe(true)

    const allowed = await runImportLegalDocuments(container, {
      dir: tmpDir,
      scope: 'instance',
      publish: true,
      allowUnconfiguredIdentity: true,
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.exitCode).toBe(0)
    expect(docs.some((d) => d.status === 'published')).toBe(true)
  })
})
