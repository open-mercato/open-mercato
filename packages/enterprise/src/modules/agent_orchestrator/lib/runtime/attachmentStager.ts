import type { EntityManager } from '@mikro-orm/postgresql'
import type { AgentFileInput } from './fileInput'

/**
 * Attachment-in staging (file plane, #12).
 *
 * Fail-closed on `release/v0.9.x`: staging copies attachment bytes into the agent
 * sandbox, which requires the initiating principal's `attachments.view` grant and
 * the attachment owner-access checks (#6726 / #10762). Those checks are not on this
 * release line, so any requested attachment THROWS before a single byte is read —
 * the runner fails the run rather than expose a same-organization attachment the
 * initiating principal may not be entitled to read. Runs without attachments are
 * unaffected.
 */

type MinimalContainer = { resolve<T = unknown>(name: string): T }

export type StagedInput = { fileName: string; hasSidecar: boolean }

export const ATTACHMENT_STAGING_DISABLED_MESSAGE =
  '[internal] attachment staging is disabled until attachment owner-access checks are available'

export async function stageAttachments(args: {
  container: MinimalContainer
  em: EntityManager
  files: AgentFileInput
  inDir: string
  tenantId: string
  organizationId: string
}): Promise<StagedInput[]> {
  if (args.files.attachments.length === 0) return []
  throw new Error(ATTACHMENT_STAGING_DISABLED_MESSAGE)
}
