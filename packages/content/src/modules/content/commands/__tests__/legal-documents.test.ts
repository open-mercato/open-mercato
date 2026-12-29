import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { LegalDocument, LegalDocumentDomain } from '../../data/entities'
import '../legal-documents'
import '../legal-document-domains'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const DOC_ID = '33333333-3333-4333-8333-333333333333'

describe('content legal-document commands', () => {
  it('refuses updating or deleting a published legal document with 409', async () => {
    const published = Object.assign(new LegalDocument(), {
      id: DOC_ID,
      tenantId: TENANT_A,
      kind: 'privacy',
      version: 1,
      status: 'published',
      locales: { en: { title: 'Privacy', markdown: 'Body' } },
      updatedAt: new Date(),
    })
    const em = {
      fork() {
        return this
      },
      findOne: jest.fn(async () => published),
      flush: jest.fn(),
    }
    const ctx = {
      auth: { sub: 'u1', tenantId: TENANT_A, orgId: null, isSuperAdmin: false },
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: false }) }
          throw new Error(`missing ${name}`)
        },
      },
    }

    const updateCmd = commandRegistry.get('content.legal_documents.update')!
    const deleteCmd = commandRegistry.get('content.legal_documents.delete')!

    await expect(
      updateCmd.execute({ id: DOC_ID, locales: { en: { title: 'Changed', markdown: 'Changed' } } }, ctx as never),
    ).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'content.legalDocuments.errors.publishedImmutable' }),
    })

    await expect(deleteCmd.execute({ id: DOC_ID }, ctx as never)).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'content.legalDocuments.errors.publishedImmutable' }),
    })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('enforces operator scope (403), platform-host refusal (422), and duplicate conflict (409) on domain bindings', async () => {
    const existingRows: LegalDocumentDomain[] = []
    const em = {
      fork() {
        return this
      },
      getConnection: () => ({
        execute: jest.fn(async () => [{ id: TENANT_A }]),
      }),
      findOne: jest.fn(async (_entity: unknown, where: { hostname?: string }) =>
        existingRows.find((r) => r.hostname === where.hostname) ?? null,
      ),
      create: jest.fn((_entity: unknown, data: { hostname: string; tenantId: string }) =>
        Object.assign(new LegalDocumentDomain(), {
          id: '55555555-5555-4555-8555-555555555555',
          hostname: data.hostname,
          tenantId: data.tenantId,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      ),
      persist: jest.fn((row: LegalDocumentDomain) => {
        existingRows.push(row)
      }),
      flush: jest.fn(async () => undefined),
    }

    const createCmd = commandRegistry.get('content.legal_document_domains.create')!

    const tenantCtx = {
      auth: { sub: 'u1', tenantId: TENANT_A, orgId: null, isSuperAdmin: false },
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: false }) }
          throw new Error(`missing ${name}`)
        },
      },
    }
    await expect(
      createCmd.execute({ hostname: 'legal.acme.example', tenantId: TENANT_A }, tenantCtx as never),
    ).rejects.toMatchObject({ status: 403 })

    const superCtx = {
      auth: { sub: 'super', tenantId: null, orgId: null, isSuperAdmin: true },
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: true }) }
          throw new Error(`missing ${name}`)
        },
      },
    }

    // Platform host refused with 422
    await expect(
      createCmd.execute({ hostname: 'openmercato.com', tenantId: TENANT_A }, superCtx as never),
    ).rejects.toMatchObject({ status: 422 })

    // Valid custom domain normalized and created
    const created = await createCmd.execute(
      { hostname: 'HTTPS://Legal.Acme.Example:443/', tenantId: TENANT_A },
      superCtx as never,
    )
    expect(created).toMatchObject({ hostname: 'legal.acme.example' })

    // Duplicate refused with 409
    await expect(
      createCmd.execute({ hostname: 'legal.acme.example', tenantId: TENANT_A }, superCtx as never),
    ).rejects.toMatchObject({ status: 409 })
  })
})
