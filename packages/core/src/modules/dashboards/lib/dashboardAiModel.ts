import type { generateObject } from 'ai'
import type { AwilixContainer } from 'awilix'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'

type DashboardModel = Parameters<typeof generateObject>[0]['model']
type ModelFactory = { resolveModel(input: { moduleId: string }): { model: unknown } }

export function resolveDashboardAiModel(
  container: AwilixContainer,
  createModelFactory?: (container: AwilixContainer) => ModelFactory,
): DashboardModel | null {
  const factory = createModelFactory
    ? createModelFactory(container)
    : tryResolve<ModelFactory>(container, 'aiModelFactory')
  if (!factory) return null
  try {
    return factory.resolveModel({ moduleId: 'dashboards' }).model as DashboardModel
  } catch {
    return null
  }
}
