import type { EntityManager } from '@mikro-orm/postgresql'
import {
  getAnalyticsModuleConfigs,
  type AnalyticsExampleOptions,
  type AnalyticsExampleResult,
  type AnalyticsExampleScope,
} from '@open-mercato/shared/modules/analytics'

export type AnalyticsSeedScope = AnalyticsExampleScope
export type AnalyticsSeedOptions = AnalyticsExampleOptions

export function findAnalyticsExampleData() {
  return getAnalyticsModuleConfigs().find(({ exampleData }) => exampleData?.id === 'dashboards.analytics')?.exampleData
}

export async function seedAnalyticsData(
  em: EntityManager,
  scope: AnalyticsSeedScope,
  options: AnalyticsSeedOptions = {},
): Promise<AnalyticsExampleResult> {
  const provider = findAnalyticsExampleData()
  if (!provider) return { orders: 0, customers: 0, products: 0, deals: 0 }
  return provider.seed(em, scope, options)
}
