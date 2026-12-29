import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { isEmailDeliveryDisabled } from '@open-mercato/shared/lib/email/config'
import type { CommunicationChannel } from '../data/entities'
import { TEST_SEED_PROVIDER_KEY } from './test-seed'

export function isChannelEmailDeliveryDisabled(
  channel: Pick<CommunicationChannel, 'channelType' | 'providerKey'>,
): boolean {
  if (channel.channelType !== 'email') return false
  if (isEmailDeliveryDisabled()) return true

  return parseBooleanWithDefault(process.env.OM_TEST_MODE, false)
    && channel.providerKey !== TEST_SEED_PROVIDER_KEY
}
