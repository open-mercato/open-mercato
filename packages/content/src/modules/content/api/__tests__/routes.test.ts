/** @jest-environment node */

import { LegalDocument, LegalDocumentDomain } from '../../data/entities'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const DOC_ID = '33333333-3333-4333-8333-333333333333'

const authState: {
  auth: { sub: string; tenantId: string | null; orgId: string | null; isSuperAdmin?: boolean } | null
} = {
  auth: { sub: 'user-1', tenantId: TENANT_A, orgId: null, isSuperAdmin: false },
}

const mockRunRouteMutationGuards = jest.fn(async () => ({
  ok: true as const,
  modifiedPayload: undefined,
  runAfterSuccess: jest.fn(async () => undefined),
}))

const mockEnforceLock = jest.fn(async () => undefined)
const mockContainerState: { container: { resolve: jest.Mock } } = {
  container: { resolve: jest.fn() },
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authState.auth),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainerState.container),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: (...args: unknown[]) => mockEnforceLock(...args),
}))

jest.mock('../../events', () => ({
  emitContentEvent: jest.fn(async () => undefined),
}))

import { GET as getCurrent } from '../legal-documents/current/route'
import { POST as publishDoc } from '../legal-documents/[id]/publish/route'
import { GET as getPublicAccess, PUT as putPublicAccess } from '../legal-documents/public-access/route'
import { GET as listDomains } from '../legal-document-domains/route'
import { LegalDocumentService } from '../../lib/service'

