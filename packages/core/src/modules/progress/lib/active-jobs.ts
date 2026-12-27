import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ProgressJob } from '../data/entities'

export async function hasActiveJobOfType(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  jobType: string,
): Promise<boolean> {
  const active = await findOneWithDecryption(em, ProgressJob, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    jobType,
    status: { $in: ['pending', 'running'] },
    parentJobId: null,
  }, { fields: ['id'], disableIdentityMap: true }, scope)
  return active != null
}
