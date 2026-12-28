import localMetadata from '@open-mercato/scheduler-provider-local/package.json' with { type: 'json' }
import bullmqMetadata from '@open-mercato/scheduler-provider-bullmq/package.json' with { type: 'json' }
import postgresMetadata from '@open-mercato/scheduler-provider-postgres/package.json' with { type: 'json' }
import { defineSchedulerTriggerProviderRegistration } from '@open-mercato/scheduler/trigger-provider'

// Scheduler trigger providers registered by the consuming application.
// Registration is static and side-effect free so bundlers and standalone server
// traces include only the explicitly registered packages.
//
// Leave OM_SCHEDULER_TRIGGER_PROVIDER unset to keep stock local / BullMQ paths,
// or set it explicitly to a registered provider id (for example
// `open-mercato/local`, `open-mercato/bullmq`, or `open-mercato/postgres`).
// Run `yarn generate` after editing this file.
export const schedulerProviders = [
  defineSchedulerTriggerProviderRegistration({
    packageMetadata: localMetadata,
    load: () =>
      import('@open-mercato/scheduler-provider-local').then(
        ({ schedulerTriggerProvider }) => schedulerTriggerProvider,
      ),
  }),
  defineSchedulerTriggerProviderRegistration({
    packageMetadata: bullmqMetadata,
    load: () =>
      import('@open-mercato/scheduler-provider-bullmq').then(
        ({ schedulerTriggerProvider }) => schedulerTriggerProvider,
      ),
  }),
  defineSchedulerTriggerProviderRegistration({
    packageMetadata: postgresMetadata,
    load: () =>
      import('@open-mercato/scheduler-provider-postgres').then(
        ({ schedulerTriggerProvider }) => schedulerTriggerProvider,
      ),
  }),
]
