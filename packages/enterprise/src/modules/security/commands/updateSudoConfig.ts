import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { sudoConfigUpdateSchema } from '../data/validators'
import {
  authorizeSudoConfigWrite,
  buildSudoConfigAuditLog,
  denySudoConfigReplay,
  parseSudoConfigCommandInput,
  readSudoConfigUndoPayload,
  readSudoConfigWriteSnapshots,
  restoreSudoConfigSnapshot,
  writeSudoConfig,
} from './sudoConfig.shared'

export const commandId = 'security.sudo.config.update'

const commandSchema = z.object({
  id: z.string().uuid(),
  expectedUpdatedAt: z.iso.datetime().optional(),
  data: sudoConfigUpdateSchema,
})

registerCommand({
  id: commandId,
  isUndoable: false,
  replayAuthorization: { deny: true },
  authorizeReplay: denySudoConfigReplay,

  async prepare(rawInput, ctx) {
    if (!ctx.auth?.sub) throw new CrudHttpError(401, { error: 'Unauthorized' })
    const { id } = parseSudoConfigCommandInput(commandSchema, rawInput)
    await authorizeSudoConfigWrite(ctx, id)
    return {}
  },

  async execute(rawInput, ctx) {
    const actor = ctx.auth?.sub
    if (!actor) throw new CrudHttpError(401, { error: 'Unauthorized' })
    const input = parseSudoConfigCommandInput(commandSchema, rawInput)
    return writeSudoConfig(ctx, input.id, input.expectedUpdatedAt, { data: input.data, configuredBy: actor })
  },

  buildLog({ input, result, ctx }) {
    const { id } = commandSchema.parse(input)
    return buildSudoConfigAuditLog(ctx, 'update', id, readSudoConfigWriteSnapshots(result) ?? {})
  },

  async undo({ logEntry, ctx }) {
    const before = readSudoConfigUndoPayload(logEntry)?.before
    if (before) await restoreSudoConfigSnapshot(ctx.container.resolve<EntityManager>('em'), before, false)
  },
})
