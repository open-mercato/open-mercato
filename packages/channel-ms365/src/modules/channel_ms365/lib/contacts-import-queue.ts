import { z } from 'zod'
import { createModuleQueue, type Queue } from '@open-mercato/queue'

export const CONTACTS_IMPORT_QUEUE = 'channel-ms365-contacts-import'
export const CONTACTS_IMPORT_RETENTION_QUEUE = 'channel-ms365-contacts-import-retention'
export const CONTACTS_IMPORT_JOB_TYPE = 'channel_ms365.contacts_import'
export const CONTACTS_IMPORT_RECHECK_DELAY_MS = 60_000
export const CONTACTS_IMPORT_DEFAULT_CONCURRENCY = 4
export const CONTACTS_IMPORT_MAX_CONCURRENCY = 20
export const CONTACTS_IMPORT_MAX_STALLED_COUNT = 1
export const CONTACTS_IMPORT_CONCURRENCY_ENV = 'OM_CHANNEL_MS365_CONTACTS_IMPORT_CONCURRENCY'

export const contactsImportJobScopeSchema = z.object({
  tenantId: z.guid(),
  organizationId: z.guid(),
  userId: z.guid(),
})

export const contactsImportJobPayloadSchema = z.object({
  importId: z.guid(),
  scope: contactsImportJobScopeSchema,
  recheck: z.literal(true).optional(),
})

export type ContactsImportJobScope = z.infer<typeof contactsImportJobScopeSchema>
export type ContactsImportJobPayload = z.infer<typeof contactsImportJobPayloadSchema>

export const contactsImportRetentionJobPayloadSchema = z.object({
  tenantId: z.guid(),
  organizationId: z.guid(),
})

export type ContactsImportRetentionJobPayload = z.infer<typeof contactsImportRetentionJobPayloadSchema>

export function resolveContactsImportConcurrency(raw: string | undefined = process.env[CONTACTS_IMPORT_CONCURRENCY_ENV]): number {
  const parsed = Number.parseInt((raw ?? '').trim(), 10)
  if (!Number.isFinite(parsed) || parsed < 1) return CONTACTS_IMPORT_DEFAULT_CONCURRENCY
  return Math.min(parsed, CONTACTS_IMPORT_MAX_CONCURRENCY)
}

let cachedQueue: Queue<ContactsImportJobPayload> | null = null

export function getContactsImportQueue(): Queue<ContactsImportJobPayload> {
  if (!cachedQueue) {
    cachedQueue = createModuleQueue<ContactsImportJobPayload>(CONTACTS_IMPORT_QUEUE, {
      concurrency: resolveContactsImportConcurrency(),
      attempts: 1,
      maxStalledCount: CONTACTS_IMPORT_MAX_STALLED_COUNT,
    })
  }
  return cachedQueue
}

export function resetContactsImportQueueForTests(): void {
  cachedQueue = null
}

export async function enqueueContactsImportJob(payload: ContactsImportJobPayload): Promise<string> {
  const parsed = contactsImportJobPayloadSchema.parse({
    importId: payload.importId,
    scope: payload.scope,
  })
  return getContactsImportQueue().enqueue(parsed, { jobType: CONTACTS_IMPORT_JOB_TYPE })
}

export async function enqueueContactsImportRecheck(payload: ContactsImportJobPayload): Promise<string> {
  const parsed = contactsImportJobPayloadSchema.parse({
    importId: payload.importId,
    scope: payload.scope,
    recheck: true,
  })
  return getContactsImportQueue().enqueue(parsed, {
    jobType: CONTACTS_IMPORT_JOB_TYPE,
    delayMs: CONTACTS_IMPORT_RECHECK_DELAY_MS,
  })
}
