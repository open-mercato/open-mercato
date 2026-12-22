import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import type { CustomerEntity } from '../data/entities'
import { normalizeRelationshipHealth } from './relationshipHealthConstants'

export function applyRelationshipHealth(
  entity: Pick<CustomerEntity, 'relationshipHealth' | 'relationshipHealthHash'>,
  value: unknown,
): void {
  const normalized = normalizeRelationshipHealth(value)
  entity.relationshipHealth = normalized
  entity.relationshipHealthHash = normalized === null ? null : hashForLookup(normalized)
}
