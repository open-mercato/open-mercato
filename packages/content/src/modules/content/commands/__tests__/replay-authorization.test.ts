/** @jest-environment node */
import { commandRegistry, type CommandReplayAuthorizationArgs, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { LegalDocument, LegalDocumentDomain } from '../../data/entities'
import '../legal-documents'
import '../legal-document-domains'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const DOMAIN_ID = '44444444-4444-4444-8444-444444444444'
const DOC_ID = '55555555-5555-4555-8555-555555555555'

type ActorKind =
  | 'tenantAdmin'
  | 'orgRestrictedAdmin'
  | 'spoofedSuperadminRole'
  | 'revokedSuperadmin'
  | 'otherTenantAdmin'
  | 'superadminWithTenant'
  | 'superadminGlobal'
  | 'unauthenticated'

function makeActorAuth(kind: ActorKind) {
  switch (kind) {
    case 'tenantAdmin':
      return { sub: 'tenant-admin-a', tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false, roles: ['admin'] }
    case 'orgRestrictedAdmin':
      return { sub: 'org-restricted-admin', tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false, roles: ['admin'] }
    case 'spoofedSuperadminRole':
      return { sub: 'spoofed-admin', tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: false, roles: ['superadmin'] }
    case 'revokedSuperadmin':
      return { sub: 'revoked-superadmin', tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true, roles: ['superadmin'] }
    case 'otherTenantAdmin':
      return { sub: 'tenant-admin-b', tenantId: TENANT_B, orgId: null, isSuperAdmin: false, roles: ['admin'] }
    case 'superadminWithTenant':
      return { sub: 'superadmin', tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true, roles: ['superadmin'] }
    case 'superadminGlobal':
      return { sub: 'superadmin', tenantId: null, orgId: null, isSuperAdmin: true, roles: ['superadmin'] }
    case 'unauthenticated':
      return null
  }
}

function makeEm(row: unknown) {
  const em: Record<string, unknown> = {
    fork: jest.fn(),
    findOne: jest.fn(async () => row),
    flush: jest.fn(async () => undefined),
    persist: jest.fn(),
    create: jest.fn(),
    remove: jest.fn(),
  }
  ;(em.fork as jest.Mock).mockReturnValue(em)
  return em
}

function makeCtx(actor: ActorKind, em: Record<string, unknown>): CommandRuntimeContext {
  const auth = makeActorAuth(actor)
  const liveIsSuperAdmin = actor === 'superadminWithTenant' || actor === 'superadminGlobal'
  const unrestrictedTenantWrite = actor !== 'orgRestrictedAdmin' && actor !== 'unauthenticated'
  return {
    auth,
    selectedOrganizationId: auth?.orgId ?? null,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') {
          return {
            loadAcl: async () => ({ isSuperAdmin: liveIsSuperAdmin }),
            resolveFeatureOrganizationAccess: async () => ({
              unrestricted: unrestrictedTenantWrite,
              filterOrganizationIds: () => (unrestrictedTenantWrite ? [] : [ORG_A]),
            }),
          }
        }
        throw new Error(`missing ${name}`)
      },
    },
  } as unknown as CommandRuntimeContext
}

function domainLogEntry(kind: 'create' | 'update' | 'delete') {
  const snap = { id: DOMAIN_ID, hostname: 'legal.acme.example', tenantId: TENANT_A }
  const undo = kind === 'create'
    ? { after: snap }
    : kind === 'update'
      ? { before: snap, after: { ...snap, hostname: 'legal-v2.acme.example' } }
      : { before: snap }
  return {
    resourceId: DOMAIN_ID,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    commandPayload: {
      __redoInput: kind === 'delete' ? { id: DOMAIN_ID } : { id: DOMAIN_ID, hostname: snap.hostname, tenantId: TENANT_A },
      undo,
    },
    snapshotBefore: 'before' in undo ? undo.before : null,
    snapshotAfter: 'after' in undo ? undo.after : null,
  }
}