describe('content legal-document routes', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv }
    delete process.env.LEGAL_DOCUMENTS_DEFAULT_TENANT_ID
    authState.auth = { sub: 'user-1', tenantId: TENANT_A, orgId: null, isSuperAdmin: false }
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('GET /api/content/legal-documents/current never inherits instance rows and never returns sample', async () => {
    const instanceDoc = Object.assign(new LegalDocument(), {
      id: DOC_ID,
      tenantId: null,
      kind: 'terms',
      version: 1,
      status: 'published',
      locales: { en: { title: 'Instance Terms', markdown: 'Instance body' } },
      publishedLocales: { en: { title: 'Instance Terms', markdown: 'Instance body' } },
      contentHash: 'sha256:aaa',
      effectiveAt: new Date('2026-01-01T00:00:00.000Z'),
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    })
    const em = {
      fork() {
        return this
      },
      findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        if (where.effectiveAt && typeof where.effectiveAt === 'object' && '$gt' in where.effectiveAt) return null
        return where.tenantId === instanceDoc.tenantId && where.kind === 'terms' ? instanceDoc : null
      }),
    }
    const service = new LegalDocumentService(em as never, null)
    mockContainerState.container = {
      resolve: jest.fn((name: string) => {
        if (name === 'legalDocumentService') return service
        if (name === 'em') return em
        throw new Error('not found')
      }),
    }

    const res = await getCurrent(new Request('http://localhost/api/content/legal-documents/current?kinds=terms,privacy&locale=en'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ items: [] })
  })

  it('POST /api/content/legal-documents/[id]/publish invokes mutation guards and publishes draft', async () => {
    const draft = Object.assign(new LegalDocument(), {
      id: DOC_ID,
      tenantId: TENANT_A,
      kind: 'privacy',
      version: 1,
      status: 'draft',
      locales: { en: { title: 'Privacy', markdown: 'Body for {{controllerName}}' } },
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    })
    const em = {
      fork() {
        return this
      },
      findOne: jest.fn(async () => draft),
      flush: jest.fn(async () => undefined),
    }
    const service = new LegalDocumentService(em as never, mockContainerState.container)
    mockContainerState.container = {
      resolve: jest.fn((name: string) => {
        if (name === 'legalDocumentService') return service
        if (name === 'em') return em
        if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: false }) }
        throw new Error('not found')
      }),
    }

    const res = await publishDoc(
      new Request(`http://localhost/api/content/legal-documents/${DOC_ID}/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: DOC_ID }) },
    )
    expect(res.status).toBe(200)
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ resourceKind: 'content.legal_document', resourceId: DOC_ID, operation: 'update' }),
      }),
    )
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.status).toBe('published')
    expect(body.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('GET /api/content/legal-document-domains restricts tenant actors to their own tenant rows', async () => {
    const ownRow = Object.assign(new LegalDocumentDomain(), {
      id: DOC_ID,
      hostname: 'acme.example.com',
      tenantId: TENANT_A,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const em = {
      fork() {
        return this
      },
      findAndCount: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        expect(where.tenantId).toBe(TENANT_A)
        return [[ownRow], 1]
      }),
    }
    mockContainerState.container = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: false }) }
        throw new Error('not found')
      }),
    }

    const res = await listDomains(new Request(`http://localhost/api/content/legal-document-domains?tenantId=${TENANT_B}`))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.canManage).toBe(false)
    expect(body.items).toHaveLength(1)
    expect(body.items[0].tenantId).toBe(TENANT_A)
  })

  it('PUT /api/content/legal-documents/public-access blocks tenant actors (403), honors env override (409), and invalidates cache on write', async () => {
    const cacheDelete = jest.fn(async () => undefined)
    const configInvalidate = jest.fn(async () => undefined)
    let storedValue: { defaultTenantId: string | null } = { defaultTenantId: null }
    const moduleConfigService = {
      getRecord: jest.fn(async () => ({ value: storedValue, updatedAt: '2026-12-12T00:00:00.000Z' })),
      setValue: jest.fn(async (_m: string, _k: string, val: { defaultTenantId: string | null }) => {
        storedValue = val
        return { value: val, updatedAt: '2026-12-12T00:01:00.000Z' }
      }),
      invalidate: configInvalidate,
    }
    const em = {
      fork() {
        return this
      },
      getConnection: () => ({
        execute: jest.fn(async () => [{ id: TENANT_A }]),
      }),
    }
    mockContainerState.container = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'moduleConfigService') return moduleConfigService
        if (name === 'cache') return { delete: cacheDelete, deleteByTags: jest.fn(async () => 1) }
        if (name === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin: authState.auth?.isSuperAdmin === true }) }
        throw new Error('not found')
      }),
    }

    // Tenant actor -> 403
    const forbiddenRes = await putPublicAccess(
      new Request('http://localhost/api/content/legal-documents/public-access', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ defaultTenantId: TENANT_A }),
      }),
    )
    expect(forbiddenRes.status).toBe(403)

    // Superadmin -> 200 and invalidates both caches; read-after-write sees updated tenant
    authState.auth = { sub: 'super-1', tenantId: null, orgId: null, isSuperAdmin: true }
    const okRes = await putPublicAccess(
      new Request('http://localhost/api/content/legal-documents/public-access', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ defaultTenantId: TENANT_A }),
      }),
    )
    expect(okRes.status).toBe(200)
    expect(configInvalidate).toHaveBeenCalled()
    expect(cacheDelete).toHaveBeenCalled()

    const readAfter = await getPublicAccess(new Request('http://localhost/api/content/legal-documents/public-access'))
    expect(await readAfter.json()).toMatchObject({ defaultTenantId: TENANT_A, envOverride: false })

    // Env override -> reported by GET and write-protected (409) by PUT
    process.env.LEGAL_DOCUMENTS_DEFAULT_TENANT_ID = TENANT_B
    const envGet = await getPublicAccess(new Request('http://localhost/api/content/legal-documents/public-access'))
    expect(await envGet.json()).toMatchObject({ defaultTenantId: TENANT_B, envOverride: true })

    const envPut = await putPublicAccess(
      new Request('http://localhost/api/content/legal-documents/public-access', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ defaultTenantId: TENANT_A }),
      }),
    )
    expect(envPut.status).toBe(409)
  })
})
