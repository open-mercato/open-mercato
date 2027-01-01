import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'

export async function contactPointRequestResources() {
  const container = await createRequestContainer()
  return { container, em: container.resolve<EntityManager>('em') }
}
