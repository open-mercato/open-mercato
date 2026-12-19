import { authDeleteIdSchema } from '@open-mercato/core/modules/auth/data/validators'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'

export function resolveAuthDeleteInput(
  input: { body?: { id?: unknown } | null; query?: { id?: unknown } },
  idRequiredMessage: string,
  messages?: { invalid: string; conflicting: string },
) {
  const bodyId = authDeleteIdSchema.safeParse(input.body?.id)
  const queryId = authDeleteIdSchema.safeParse(input.query?.id)
  if (!bodyId.success || !queryId.success) throw badRequest(messages?.invalid ?? idRequiredMessage)

  const id = bodyId.data ?? queryId.data
  if (!id) throw badRequest(idRequiredMessage)
  if (bodyId.data && queryId.data && bodyId.data !== queryId.data) {
    throw badRequest(messages?.conflicting ?? idRequiredMessage)
  }
  return { ...input, id }
}
