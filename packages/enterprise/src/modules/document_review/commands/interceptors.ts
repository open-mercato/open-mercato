import type {
  CommandInterceptor,
  CommandInterceptorContext,
  CommandInterceptorUndoContext,
} from '@open-mercato/shared/lib/commands/command-interceptor'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { buildArchivedUndoGuard } from '@open-mercato/documents/modules/documents/commands/interceptors'
import { emitDocumentReviewEvent } from '../events'
import type {
  DocumentReviewEventProjection,
  DocumentReviewProjectedCommandResult,
  DocumentReviewProjectionUndoPayload,
} from './projection-types'

const logger = createLogger('document_review').child({ component: 'command-projections' })

const FINDING_COMMAND_IDS = [
  'document_review.finding.ingest',
  'document_review.finding.apply',
  'document_review.finding.keep',
  'document_review.finding.reopen',
] as const

function readResultProjections(result: unknown): DocumentReviewEventProjection[] {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return []
  const projections = (result as DocumentReviewProjectedCommandResult).projections
  return Array.isArray(projections) ? projections : []
}

async function emitProjections(
  projections: readonly DocumentReviewEventProjection[],
  context: CommandInterceptorContext,
  options: { overrideActor?: boolean } = {},
): Promise<void> {
  const currentActorUserId = context.auth?.userId ?? context.auth?.sub ?? null
  for (const projection of projections) {
    const payload = {
      ...projection.payload,
      ...(currentActorUserId && (options.overrideActor || !('userId' in projection.payload))
        ? { userId: currentActorUserId }
        : {}),
    }
    try {
      await emitDocumentReviewEvent(projection.eventId, payload, {
        tenantId: projection.tenantId,
        organizationId: projection.organizationId,
      })
    } catch (error) {
      logger.error('Command event projection failed', {
        commandId: context.commandId,
        eventId: projection.eventId,
        err: error,
      })
    }
  }
}

function buildProjectionInterceptor(commandId: typeof FINDING_COMMAND_IDS[number]): CommandInterceptor {
  return {
    id: `document_review.${commandId.slice('document_review.'.length).replaceAll('.', '-')}-projections`,
    targetCommand: commandId,
    priority: 90,
    async afterExecute(_input, result, context): Promise<void> {
      await emitProjections(readResultProjections(result), context)
    },
    async afterUndo(
      undoContext: CommandInterceptorUndoContext,
      context: CommandInterceptorContext,
    ): Promise<void> {
      const undo = extractUndoPayload<DocumentReviewProjectionUndoPayload>(
        undoContext.logEntry as Parameters<typeof extractUndoPayload>[0],
      )
      await emitProjections(undo?.projectionsAfterUndo ?? [], context, { overrideActor: true })
    },
  }
}

/**
 * Projection hooks run post-command so a flaky event bus can never roll back
 * an acknowledged review decision. Undo of a finding command on an archived
 * document is refused by the documents archived-undo guard.
 */
export const interceptors: CommandInterceptor[] = [
  ...FINDING_COMMAND_IDS.map(buildProjectionInterceptor),
  ...FINDING_COMMAND_IDS.map(buildArchivedUndoGuard),
]

export default interceptors
