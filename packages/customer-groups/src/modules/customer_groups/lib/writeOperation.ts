import type { CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'

export function attachCustomerGroupOperation(response: Response, logEntry: CommandUndoLogEntry | null | undefined): void {
  if (!logEntry?.undoToken || !logEntry.id || !logEntry.commandId) return
  response.headers.set('x-om-operation', serializeOperationMetadata({
    id: logEntry.id,
    undoToken: logEntry.undoToken,
    commandId: logEntry.commandId,
    actionLabel: logEntry.actionLabel ?? null,
    resourceKind: logEntry.resourceKind ?? null,
    resourceId: logEntry.resourceId ?? null,
    executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : logEntry.createdAt ?? new Date().toISOString(),
  }))
}
