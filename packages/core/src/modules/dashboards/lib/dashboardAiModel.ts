import type { generateObject } from 'ai'
import type { AwilixContainer } from 'awilix'
import { resolveOptionalAiModelFactory, type AiModelFactoryService } from '@open-mercato/shared/lib/ai/model-factory'

type DashboardModel = Parameters<typeof generateObject>[0]['model']

export function resolveDashboardAiModel(
  container: AwilixContainer,
  createModelFactory?: (container: AwilixContainer) => AiModelFactoryService,
): DashboardModel | null {
  const factory = createModelFactory
    ? createModelFactory(container)
    : resolveOptionalAiModelFactory(container)
  if (!factory) return null
  try {
    return factory.resolveModel({ moduleId: 'dashboards' }).model as DashboardModel
  } catch {
    return null
  }
}
