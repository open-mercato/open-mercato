import type { EntityManager } from '@mikro-orm/postgresql'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

export const quoteConversionCommandId = 'sales.quotes.convert_to_order'
const pageSize = 50
const maxPages = 20

type DocumentScope = { tenantId: string; organizationId: string }

/**
 * Finds the audit entry of the quote conversion that created an order.
 *
 * `action_logs.command_id` is encrypted at rest when tenant data encryption is on, so an SQL
 * equality on it never matches. Filter on the plaintext columns, decrypt, and match the command
 * in memory. The conversion creates the order, so reading oldest first finds it on the first page.
 */
export async function findQuoteConversionLogId(
  em: EntityManager,
  scope: DocumentScope,
  orderId: string,
): Promise<string | null> {
  let after: { createdAt: Date; id: string } | null = null
  for (let page = 0; page < maxPages; page += 1) {
    const rows: ActionLog[] = await findWithDecryption(em, ActionLog, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      resourceKind: 'sales.order',
      resourceId: orderId,
      executionState: 'done',
      deletedAt: null,
      ...(after ? {
        $or: [
          { createdAt: { $gt: after.createdAt } },
          { createdAt: after.createdAt, id: { $gt: after.id } },
        ],
      } : {}),
    }, {
      fields: ['id', 'tenantId', 'organizationId', 'commandId', 'createdAt'],
      orderBy: { createdAt: 'asc', id: 'asc' },
      limit: pageSize,
    }, scope)
    const conversion = rows.find((row) => row.commandId === quoteConversionCommandId)
    if (conversion) return conversion.id
    const last = rows.at(-1)
    if (rows.length < pageSize || !last) return null
    after = { createdAt: last.createdAt, id: last.id }
  }
  return null
}
