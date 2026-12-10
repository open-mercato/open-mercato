import { tryResolve, type SoftResolver } from '../di/tryResolve'

export interface AiModelFactoryService {
  resolveModel(input: { moduleId: string }): { model: unknown }
}

export function resolveOptionalAiModelFactory(container: SoftResolver): AiModelFactoryService | undefined {
  return tryResolve<AiModelFactoryService>(container, 'aiModelFactory')
}