function legalDocLogEntry(kind: 'create' | 'update' | 'delete', targetTenantId: string | null) {
  const snap = {
    id: DOC_ID,
    tenantId: targetTenantId,
    organizationId: null,
    kind: 'privacy',
    version: 1,
    status: 'draft' as const,
    locales: { en: { title: 'Privacy', markdown: 'Body' } },
    effectiveAt: null,
  }
  const undo = kind === 'create'
    ? { after: snap }
    : kind === 'update'
      ? { before: snap, after: { ...snap, locales: { en: { title: 'Updated', markdown: 'Updated' } } } }
      : { before: snap }
  return {
    resourceId: DOC_ID,
    // Simulates CommandBus filling missing tenant/org from the operator's selected org (#13903)
    tenantId: TENANT_A,
    organizationId: ORG_A,
    commandPayload: {
      __redoInput: kind === 'create'
        ? { kind: 'privacy', locales: snap.locales, scope: targetTenantId === null ? 'instance' : 'tenant' }
        : kind === 'update'
          ? { id: DOC_ID, locales: snap.locales, scope: targetTenantId === null ? 'instance' : 'tenant' }
          : { id: DOC_ID, scope: targetTenantId === null ? 'instance' : 'tenant' },
      undo,
    },
    snapshotBefore: 'before' in undo ? undo.before : null,
    snapshotAfter: 'after' in undo ? undo.after : null,
  }
}

const domainCases = [
  { commandId: 'content.legal_document_domains.create', kind: 'create' as const },
  { commandId: 'content.legal_document_domains.update', kind: 'update' as const },
  { commandId: 'content.legal_document_domains.delete', kind: 'delete' as const },
]

const documentCases = [
  { commandId: 'content.legal_documents.create', kind: 'create' as const },
  { commandId: 'content.legal_documents.update', kind: 'update' as const },
  { commandId: 'content.legal_documents.delete', kind: 'delete' as const },
]

const operations = ['undo', 'redo'] as const

