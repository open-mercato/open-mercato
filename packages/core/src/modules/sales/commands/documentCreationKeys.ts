import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { SalesDocumentCreationKey } from '../data/entities'
import { ensureOrganizationScope, ensureTenantScope } from './shared'
import {
  documentCreationKeyRetireSchema,
  type DocumentCreationKeyRetireInput,
} from '../data/validators'
import {
  documentCreationKeyConflictError,
  findDocumentCreationKey,
  isDocumentCreationKeyViolation,
} from '../lib/documentCreationKeys'

export type DocumentCreationKeyRetireResult = { retired: true } | { retired: false; documentId: string }

/**
 * Retires a document creation key so no create or restoration with it can commit afterwards.
 * Runs in its own transactions (never a caller's) and answers only after commit: `{ retired: true }`
 * when no live document holds the key, `{ retired: false, documentId }` when one does.
 */
const retireDocumentCreationKeyCommand: CommandHandler<DocumentCreationKeyRetireInput, DocumentCreationKeyRetireResult> = {
  id: 'sales.documents.retire_creation_key',
  async execute(rawInput, ctx) {
    const parsed = documentCreationKeyRetireSchema.safeParse(rawInput ?? {})
    if (!parsed.success) {
      throw new Error('[internal] sales.documents.retire_creation_key requires tenantId, organizationId, creationKey and documentKind')
    }
    const input = parsed.data
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    ensureTenantScope(ctx, scope.tenantId)
    ensureOrganizationScope(ctx, scope.organizationId)
    const root = ctx.container.resolve('em') as EntityManager
    try {
      await root.fork().transactional(async (tx) => {
        tx.persist(
          tx.create(SalesDocumentCreationKey, {
            ...scope,
            creationKey: input.creationKey,
            documentKind: input.documentKind,
            documentId: null,
            state: 'retired',
          }),
        )
        await tx.flush()
      })
      return { retired: true }
    } catch (err) {
      if (!isDocumentCreationKeyViolation(err)) throw err
    }
    return root.fork().transactional(async (tx): Promise<DocumentCreationKeyRetireResult> => {
      const entry = await findDocumentCreationKey(
        tx,
        { ...scope, creationKey: input.creationKey },
        { lockMode: LockMode.PESSIMISTIC_WRITE, disableIdentityMap: true },
      )
      if (!entry) throw new Error('[internal] sales.documents.retire_creation_key lost the ledger row it conflicted with')
      if (entry.documentKind !== input.documentKind) throw await documentCreationKeyConflictError(scope)
      if (entry.state === 'created' && entry.documentId) return { retired: false, documentId: entry.documentId }
      if (entry.state !== 'retired') {
        await tx.nativeUpdate(
          SalesDocumentCreationKey,
          { id: entry.id, tenantId: scope.tenantId, organizationId: scope.organizationId, state: entry.state },
          { state: 'retired', updatedAt: new Date() },
        )
      }
      return { retired: true }
    })
  },
}

registerCommand(retireDocumentCreationKeyCommand)

export default retireDocumentCreationKeyCommand
