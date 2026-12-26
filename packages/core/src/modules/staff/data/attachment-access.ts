import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { AttachmentAccessResolver, ProtectedAttachmentTarget } from '@open-mercato/core/modules/attachments'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { resolveStaffProjectAccess } from '../lib/time-tracking/listProjectAccess'
import { SUPPORT_TICKET_ATTACHMENT_ENTITY_ID } from '../lib/support/attachments'
import { StaffTimeTask } from './entities'

const taskIds = z.array(z.string().uuid()).nonempty()
const denied = { ok: false, status: 404, reason: 'task_not_found' } as const
const resolverId = 'staff.time-task-attachments'
const target = { targetEntity: SUPPORT_TICKET_ATTACHMENT_ENTITY_ID, targetPartition: '*' }

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = [{ resolverId, ...target }]

export const attachmentAccessResolvers: AttachmentAccessResolver[] = [{
  id: resolverId,
  ...target,
  async resolve(input) {
    const { subject, container, signal } = input
    const { tenantId, organizationId, auth } = subject
    const write = input.action === 'create' || input.action === 'delete' || input.action === 'reassign'
    const feature = write ? 'staff.timesheets.tasks.manage' : 'staff.timesheets.tasks.view'
    if (!tenantId || !organizationId || !auth.sub || signal.aborted || !authorizeFeatures([feature], {
      grantedFeatures: subject.userFeatures,
      unrestricted: subject.isSuperAdmin,
    })) return denied
    // Include secondary assignments. One inaccessible task denies the entire object.
    const ids = [...new Set(input.targets.filter(t => t.entityId === target.targetEntity).map(t => t.recordId))]
    if (!taskIds.safeParse(ids).success) return denied
    const scope = { tenantId, organizationId }
    const access = await resolveStaffProjectAccess(container, auth.sub, tenantId, organizationId)
    if (signal.aborted || (!access.canManageAll && !access.projectIds.length)) return denied
    const em = input.em ?? container.resolve<EntityManager>('em')
    const tasks = await findWithDecryption(em, StaffTimeTask, {
      ...scope, deletedAt: null, id: { $in: ids },
      ...(access.canManageAll ? {} : { timeProjectId: { $in: access.projectIds } }),
    }, {
      fields: ['id'],
      ...(input.commitBoundary ? { lockMode: LockMode.PESSIMISTIC_READ, refresh: true } : {}),
    }, scope)
    return !signal.aborted && tasks.length === ids.length ? { ok: true } : denied
  },
}]
