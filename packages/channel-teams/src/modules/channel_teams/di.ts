import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { channelTeamsHealthCheck } from './lib/health'

export function register(container: AppContainer): void {
  container.register({
    channelTeamsHealthCheck: asValue(channelTeamsHealthCheck),
  })
}
