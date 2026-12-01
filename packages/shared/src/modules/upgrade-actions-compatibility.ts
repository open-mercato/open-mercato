import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '../lib/di/container'
import { isModuleEnabled } from '../security/enabledModulesRegistry'
import type { UpgradeActionDefinition } from './upgrade-actions'

type UpgradeActionScope = { tenantId: string; organizationId: string; version?: string }

type UpgradeActionsCompatibility = {
  get: (request: Request) => Promise<Response>
  post: (request: Request) => Promise<Response>
  isEnabled: () => boolean
  actionsUpToVersion: (version: string) => UpgradeActionDefinition[]
  findUpgradeAction: (actionId: string, maxVersion: string) => UpgradeActionDefinition | undefined
  listPendingUpgradeActions: (em: EntityManager, scope: UpgradeActionScope) => Promise<UpgradeActionDefinition[]>
  executeUpgradeAction: (
    container: AppContainer,
    scope: UpgradeActionScope & { actionId: string },
  ) => Promise<{ action: UpgradeActionDefinition; status: 'completed' | 'already_completed' }>
}

type CompatibilityStore = {
  actions: UpgradeActionDefinition[]
  provider?: UpgradeActionsCompatibility
}

const storeKey = Symbol.for('open-mercato.upgrade-actions.compatibility')
const runtime = globalThis as typeof globalThis & { [storeKey]?: CompatibilityStore }
const store = runtime[storeKey] ??= { actions: [] }

export const legacyUpgradeActions = store.actions

export function registerUpgradeActionsCompatibility(provider: UpgradeActionsCompatibility): void {
  store.provider = provider
}

export function getUpgradeActionsCompatibility(): UpgradeActionsCompatibility | undefined {
  return isModuleEnabled('upgrade_actions') ? store.provider : undefined
}
