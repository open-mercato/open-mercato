import bullmqMetadata from '@open-mercato/scheduler-trigger-bullmq/package.json' with { type: 'json' }
import { defineSchedulerTriggerProviderRegistration } from '@open-mercato/scheduler/trigger-provider'

// Scheduler trigger providers registered by the consuming application.
// Registration is static and side-effect free so bundlers and standalone server
// traces include only the explicitly registered packages.
//
// Leave OM_SCHEDULER_TRIGGER_PROVIDER unset to keep stock BullMQ / local paths,
// or set it explicitly to a registered provider id (for example
// `open-mercato/bullmq`). Run `yarn generate` after editing this file.
export const schedulerProviders = [
  defineSchedulerTriggerProviderRegistration({
    packageMetadata: bullmqMetadata,
    load: () =>
      import('@open-mercato/scheduler-trigger-bullmq').then(
        ({ schedulerTriggerProvider }) => schedulerTriggerProvider,
      ),
  }),
]
