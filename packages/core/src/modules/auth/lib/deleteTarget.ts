import { z } from 'zod'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'

const deleteIdSchema = z.string().uuid().transform((id) => id.toLowerCase()).optional()

export function resolveAuthDeleteInput(
  input: { body?: { id?: unknown } | null; query?: { id?: unknown } },
  idRequiredMessage: string,
) {
  const bodyId = deleteIdSchema.safeParse(input.body?.id)
  const queryId = deleteIdSchema.safeParse(input.query?.id)
  if (!bodyId.success || !queryId.success) throw badRequest(idRequiredMessage)

  const id = bodyId.data ?? queryId.data
  if (!id || (bodyId.data && queryId.data && bodyId.data !== queryId.data)) {
    throw badRequest(idRequiredMessage)
  }
  return { ...input, id }
}