describe('content command replay authorization (issue #13903)', () => {
  describe.each(domainCases)('$commandId', ({ commandId, kind }) => {
    it.each(operations)('rejects tenant admin with 403 on %s via authorizeReplay', async (operation) => {
      const handler = commandRegistry.get(commandId)!
      expect(handler?.authorizeReplay).toBeDefined()

      const liveRow = Object.assign(new LegalDocumentDomain(), {
        id: DOMAIN_ID,
        hostname: 'legal.acme.example',
        tenantId: TENANT_A,
        deletedAt: kind === 'delete' ? new Date() : null,
      })
      const em = makeEm(liveRow)
      const ctx = makeCtx('tenantAdmin', em)
      const logEntry = domainLogEntry(kind)

      await expect(
        handler.authorizeReplay!({
          operation,
          input: logEntry.commandPayload.__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('rejects tenant admin with 403 on direct undo invocation and never mutates', async () => {
      const handler = commandRegistry.get(commandId)!
      const liveRow = Object.assign(new LegalDocumentDomain(), {
        id: DOMAIN_ID,
        hostname: 'legal.acme.example',
        tenantId: TENANT_A,
        deletedAt: kind === 'delete' ? new Date() : null,
      })
      const em = makeEm(liveRow)
      const ctx = makeCtx('tenantAdmin', em)
      const logEntry = domainLogEntry(kind)

      await expect(
        handler.undo!({ input: logEntry.commandPayload.__redoInput, ctx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.flush).not.toHaveBeenCalled()
    })

    it.each([
      { actor: 'superadminWithTenant' as const, operation: 'undo' as const },
      { actor: 'superadminWithTenant' as const, operation: 'redo' as const },
      { actor: 'superadminGlobal' as const, operation: 'undo' as const },
      { actor: 'superadminGlobal' as const, operation: 'redo' as const },
    ])('allows $actor on $operation', async ({ actor, operation }) => {
      const handler = commandRegistry.get(commandId)!
      const em = makeEm(null)
      const ctx = makeCtx(actor, em)
      const logEntry = domainLogEntry(kind)

      await expect(
        handler.authorizeReplay!({
          operation,
          input: logEntry.commandPayload.__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).resolves.toBeUndefined()
    })
  })

  describe.each(documentCases)('$commandId', ({ commandId, kind }) => {
    it.each(operations)('rejects tenant admin with 403 on %s of an instance-scoped document (even with backfilled logEntry.tenantId)', async (operation) => {
      const handler = commandRegistry.get(commandId)!
      expect(handler?.authorizeReplay).toBeDefined()

      const liveRow = Object.assign(new LegalDocument(), {
        id: DOC_ID,
        tenantId: null,
        kind: 'privacy',
        version: 1,
        status: 'draft',
        locales: { en: { title: 'Privacy', markdown: 'Body' } },
        deletedAt: kind === 'delete' ? new Date() : null,
      })
      const em = makeEm(liveRow)
      const ctx = makeCtx('tenantAdmin', em)
      const logEntry = legalDocLogEntry(kind, null)

      await expect(
        handler.authorizeReplay!({
          operation,
          input: logEntry.commandPayload.__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('rejects tenant admin with 403 on redo even when redo input omits explicit scope', async () => {
      const handler = commandRegistry.get(commandId)!
      const liveRow = Object.assign(new LegalDocument(), {
        id: DOC_ID,
        tenantId: null,
        kind: 'privacy',
        version: 1,
        status: 'draft',
        locales: { en: { title: 'Privacy', markdown: 'Body' } },
      })
      const em = makeEm(liveRow)
      const ctx = makeCtx('tenantAdmin', em)
      const logEntry = legalDocLogEntry(kind, null)

      await expect(
        handler.authorizeReplay!({
          operation: 'redo',
          input: { id: DOC_ID },
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('rejects tenant admin with 403 on direct undo of an instance-scoped document', async () => {
      const handler = commandRegistry.get(commandId)!
      const liveRow = Object.assign(new LegalDocument(), {
        id: DOC_ID,
        tenantId: null,
        kind: 'privacy',
        version: 1,
        status: 'draft',
        locales: { en: { title: 'Privacy', markdown: 'Body' } },
        deletedAt: kind === 'delete' ? new Date() : null,
      })
      const em = makeEm(liveRow)
      const ctx = makeCtx('tenantAdmin', em)
      const logEntry = legalDocLogEntry(kind, null)

      await expect(
        handler.undo!({ input: logEntry.commandPayload.__redoInput, ctx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.flush).not.toHaveBeenCalled()
    })

    it.each(operations)('rejects cross-tenant admin with 403 on %s of another tenant document', async (operation) => {
      const handler = commandRegistry.get(commandId)!
      const liveRow = Object.assign(new LegalDocument(), {
        id: DOC_ID,
        tenantId: TENANT_A,
        kind: 'privacy',
        version: 1,
        status: 'draft',
        locales: { en: { title: 'Privacy', markdown: 'Body' } },
      })
      const em = makeEm(liveRow)
      const ctx = makeCtx('otherTenantAdmin', em)
      const logEntry = legalDocLogEntry(kind, TENANT_A)

      await expect(
        handler.authorizeReplay!({
          operation,
          input: logEntry.commandPayload.__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })
    })

    it.each([
      { actor: 'superadminWithTenant' as const, targetTenantId: null, operation: 'undo' as const },
      { actor: 'superadminWithTenant' as const, targetTenantId: null, operation: 'redo' as const },
      { actor: 'superadminGlobal' as const, targetTenantId: null, operation: 'undo' as const },
      { actor: 'superadminGlobal' as const, targetTenantId: null, operation: 'redo' as const },
      { actor: 'tenantAdmin' as const, targetTenantId: TENANT_A, operation: 'undo' as const },
      { actor: 'tenantAdmin' as const, targetTenantId: TENANT_A, operation: 'redo' as const },
    ])('allows $actor on $operation when targetTenantId=$targetTenantId', async ({ actor, targetTenantId, operation }) => {
      const handler = commandRegistry.get(commandId)!
      const liveRow = Object.assign(new LegalDocument(), {
        id: DOC_ID,
        tenantId: targetTenantId,
        kind: 'privacy',
        version: 1,
        status: 'draft',
        locales: { en: { title: 'Privacy', markdown: 'Body' } },
      })
      const em = makeEm(liveRow)
      const ctx = makeCtx(actor, em)
      const logEntry = legalDocLogEntry(kind, targetTenantId)

      await expect(
        handler.authorizeReplay!({
          operation,
          input: logEntry.commandPayload.__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).resolves.toBeUndefined()
    })

    it('reuses ctx.transactionalEm without calling em.fork during authorizeReplay', async () => {
      const handler = commandRegistry.get(commandId)!
      const liveRow = Object.assign(new LegalDocument(), {
        id: DOC_ID,
        tenantId: TENANT_A,
        kind: 'privacy',
        version: 1,
        status: 'draft',
        locales: { en: { title: 'Privacy', markdown: 'Body' } },
      })
      const baseEm = makeEm(null)
      const txEm = makeEm(liveRow)
      const ctx = makeCtx('tenantAdmin', baseEm)
      ctx.transactionalEm = txEm as unknown as NonNullable<CommandRuntimeContext['transactionalEm']>
      const logEntry = legalDocLogEntry(kind, TENANT_A)

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: logEntry.commandPayload.__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).resolves.toBeUndefined()
      expect(txEm.findOne).toHaveBeenCalled()
      expect(baseEm.fork).not.toHaveBeenCalled()
    })

    it('rejects spoofed superadmin role name (403) and unauthenticated caller (401) on instance-scoped replay', async () => {
      const handler = commandRegistry.get(commandId)!
      const liveRow = Object.assign(new LegalDocument(), {
        id: DOC_ID,
        tenantId: null,
        kind: 'privacy',
        version: 1,
        status: 'draft',
        locales: { en: { title: 'Privacy', markdown: 'Body' } },
      })
      const em = makeEm(liveRow)
      const logEntry = legalDocLogEntry(kind, null)

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: logEntry.commandPayload.__redoInput,
          ctx: makeCtx('spoofedSuperadminRole', em),
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: logEntry.commandPayload.__redoInput,
          ctx: makeCtx('unauthenticated', em),
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 401 })

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: logEntry.commandPayload.__redoInput,
          ctx: makeCtx('revokedSuperadmin', em),
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })
    })

    it.each(operations)('rejects org-restricted admin with 403 on %s of a tenant-scoped document', async (operation) => {
      const handler = commandRegistry.get(commandId)!
      const liveRow = Object.assign(new LegalDocument(), {
        id: DOC_ID,
        tenantId: TENANT_A,
        kind: 'privacy',
        version: 1,
        status: 'draft',
        locales: { en: { title: 'Privacy', markdown: 'Body' } },
      })
      const em = makeEm(liveRow)
      const ctx = makeCtx('orgRestrictedAdmin', em)
      const logEntry = legalDocLogEntry(kind, TENANT_A)

      await expect(
        handler.authorizeReplay!({
          operation,
          input: logEntry.commandPayload.__redoInput,
          ctx,
          logEntry,
        } as CommandReplayAuthorizationArgs<unknown>),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('evaluateCommandReplayAuthorization resolves instance-scoped document tenantId: null and denies tenant admin in preview and enforce', async () => {
      const { evaluateCommandReplayAuthorization, resolveEffectiveReplayScope } = await import('@open-mercato/shared/lib/commands')
      const handler = commandRegistry.get(commandId)!
      const liveRow = Object.assign(new LegalDocument(), {
        id: DOC_ID,
        tenantId: null,
        kind: 'privacy',
        version: 1,
        status: 'draft',
        locales: { en: { title: 'Privacy', markdown: 'Body' } },
      })
      const em = makeEm(liveRow)
      const logEntry = {
        ...legalDocLogEntry(kind, null),
        tenantId: TENANT_A,
      }
      const tenantAdminCtx = makeCtx('tenantAdmin', em)

      const resolved = await resolveEffectiveReplayScope({
        policy: handler.replayAuthorization,
        operation: 'undo',
        ctx: tenantAdminCtx,
        logEntry,
        em,
      })
      expect(resolved.tenantId).toBeNull()
      expect(resolved.isTenantWide).toBe(true)

      const enforceRes = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry,
        ctx: tenantAdminCtx,
        em,
      })
      expect(enforceRes.allowed).toBe(false)
    })
  })
})
