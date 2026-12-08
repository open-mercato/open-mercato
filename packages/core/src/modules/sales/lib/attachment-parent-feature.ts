import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AttachmentParentFeatureReader } from '../../attachments/lib/parent-entity-access'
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
  if (row?.contextType === 'order') return `sales.orders.${action}`
  if (row?.contextType === 'quote') return `sales.quotes.${action}`
  if (row?.contextType === 'invoice') return 'sales.invoices.manage'
  if (row?.contextType === 'credit_memo') return 'sales.credit_memos.manage'
  return null
}
