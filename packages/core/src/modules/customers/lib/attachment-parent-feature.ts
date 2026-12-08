import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AttachmentParentFeatureReader } from '../../attachments/lib/parent-entity-access'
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
  if (row?.kind === 'person') return `customers.people.${action}`
  if (row?.kind === 'company') return `customers.companies.${action}`
  return null
}
