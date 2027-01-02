import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { TERMINAL_INTERACTION_STATUS_LIST } from './interactionStatus'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { isEncryptedReadEnabled } from '@open-mercato/shared/lib/encryption/readGate'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { CustomerInteraction } from '../data/entities'

export type NextInteractionProjectionResult = {
  nextInteractionId: string | null
}

/**
 * Recomputes the next-interaction projection fields on a CustomerEntity.
 *
 * Algorithm:
 * 1. Find all OPEN interactions for entityId (status NOT IN terminal — see lib/interactionStatus.ts),
 *    scheduled_at IS NOT NULL, deleted_at IS NULL. A scheduled task that moves planned -> in_progress
 *    stays the next step; this projection only tracks scheduled next-steps, so undated open tasks are
 *    deliberately excluded (next_interaction_at must stay a real date for grid sort / search index).
 * 2. Sort by scheduled_at ASC, priority DESC NULLS LAST, created_at ASC, id ASC
 * 3. Take the first row and project its fields onto the CustomerEntity
 * 4. If no candidates, set all projection fields to NULL
 */
export async function recomputeNextInteraction(
  em: EntityManager,
  entityId: string,
  organizationId?: string | null,
  options?: { encryptionService?: TenantDataEncryptionService | null },
): Promise<NextInteractionProjectionResult> {
  const db = em.getKysely<any>() as any

  let query = db
    .selectFrom('customer_interactions')
    .select([
      'id',
      'tenant_id',
      'organization_id',
      'scheduled_at',
      'title',
      'interaction_type',
      'visibility',
      'appearance_icon',
      'appearance_color',
    ])
    .where('entity_id', '=', entityId)
    .where('status', 'not in', [...TERMINAL_INTERACTION_STATUS_LIST])
    .where('scheduled_at', 'is not', null)
    .where('deleted_at', 'is', null)
  if (organizationId) {
    query = query.where('organization_id', '=', organizationId)
  }

  const candidate = await query
    .orderBy('scheduled_at', 'asc')
    .orderBy(sql`priority desc nulls last`)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .executeTakeFirst() as Record<string, any> | undefined

  if (candidate) {
    const encryption = options?.encryptionService !== undefined
      ? options.encryptionService
      : (isTenantDataEncryptionEnabled() && typeof (em as { find?: unknown }).find === 'function'
          ? resolveTenantEncryptionService(em as any)
          : null)
    const tenantId = typeof candidate.tenant_id === 'string' && candidate.tenant_id.length > 0
      ? candidate.tenant_id
      : null
    const candidateOrgId = typeof candidate.organization_id === 'string' && candidate.organization_id.length > 0
      ? candidate.organization_id
      : (organizationId ?? null)
    const isPrivateEmail = candidate.interaction_type === 'email' && candidate.visibility === 'private'

    let plainTitle: string | null = typeof candidate.title === 'string' ? candidate.title : null
    if (!isPrivateEmail && plainTitle && encryption && isEncryptedReadEnabled(encryption)) {
      const decrypted = await encryption.decryptEntityPayload(
        'customers:customer_interaction',
        { id: String(candidate.id), title: plainTitle },
        tenantId,
        candidateOrgId,
        { em, recordId: String(candidate.id) },
      )
      if (typeof decrypted?.title === 'string') {
        plainTitle = decrypted.title
      }
    }

    // Never copy or re-seal an unopened ciphertext from customer_interactions into customer_entities.
    if (plainTitle && isEncryptedPayloadShape(plainTitle)) {
      plainTitle = null
    }

    const plainInteractionName = isPrivateEmail
      ? null
      : plainTitle && plainTitle.trim() !== ''
        ? plainTitle
        : candidate.interaction_type

    let storedInteractionName = plainInteractionName
    if (typeof plainInteractionName === 'string' && encryption && isTenantDataEncryptionEnabled()) {
      const sealed = await encryption.encryptEntityPayload(
        'customers:customer_entity',
        { id: entityId, next_interaction_name: plainInteractionName },
        tenantId,
        candidateOrgId,
        { em, recordId: entityId },
      )
      if (typeof sealed?.next_interaction_name === 'string') {
        storedInteractionName = sealed.next_interaction_name
      }
    }

    await db
      .updateTable('customer_entities')
      .set({
        next_interaction_at: candidate.scheduled_at,
        next_interaction_name: storedInteractionName,
        next_interaction_ref_id: candidate.id,
        next_interaction_icon: candidate.appearance_icon,
        next_interaction_color: candidate.appearance_color,
        updated_at: sql`now()`,
      } as any)
      .where('id', '=', entityId)
      .execute()
    return { nextInteractionId: String(candidate.id) }
  } else {
    await db
      .updateTable('customer_entities')
      .set({
        next_interaction_at: null,
        next_interaction_name: null,
        next_interaction_ref_id: null,
        next_interaction_icon: null,
        next_interaction_color: null,
        updated_at: sql`now()`,
      } as any)
      .where('id', '=', entityId)
      .execute()
    return { nextInteractionId: null }
  }
}

export async function redactRestoredNextInteractionName(
  em: EntityManager,
  snapshot: {
    id: string
    tenantId: string
    organizationId: string
    nextInteractionRefId: string | null
    nextInteractionName: string | null
  },
): Promise<void> {
  if (!snapshot.nextInteractionRefId) return
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(snapshot.nextInteractionRefId)) {
    snapshot.nextInteractionName = null
    return
  }
  const interaction = await findOneWithDecryption(
    em,
    CustomerInteraction,
    {
      id: snapshot.nextInteractionRefId,
      entity: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
    },
    { fields: ['interactionType', 'visibility'] },
    { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId },
  )
  if (!interaction || (interaction.interactionType === 'email' && interaction.visibility === 'private')) {
    snapshot.nextInteractionName = null
  }
}
