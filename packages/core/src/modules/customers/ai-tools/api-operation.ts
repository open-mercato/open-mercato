import { translateCustomerToolMessage } from './translations'
import {
  createAiApiOperationRunner,
  type AiApiOperationRequest,
  type AiToolExecutionContext,
} from '@open-mercato/shared/lib/ai/api-operation-runner'
import type { CustomersAiToolDefinition, CustomersToolContext } from './types'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

/**
 * Reuse the same route, feature checks and command guards as the CRM. The
 * preview dispatcher can omit the tool reference, so a resolver may pass its
 * own definition explicitly. Route and method are always chosen by the tool.
 */
export async function runCustomerApi<T>(
  ctx: CustomersToolContext,
  request: AiApiOperationRequest,
  definition?: Pick<CustomersAiToolDefinition, 'name' | 'requiredFeatures'>,
): Promise<T> {
  const tool = ctx.tool ?? definition
  if (!tool || !ctx.tenantId || (request.method !== 'GET' && !ctx.organizationId)) {
    throw new Error(await translateCustomerToolMessage('customers.aiTools.errors.contextRequired', 'A CRM tool and tenant are required. Select an organization for writes.'))
  }
  const runner = createAiApiOperationRunner({ ...ctx, tool } as AiToolExecutionContext)
  const result = await runner.run<T>(request)
  if (!result.success) {
    if (result.statusCode >= 400 && result.statusCode < 500) {
      const message = result.error && !result.error.trimStart().startsWith('[internal]')
        ? result.error
        : await translateCustomerToolMessage('customers.aiTools.errors.requestFailed', 'CRM request refused')
      const error = await translateCustomerToolMessage('customers.aiTools.errors.requestRefused', '{message} (HTTP {status})', {
        message, status: result.statusCode,
      })
      throw new CrudHttpError(result.statusCode, { error })
    }
    throw new Error(await translateCustomerToolMessage('customers.aiTools.errors.operationFailed', 'CRM operation failed (HTTP {status})', { status: result.statusCode }))
  }
  return result.data as T
}
