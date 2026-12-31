import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  AttachmentAccessInput,
  AttachmentAccessResolver,
  ProtectedAttachmentTarget,
} from '@open-mercato/core/modules/attachments'
import { ReportExecution } from './entities'
import { resolveAccessForUser } from '../lib/access'
import { canDownloadExecutionFile } from '../lib/export-access'
import { REPORTS_EXECUTION_ATTACHMENT_ENTITY } from '../lib/export-storage'

const resolverId = 'reports.execution-files'
const ownerIdSchema = z.string().uuid()

/**
 * Report export files are private to the execution's requester (or the
 * recipients of the scheduled run that stored them) and only while the
 * report — or every rendered dashboard tile — is still visible to them.
 * Applies to every attachment route, so a guessed or shared attachment id
 * never bypasses the reports download check. Only reads are allowed;
 * deletion is owned by the retention prune.
 */
async function canReadExecutionFile(input: AttachmentAccessInput, executionId: string): Promise<boolean> {
  const { subject, container, signal } = input
  const { tenantId, organizationId } = subject
  const userId = subject.auth.sub
  if (!tenantId || !organizationId || signal.aborted) return false
  if (!ownerIdSchema.safeParse(userId).success || !ownerIdSchema.safeParse(executionId).success) return false
  const em = container.resolve<EntityManager>('em').fork()
  const execution = await em.findOne(ReportExecution, { id: executionId, tenantId, organizationId } as Record<string, unknown>)
  if (!execution || execution.status !== 'completed' || execution.resultAttachmentId !== input.attachment.id) return false
  const access = await resolveAccessForUser(container, em, userId, { tenantId, organizationId })
  if (signal.aborted) return false
  return canDownloadExecutionFile(em, execution, access, container)
}

export const attachmentAccessResolvers: AttachmentAccessResolver[] = [{
  id: resolverId,
  targetPartition: '*',
  targetEntity: REPORTS_EXECUTION_ATTACHMENT_ENTITY,
  async resolve(input) {
    if (input.action !== 'read' && input.action !== 'metadata' && input.action !== 'export') {
      return { ok: false, status: 403, reason: 'report_export_read_only' }
    }
    const targets = input.targets.filter((target) => target.entityId === REPORTS_EXECUTION_ATTACHMENT_ENTITY)
    if (!targets.length) return { ok: false, status: 404, reason: 'report_execution_not_found' }
    for (const target of targets) {
      if (!(await canReadExecutionFile(input, target.recordId))) {
        return { ok: false, status: 404, reason: 'report_execution_not_found' }
      }
    }
    return { ok: true }
  },
}]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = [{
  resolverId, targetPartition: '*', targetEntity: REPORTS_EXECUTION_ATTACHMENT_ENTITY,
}]
