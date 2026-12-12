import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { channelTeamsHealthCheck } from './lib/health'
import { createChannelTeamsPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer): void {
  container.register({
    channelTeamsHealthCheck: asValue(channelTeamsHealthCheck),
    channelTeamsPrivacyHandler: asFunction(({ em }: { em: EntityManager }) => createChannelTeamsPrivacyHandler(em))
      .scoped()
      .proxy(),
  })
}
