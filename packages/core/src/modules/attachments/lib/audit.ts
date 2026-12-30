import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type {
  CommandBus,
  CommandHandler,
  CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('attachments').child({ component: 'audit' })

export const ATTACHMENT_AUDIT_RESOURCE_KIND = 'attachments.attachment'

export function buildAttachmentCommandContext(options: {
  container: AppContainer
  auth: AuthContext
  organizationId: string | null
  request?: Request
}): CommandRuntimeContext {
  return {
    container: options.container,
    auth: options.auth,
    organizationScope: null,
    selectedOrganizationId: options.organizationId,
    organizationIds: options.organizationId ? [options.organizationId] : null,
    tenantId: options.auth?.tenantId ?? null,
    request: options.request,
  }
}

function resolveCommandBus(container: AppContainer): CommandBus | null {
  try {
    const resolved = container.resolve('commandBus') as CommandBus | null | undefined
    return resolved && typeof resolved.execute === 'function' ? resolved : null
  } catch {
    return null
  }
}

/**
 * Executes an attachment write command through the CommandBus so `action_logs`
 * records the mutation and `dataEngine.flushOrmEntityChanges()` runs once.
 * Falls back to direct handler execution only in minimal test containers that
 * do not register `commandBus`.
 */
export async function executeAttachmentCommand<TInput, TResult>(options: {
  commandId: string
  handler: CommandHandler<TInput, TResult>
  input: TInput
  ctx: CommandRuntimeContext
  flushDataEngineOnDirectFallback?: boolean
}): Promise<TResult> {
  const commandBus = resolveCommandBus(options.ctx.container)
  if (commandBus) {
    try {
      const { result } = await commandBus.execute<TInput, TResult>(options.commandId, {
        input: options.input,
        ctx: options.ctx,
      })
      return result
    } catch (error) {
      const interceptorRejection = getCommandInterceptorHttpRejection(error)
      if (interceptorRejection) {
        throw new CrudHttpError(interceptorRejection.status, interceptorRejection.body)
      }
      throw error
    }
  }

  logger.warn('CommandBus not registered in container; executing attachment command directly without action log persistence', {
    commandId: options.commandId,
  })
  const result = await options.handler.execute(options.input, options.ctx)
  if (options.flushDataEngineOnDirectFallback !== false) {
    try {
      const dataEngine = options.ctx.container.resolve('dataEngine') as DataEngine | null | undefined
      if (dataEngine && typeof dataEngine.flushOrmEntityChanges === 'function') {
        await dataEngine.flushOrmEntityChanges()
      }
    } catch (error) {
      logger.warn('Failed to flush dataEngine side effects in direct attachment command fallback', {
        err: error,
        commandId: options.commandId,
      })
    }
  }
  return result
}
