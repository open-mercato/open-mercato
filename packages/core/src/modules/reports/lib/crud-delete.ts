import { z } from 'zod'
import type { CrudCommandActionConfig } from '@open-mercato/shared/lib/crud/factory'
import { resolveCrudRecordId } from '@open-mercato/shared/lib/api/scoped'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const rawDeleteSchema = z.object({}).passthrough()

/**
 * Delete action for the reports CRUD routes. Without a `mapInput`, the CRUD factory hands the
 * command the raw `{ body, query }` envelope, so `<x>DeleteSchema.parse` never sees `id` and every
 * DELETE answered 400. This resolves the id from the JSON body or the `?id=` query parameter, the
 * same contract the other core modules use.
 */
export function deleteByIdAction(
  commandId: string,
  options: { booleanFlags?: readonly string[] } = {},
): CrudCommandActionConfig {
  return {
    commandId,
    schema: rawDeleteSchema,
    mapInput: async ({ parsed, ctx }) => {
      const { translate } = await resolveTranslations()
      const input: Record<string, unknown> = { id: resolveCrudRecordId(parsed, ctx, translate) }
      for (const flag of options.booleanFlags ?? []) {
        const value = readFlag(parsed, flag)
        if (value !== undefined) input[flag] = value
      }
      return input
    },
    response: () => ({ ok: true }),
  }
}

/** Reads an optional boolean flag from the JSON body (boolean) or the query string (`true` / `false`). */
function readFlag(parsed: unknown, name: string): boolean | undefined {
  const envelope = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
  const body = envelope.body && typeof envelope.body === 'object' ? (envelope.body as Record<string, unknown>) : {}
  const query = envelope.query && typeof envelope.query === 'object' ? (envelope.query as Record<string, unknown>) : {}
  const value = body[name] ?? query[name]
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return undefined
}
