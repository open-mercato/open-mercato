import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AttachmentParentEntityAction, AttachmentParentFeatureReader } from '@open-mercato/core/modules/attachments'
import { SalesNote } from '../data/entities'

export const readAttachmentParentFeature: AttachmentParentFeatureReader = async (em, scope, action) => {
  const { recordId, tenantId, organizationId } = scope
  const row = await findOneWithDecryption(
    em,
    SalesNote,
    { id: recordId, tenantId, organizationId, deletedAt: null },
    { fields: ['id', 'contextType'] },
    { tenantId, organizationId },
  )
  return resolveFeature(row?.contextType, action)
}

function resolveFeature(kind: SalesNote['contextType'] | undefined, action: AttachmentParentEntityAction) {
  if (kind === 'order') return `sales.orders.${action}`
  if (kind === 'quote') return `sales.quotes.${action}`
  if (kind === 'invoice') return 'sales.invoices.manage'
  if (kind === 'credit_memo') return 'sales.credit_memos.manage'
  return null
}

readAttachmentParentFeature.readBatch = async (em, scope, recordIds, action) => {
  const rows = await findWithDecryption(
    em,
    SalesNote,
    { id: { $in: recordIds }, ...scope, deletedAt: null },
    { fields: ['id', 'contextType'] },
    scope,
  )
  const features = new Map<string, string>()
  for (const row of rows) {
    const feature = resolveFeature(row.contextType, action)
    if (feature) features.set(row.id, feature)
  }
  return features
}
