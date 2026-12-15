import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { ensureRoles } from '@open-mercato/core/modules/auth/lib/setup-app'
import { FeatureToggle } from '@open-mercato/core/modules/feature_toggles/data/entities'
import {
  WMS_CUSTOM_ROLE_NAMES,
  WMS_OPERATOR_FEATURES,
  WMS_OPERATOR_ROLE,
  WMS_SUPERVISOR_FEATURES,
  WMS_SUPERVISOR_ROLE,
} from './lib/roleFeatures'
import { seedWmsIntegrationToggles } from './lib/wmsIntegrationToggles'

async function seedWmsRoles(em: Parameters<typeof ensureRoles>[0], tenantId: string): Promise<void> {
  await ensureRoles(em, { tenantId, roleNames: [...WMS_CUSTOM_ROLE_NAMES] })
}

export const setup: ModuleSetupConfig = {
  seedDefaults: async (ctx) => {
    const featureTogglesAvailable = hasEnabledModulesRegistry()
      ? isModuleEnabled('feature_toggles')
      : Boolean(ctx.em.getMetadata().find(FeatureToggle))
    if (featureTogglesAvailable) {
      await seedWmsIntegrationToggles(ctx.em)
    }
    await seedWmsRoles(ctx.em, ctx.tenantId)
  },
  defaultRoleFeatures: {
    admin: ['wms.*'],
    employee: ['wms.view'],
    [WMS_OPERATOR_ROLE]: [...WMS_OPERATOR_FEATURES],
    [WMS_SUPERVISOR_ROLE]: [...WMS_SUPERVISOR_FEATURES],
  },
}

export default setup
