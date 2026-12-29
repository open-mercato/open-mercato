import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { WebhookIngestionEntity } from '../data/entities'

type EventScope = { tenantId?: string | null; organizationId?: string | null }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reconstitute the existing subscriber contract without mutating the queued reference. */
export async function resolveInboundEventPayload(
  getEm: () => EntityManager,
  reference: unknown,
  { tenantId, organizationId }: EventScope,
): Promise<unknown> {
  // Legacy adapter events already carry their verified payload.
  if (!isRecord(reference) || !reference.sourceKey) return reference
  const { ingestionId, sourceKey, eventType, messageId } = reference
  if (!tenantId || !organizationId || tenantId !== reference.tenantId || organizationId !== reference.organizationId
    || typeof ingestionId !== 'string' || typeof sourceKey !== 'string'
    || typeof eventType !== 'string' || typeof messageId !== 'string') {
    throw new Error('[internal] Inbound event requires a scoped ingestion reference')
  }
  const scope = { tenantId, organizationId }
  const ingestion = await findOneWithDecryption(
    getEm(),
    WebhookIngestionEntity,
    { ...scope, id: ingestionId, sourceKey, eventType, externalMessageId: messageId },
    { fields: ['id', 'tenantId', 'organizationId', 'payload'], disableIdentityMap: true },
    scope,
  )
  if (!ingestion || !isRecord(ingestion.payload)) {
    throw new Error('[internal] Inbound event ingestion unavailable')
  }
  return { ...reference, payload: ingestion.payload }
}
