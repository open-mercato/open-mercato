import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import type { IntegrationDefinition } from '@open-mercato/shared/modules/integrations/types'

/**
 * The mock gateways settle payments without moving money, so a production deployment gets them only
 * when it asks for them, for example for a demo.
 */
export function areExamplePaymentProvidersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanWithDefault(
    env.OM_ENABLE_EXAMPLE_PAYMENT_PROVIDERS,
    env.NODE_ENV !== 'production' || parseBooleanWithDefault(env.OM_INTEGRATION_TEST, false),
  )
}

/** Wraps the whole literal because the module fact extractor reads `integration.ts` without running it. */
export function withEnabledPaymentProviders(definitions: IntegrationDefinition[]): IntegrationDefinition[] {
  return areExamplePaymentProvidersEnabled()
    ? definitions
    : definitions.filter((definition) => definition.hub !== 'payment_gateways')
}
