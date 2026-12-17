import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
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

export const commandId = 'security.sudo.config.delete'

const commandSchema = z.object({
  id: z.string().uuid(),
  expectedUpdatedAt: z.iso.datetime().optional(),
})

registerCommand({
  id: commandId,
  isUndoable: false,
  authorizeReplay: denySudoConfigReplay,

  async prepare(rawInput, ctx) {
    const { id } = parseSudoConfigCommandInput(commandSchema, rawInput)
    await authorizeSudoConfigWrite(ctx, id)
    return {}
  },

  async execute(rawInput, ctx) {
    const input = parseSudoConfigCommandInput(commandSchema, rawInput)
    return writeSudoConfig(ctx, input.id, input.expectedUpdatedAt, null)
  },

  buildLog({ input, result, ctx }) {
    const { id } = commandSchema.parse(input)
    return buildSudoConfigAuditLog(ctx, 'delete', id, readSudoConfigWriteSnapshots(result) ?? {})
  },

  async undo({ logEntry, ctx }) {
    const before = readSudoConfigUndoPayload(logEntry)?.before
    if (before) await restoreSudoConfigSnapshot(ctx.container.resolve<EntityManager>('em'), before, true)
  },
})
