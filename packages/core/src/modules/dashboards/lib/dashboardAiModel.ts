import type { createModelFactory } from '@open-mercato/ai-assistant'
import type { generateObject } from 'ai'
import type { AwilixContainer } from 'awilix'

type ModelFactoryBuilder = typeof createModelFactory
type DashboardAiModel = Parameters<typeof generateObject>[0]['model']

export async function resolveDashboardAiModel(
  container: AwilixContainer,
  factoryBuilder?: ModelFactoryBuilder,
): Promise<DashboardAiModel | null> {
  try {
    const buildFactory = factoryBuilder ?? (await import('@open-mercato/ai-assistant')).createModelFactory
    return buildFactory(container).resolveModel({ moduleId: 'dashboards' }).model as DashboardAiModel
  } catch {
    return null
  }
}
