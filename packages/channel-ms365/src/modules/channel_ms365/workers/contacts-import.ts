import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { ContactsAccessDeps } from '../lib/contacts-access'
import {
  handleContactsImportAbandoned,
  type ContactsImportAbandonedInfo,
} from '../lib/contacts-import-abandoned'
import {
  CONTACTS_IMPORT_MAX_STALLED_COUNT,
  CONTACTS_IMPORT_QUEUE,
  resolveContactsImportConcurrency,
} from '../lib/contacts-import-queue'
import {
  runContactsImport,
  type ContactsImportCommandBus,
  type ContactsImportMatchService,
  type ContactsImportProgressPort,
  type ContactsImportRbacPort,
} from '../lib/contacts-import-runner'

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
  container?: AwilixContainer
}

export async function onContactsImportJobAbandoned(payload: unknown, info: ContactsImportAbandonedInfo): Promise<void> {
  await handleContactsImportAbandoned(payload, info)
}

export const metadata: WorkerMeta = {
  queue: CONTACTS_IMPORT_QUEUE,
  id: 'channel_ms365:contacts-import',
  concurrency: resolveContactsImportConcurrency(),
  maxStalledCount: CONTACTS_IMPORT_MAX_STALLED_COUNT,
  onJobAbandoned: onContactsImportJobAbandoned,
}

async function resolveCommandContainer(ctx: HandlerContext): Promise<AwilixContainer> {
  if (ctx.container) return ctx.container
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  return createRequestContainer()
}

export default async function handle(job: QueuedJob<unknown>, ctx: HandlerContext): Promise<void> {
  const em = ctx.resolve<EntityManager>('em').fork()
  await runContactsImport(job.payload, {
    em,
    commandContainer: await resolveCommandContainer(ctx),
    progressService: tryResolve<ContactsImportProgressPort>(ctx, 'progressService') ?? null,
    commandBus: tryResolve<ContactsImportCommandBus>(ctx, 'commandBus') ?? null,
    rbacService: tryResolve<ContactsImportRbacPort>(ctx, 'rbacService') ?? null,
    matchService: tryResolve<ContactsImportMatchService>(ctx, 'customerContactMatchService') ?? null,
    credentialsService:
      tryResolve<NonNullable<ContactsAccessDeps['credentialsService']>>(ctx, 'integrationCredentialsService') ?? null,
  })
}
