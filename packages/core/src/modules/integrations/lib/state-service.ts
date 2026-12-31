import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getIntegration, type IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { IntegrationState } from '../data/entities'

const STATE_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'

export type ResolvedIntegrationState = {
  isEnabled: boolean
  apiVersion: string | null
  reauthRequired: boolean
  lastHealthStatus: string | null
  lastHealthCheckedAt: Date | null
  lastHealthLatencyMs: number | null
  enabledAt: Date | null
  updatedAt: Date | null
}

export function createIntegrationStateService(em: EntityManager) {
  function resolveDefinitionDefaults(integrationId: string): ResolvedIntegrationState {
    const definition = getIntegration(integrationId)

    return {
      isEnabled: definition?.defaultState?.isEnabled ?? false,
      apiVersion: null,
      reauthRequired: false,
      lastHealthStatus: null,
      lastHealthCheckedAt: null,
      lastHealthLatencyMs: null,
      enabledAt: null,
      updatedAt: null,
    }
  }

  return {
    async get(integrationId: string, scope: IntegrationScope): Promise<IntegrationState | null> {
      return findOneWithDecryption(
        em,
        IntegrationState,
        {
          integrationId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        },
        undefined,
        scope,
      )
    },

    async resolveState(integrationId: string, scope: IntegrationScope): Promise<ResolvedIntegrationState> {
      const state = await this.get(integrationId, scope)
      const defaults = resolveDefinitionDefaults(integrationId)

      return {
        isEnabled: state?.isEnabled ?? defaults.isEnabled,
        apiVersion: state?.apiVersion ?? null,
        reauthRequired: state?.reauthRequired ?? false,
        lastHealthStatus: state?.lastHealthStatus ?? null,
        lastHealthCheckedAt: state?.lastHealthCheckedAt ?? null,
        lastHealthLatencyMs: state?.lastHealthLatencyMs ?? null,
        enabledAt: state?.enabledAt ?? null,
        updatedAt: state?.updatedAt ?? null,
      }
    },

    async isEnabled(integrationId: string, scope: IntegrationScope): Promise<boolean> {
      const state = await this.resolveState(integrationId, scope)
      return state.isEnabled
    },

    async resolveEnabledStates(integrationIds: readonly string[], scope: IntegrationScope): Promise<Map<string, boolean>> {
      const uniqueIds = Array.from(new Set(integrationIds))
      const enabledById = new Map<string, boolean>()
      if (uniqueIds.length === 0) return enabledById
      const rows = await findWithDecryption(
        em,
        IntegrationState,
        {
          integrationId: { $in: uniqueIds },
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        },
        undefined,
        scope,
      )
      const storedById = new Map(rows.map((row) => [row.integrationId, row.isEnabled]))
      for (const integrationId of uniqueIds) {
        enabledById.set(integrationId, storedById.get(integrationId) ?? resolveDefinitionDefaults(integrationId).isEnabled)
      }
      return enabledById
    },

    async upsert(
      integrationId: string,
      input: Partial<
        Pick<
          IntegrationState,
          | 'isEnabled'
          | 'apiVersion'
          | 'reauthRequired'
          | 'lastHealthStatus'
          | 'lastHealthCheckedAt'
          | 'lastHealthLatencyMs'
          | 'enabledAt'
        >
      >,
      scope: IntegrationScope,
    ): Promise<IntegrationState> {
      await em.flush()
      return em.transactional(async (txEm) => {
        await txEm.execute(STATE_LOCK_SQL, [
          `integrations:state:${scope.tenantId}:${scope.organizationId}:${integrationId}`,
        ])
        const current = await createIntegrationStateService(txEm).get(integrationId, scope)
        const isEnabledBefore = current?.isEnabled ?? resolveDefinitionDefaults(integrationId).isEnabled
        const enableTransition = input.isEnabled === true && isEnabledBefore === false

        if (current) {
          if (input.isEnabled !== undefined) current.isEnabled = input.isEnabled
          if (input.apiVersion !== undefined) current.apiVersion = input.apiVersion
          if (input.reauthRequired !== undefined) current.reauthRequired = input.reauthRequired
          if (input.lastHealthStatus !== undefined) current.lastHealthStatus = input.lastHealthStatus
          if (input.lastHealthCheckedAt !== undefined) current.lastHealthCheckedAt = input.lastHealthCheckedAt
          if (input.lastHealthLatencyMs !== undefined) current.lastHealthLatencyMs = input.lastHealthLatencyMs
          if (input.enabledAt !== undefined) current.enabledAt = input.enabledAt
          else if (enableTransition) current.enabledAt = new Date()
          await txEm.flush()
          return current
        }

        const created = txEm.create(IntegrationState, {
          integrationId,
          isEnabled: input.isEnabled ?? isEnabledBefore,
          apiVersion: input.apiVersion,
          reauthRequired: input.reauthRequired ?? false,
          lastHealthStatus: input.lastHealthStatus,
          lastHealthCheckedAt: input.lastHealthCheckedAt,
          lastHealthLatencyMs: input.lastHealthLatencyMs,
          enabledAt: input.enabledAt !== undefined ? input.enabledAt : enableTransition ? new Date() : undefined,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
        })
        await txEm.persist(created).flush()
        return created
      }, { clear: true })
    },

    async resolveApiVersion(integrationId: string, scope: IntegrationScope): Promise<string | undefined> {
      const state = await this.get(integrationId, scope)
      return state?.apiVersion ?? undefined
    },

    async setReauthRequired(integrationId: string, required: boolean, scope: IntegrationScope): Promise<IntegrationState> {
      return this.upsert(integrationId, { reauthRequired: required }, scope)
    },
  }
}

export type IntegrationStateService = ReturnType<typeof createIntegrationStateService>
