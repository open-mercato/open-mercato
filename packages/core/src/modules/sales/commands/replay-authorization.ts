import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

// Notes and addresses share commands across document families. Their historical
// snapshots, rather than a guessed API entry point, identify the affected grants.
const manageFeatures: Record<string, string> = {
  order: 'sales.orders.manage',
  quote: 'sales.quotes.manage',
  invoice: 'sales.invoices.manage',
  credit_memo: 'sales.credit_memos.manage',
}

export async function authorizeDocumentReplay(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
  kinds: Array<string | null | undefined>,
): Promise<void> {
  const knownKinds = kinds.filter((kind): kind is string => kind != null)
  if (!ctx.auth?.sub || !knownKinds.length || knownKinds.some((kind) => !Object.hasOwn(manageFeatures, kind))) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }
  const requiredFeatures = [...new Set(knownKinds.map((kind) => manageFeatures[kind]))]
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  const allowed = await rbac.userHasAllFeatures(ctx.auth.sub, requiredFeatures, {
    tenantId: logEntry.tenantId ?? ctx.auth.tenantId ?? null,
    organizationId: logEntry.organizationId !== undefined
      ? logEntry.organizationId
      : ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
  })
  if (!allowed) throw new CrudHttpError(403, { error: 'Forbidden', requiredFeatures })
}
