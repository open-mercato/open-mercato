import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AttachmentParentEntityAction, AttachmentParentFeatureReader } from '@open-mercato/core/modules/attachments'
import { CustomerEntity } from '../data/entities'

export const readAttachmentParentFeature: AttachmentParentFeatureReader = async (em, scope, action) => {
  const { recordId, tenantId, organizationId } = scope
  const row = await findOneWithDecryption(
    em,
    CustomerEntity,
    { id: recordId, tenantId, organizationId, deletedAt: null },
    { fields: ['id', 'kind'] },
    { tenantId, organizationId },
  )
  return resolveFeature(row?.kind, action)
}

function resolveFeature(kind: CustomerEntity['kind'] | undefined, action: AttachmentParentEntityAction) {
  if (kind === 'person') return `customers.people.${action}`
  if (kind === 'company') return `customers.companies.${action}`
  return null
}

readAttachmentParentFeature.readBatch = async (em, scope, recordIds, action) => {
  const rows = await findWithDecryption(
    em,
    CustomerEntity,
    { id: { $in: recordIds }, ...scope, deletedAt: null },
    { fields: ['id', 'kind'] },
    scope,
  )
  const features = new Map<string, string>()
  for (const row of rows) {
    const feature = resolveFeature(row.kind, action)
    if (feature) features.set(row.id, feature)
  }
  return features
}
