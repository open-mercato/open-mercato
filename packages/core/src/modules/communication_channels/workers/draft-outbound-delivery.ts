import type { WorkerMeta } from '@open-mercato/queue'
import { COMMUNICATION_CHANNELS_QUEUES } from '../lib/queue'
import handleOutboundDelivery from './outbound-delivery'

/** @deprecated earliest-removal=0.13.0 Drains jobs queued before the upgrade; nothing enqueues to this queue any more. */
export const metadata: WorkerMeta = {
  queue: COMMUNICATION_CHANNELS_QUEUES.draftOutbound,
  id: 'communication_channels:draft-outbound-delivery',
  concurrency: 1,
}

export default handleOutboundDelivery
