import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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

type StateInput = Partial<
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
>
type BeforeWrite = (current: ResolvedIntegrationState) => void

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

  function resolveStoredState(integrationId: string, state?: IntegrationState | null): ResolvedIntegrationState {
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
      return resolveStoredState(integrationId, state)
    },

    async isEnabled(integrationId: string, scope: IntegrationScope): Promise<boolean> {
      const state = await this.resolveState(integrationId, scope)
      return state.isEnabled
    },

<<<<<<< HEAD
=======
    async resolveStates(integrationIds: readonly string[], scope: IntegrationScope): Promise<Map<string, ResolvedIntegrationState>> {
      const uniqueIds = Array.from(new Set(integrationIds))
      if (uniqueIds.length === 0) return new Map()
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
      const storedById = new Map(rows.map((row) => [row.integrationId, row]))
      return new Map(uniqueIds.map((id) => [id, resolveStoredState(id, storedById.get(id))]))
    },

    async resolveEnabledStates(integrationIds: readonly string[], scope: IntegrationScope): Promise<Map<string, boolean>> {
      const states = await this.resolveStates(integrationIds, scope)
      return new Map(Array.from(states, ([id, state]) => [id, state.isEnabled]))
    },

>>>>>>> c559901d92 (fix(integrations): preserve customer identity, payments and prices on import retries (#14513) (#14514))
    async upsert(
      integrationId: string,
      input: StateInput,
      scope: IntegrationScope,
    ): Promise<IntegrationState> {
      return this.upsertWithCheck(integrationId, input, scope)
    },

    async upsertWithCheck(
      integrationId: string,
      input: StateInput,
      scope: IntegrationScope,
      beforeWrite?: BeforeWrite,
    ): Promise<IntegrationState> {
      await em.flush()
      return em.transactional(async (txEm) => {
        await txEm.execute(STATE_LOCK_SQL, [
          `integrations:state:${scope.tenantId}:${scope.organizationId}:${integrationId}`,
        ])
        const current = await createIntegrationStateService(txEm).get(integrationId, scope)
        beforeWrite?.(resolveStoredState(integrationId, current))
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

type BuiltInStateService = ReturnType<typeof createIntegrationStateService>
type StateExtensions = 'resolveStates' | 'upsertWithCheck'

export type IntegrationStateService = Omit<BuiltInStateService, StateExtensions>
  & Partial<Pick<BuiltInStateService, StateExtensions>>

export async function upsertCheckedState(
  service: IntegrationStateService,
  integrationId: string,
  input: StateInput,
  scope: IntegrationScope,
  beforeWrite: BeforeWrite,
) {
  if (service.upsertWithCheck) return service.upsertWithCheck(integrationId, input, scope, beforeWrite)
  beforeWrite(await service.resolveState(integrationId, scope))
  return service.upsert(integrationId, input, scope)
}
