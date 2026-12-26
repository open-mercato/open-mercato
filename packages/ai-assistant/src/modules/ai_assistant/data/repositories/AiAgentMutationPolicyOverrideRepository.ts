import { lockOverride, checkOverrideVersion } from './override-lock'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  findOneWithDecryption,
} from '@open-mercato/shared/lib/encryption/find'
import { AiAgentMutationPolicyOverride } from '../entities'
import type { AiAgentMutationPolicy } from '../../lib/ai-agent-definition'

const resourceKind = 'ai_assistant.agent_mutation_policy_override'

export interface AiAgentMutationPolicyOverrideContext {
  tenantId: string
  organizationId?: string | null
  userId?: string | null
  expectedUpdatedAt?: string | null
}

export interface AiAgentMutationPolicyOverrideInput {
  agentId: string
  mutationPolicy: AiAgentMutationPolicy
  notes?: string | null
}

/**
 * Single-value mutation-policy override repository (Step 5.4).
 *
 * Unlike the versioned prompt override, there is ONE current mutation-policy
 * override per `(tenantId, organizationId, agentId)`. `set()` replaces the
 * existing row (or inserts a new one) inside a transaction so concurrent
 * writers cannot produce ghost rows. `clear()` deletes the row so the runtime
 * falls back to the code-declared policy.
 *
 * Reads always go through `findOneWithDecryption` to stay consistent with the
 * rest of the module even though `mutation_policy` isn't encrypted today.
 */
export class AiAgentMutationPolicyOverrideRepository {
  constructor(private readonly em: EntityManager, private readonly container?: AppContainer, private readonly request?: Request) {}

  async get(
    agentId: string,
    ctx: AiAgentMutationPolicyOverrideContext,
  ): Promise<AiAgentMutationPolicyOverride | null> {
    if (!agentId || !ctx?.tenantId) return null
    const row = await findOneWithDecryption<AiAgentMutationPolicyOverride>(
      this.em,
      AiAgentMutationPolicyOverride,
      {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId ?? null,
        agentId,
      } as any,
      {},
      { tenantId: ctx.tenantId ?? null, organizationId: ctx.organizationId ?? null },
    )
    return row ?? null
  }

  async set(
    input: AiAgentMutationPolicyOverrideInput,
    ctx: AiAgentMutationPolicyOverrideContext,
  ): Promise<AiAgentMutationPolicyOverride> {
    if (!ctx?.tenantId) {
      throw new Error('AiAgentMutationPolicyOverrideRepository.set requires tenantId')
    }
    if (!input?.agentId) {
      throw new Error('AiAgentMutationPolicyOverrideRepository.set requires agentId')
    }
    const normalized = normalizeNotes(input.notes)
    return this.em.transactional(async (tx) => {
      await lockOverride(tx, resourceKind, ctx, input.agentId)
      const existing = await findOneWithDecryption<AiAgentMutationPolicyOverride>(
        tx as unknown as EntityManager,
        AiAgentMutationPolicyOverride,
        {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId ?? null,
          agentId: input.agentId,
        } as any,
        { refresh: true },
        { tenantId: ctx.tenantId ?? null, organizationId: ctx.organizationId ?? null },
      )
      await checkOverrideVersion(resourceKind, ctx, existing, this.container, this.request)
      if (existing) {
        existing.mutationPolicy = input.mutationPolicy
        existing.notes = normalized
        existing.createdByUserId = ctx.userId ?? existing.createdByUserId ?? null
        existing.updatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1))
        await tx.persist(existing).flush()
        return existing
      }
      const row = tx.create(AiAgentMutationPolicyOverride, {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId ?? null,
        agentId: input.agentId,
        mutationPolicy: input.mutationPolicy,
        notes: normalized,
        createdByUserId: ctx.userId ?? null,
      } as unknown as AiAgentMutationPolicyOverride)
      await tx.persist(row).flush()
      return row
    })
  }

  async clear(
    agentId: string,
    ctx: AiAgentMutationPolicyOverrideContext,
  ): Promise<boolean> {
    if (!agentId || !ctx?.tenantId) return false
    return this.em.transactional(async (tx) => {
      await lockOverride(tx, resourceKind, ctx, agentId)
      const existing = await findOneWithDecryption<AiAgentMutationPolicyOverride>(
        tx as unknown as EntityManager,
        AiAgentMutationPolicyOverride,
        {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId ?? null,
          agentId,
        } as any,
        { refresh: true },
        { tenantId: ctx.tenantId ?? null, organizationId: ctx.organizationId ?? null },
      )
      await checkOverrideVersion(resourceKind, ctx, existing, this.container, this.request)
      if (!existing) return false
      await tx.remove(existing).flush()
      return true
    })
  }
}

function normalizeNotes(notes: string | null | undefined): string | null {
  if (typeof notes !== 'string') return null
  const trimmed = notes.trim()
  if (!trimmed) return null
  return notes
}

export default AiAgentMutationPolicyOverrideRepository
