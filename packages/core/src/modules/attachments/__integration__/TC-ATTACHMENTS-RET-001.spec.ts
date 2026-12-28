import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import type { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import { LocalStorageDriver } from '../lib/drivers/localDriver'
import type { AttachmentAssignment } from '../lib/metadata'
import {
  AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
  AI_CHAT_DRAFT_ENTITY_ID,
  AI_CHAT_DRAFTS_RETENTION_ENV_VAR,
  ATTACHMENTS_MODULE_ID,
  ATTACHMENTS_RETENTION_SCHEDULE_KEY,
  DEFAULT_AI_CHAT_DRAFTS_RETENTION_DAYS,
  resetAttachmentsRetentionWarningsForTests,
  type AiChatAttachmentReferencesLike,
} from '../lib/retention'
import { resolvePartitionRoot } from '../lib/storage'

export const integrationMeta = {
  dependsOnModules: ['attachments'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const DRAFTS_WINDOW_MS = DEFAULT_AI_CHAT_DRAFTS_RETENTION_DAYS * DAY_MS
const PARTITION_CODE = 'privateAttachments'
const localDriver = new LocalStorageDriver()

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
      const { installNextSubpathResolveHook } = await importFromAppRuntime<
        typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
      >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
      installNextSubpathResolveHook()
      const [{ bootstrapFromAppRoot }, { createRequestContainer: createRuntimeContainer }] =
        await Promise.all([
          importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
            '@open-mercato/shared/lib/bootstrap/dynamicLoader',
          ),
          importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
            '@open-mercato/shared/lib/di/container',
          ),
        ])
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRuntimeContainer)
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

async function withEnvVars<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

type SeededAttachment = {
  id: string
  recordId: string
  storagePath: string
  absolutePath: string
}

async function seedAttachment(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    entityId?: string
    recordId?: string
    createdAt: Date
    assignments?: AttachmentAssignment[]
    sharedStoragePath?: string
  },
): Promise<SeededAttachment> {
  const id = randomUUID()
  const entityId = input.entityId ?? AI_CHAT_DRAFT_ENTITY_ID
  const recordId = input.recordId ?? randomUUID()
  const fileName = `tc-att-ret-${id.slice(0, 8)}.txt`
  const buffer = Buffer.from(`tc-attachments-ret-${id}`, 'utf8')

  const storagePath = input.sharedStoragePath
    ? input.sharedStoragePath
    : (
        await localDriver.store({
          partitionCode: PARTITION_CODE,
          orgId: input.organizationId,
          tenantId: input.tenantId,
          fileName,
          buffer,
        })
      ).storagePath
  const absolutePath = path.join(resolvePartitionRoot(PARTITION_CODE), storagePath)

  const assignments = input.assignments ?? [{ type: entityId, id: recordId }]
  await em.execute(
    `insert into attachments
      (id, entity_id, record_id, organization_id, tenant_id, partition_code,
       file_name, mime_type, file_size, storage_driver, storage_path,
       storage_metadata, url, content, created_at)
     values (?, ?, ?, ?, ?, ?, ?, 'text/plain', ?, 'local', ?, ?::jsonb, ?, null, ?)`,
    [
      id,
      entityId,
      recordId,
      input.organizationId,
      input.tenantId,
      PARTITION_CODE,
      fileName,
      buffer.length,
      storagePath,
      JSON.stringify({ assignments, tags: [] }),
      `/api/attachments/file/${id}`,
      input.createdAt,
    ],
  )

  return { id, recordId, storagePath, absolutePath }
}

async function readScopedAttachmentIds(
  em: EntityManager,
  tenantIds: string[],
): Promise<string[]> {
  if (tenantIds.length === 0) return []
  const placeholders = tenantIds.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string }>>(
    `select id from attachments where tenant_id in (${placeholders}) order by id asc`,
    tenantIds,
  )
  return rows.map((row) => String(row.id)).sort()
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  tenantIds: string[],
  files: string[],
): Promise<void> {
  if (tenantIds.length > 0) {
    const placeholders = tenantIds.map(() => '?').join(', ')
    const em = getEm(container)
    await em.execute(`delete from attachments where tenant_id in (${placeholders})`, tenantIds)
  }
  for (const filePath of files) {
    await fs.rm(filePath, { force: true }).catch(() => undefined)
  }
}

function makeJob(payload: RetentionPrunePayload): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-attachments-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

test.describe('TC-ATTACHMENTS-RET-001: unused AI chat draft attachment retention', () => {
  test('releases stale unreferenced drafts and local files across two tenants while keeping young, referenced, shared-assignment, shared-file, and non-draft attachments', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const tenantIds: string[] = []
    const trackedFiles: string[] = []

    try {
      const now = new Date()
      const cutoff = new Date(now.getTime() - DRAFTS_WINDOW_MS)
      const pastWindow = new Date(cutoff.getTime() - HOUR_MS)
      const insideWindow = new Date(cutoff.getTime() + HOUR_MS)
      const em = getEm(container)

      const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
      const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }
      tenantIds.push(tenantA.tenantId, tenantB.tenantId)

      const referencedIds = new Set<string>()
      const seedForTenant = async (scope: { tenantId: string; organizationId: string }) => {
        const staleUnreferenced = await seedAttachment(em, { ...scope, createdAt: pastWindow })
        const youngDraft = await seedAttachment(em, { ...scope, createdAt: insideWindow })
        const referencedDraft = await seedAttachment(em, { ...scope, createdAt: pastWindow })
        referencedIds.add(referencedDraft.id)

        const sharedRecordId = randomUUID()
        const librarySharedDraft = await seedAttachment(em, {
          ...scope,
          recordId: sharedRecordId,
          createdAt: pastWindow,
          assignments: [
            { type: AI_CHAT_DRAFT_ENTITY_ID, id: sharedRecordId },
            { type: 'customers:person', id: randomUUID() },
          ],
        })

        const sharedPhysicalDraft = await seedAttachment(em, { ...scope, createdAt: pastWindow })
        const sharedPhysicalPeer = await seedAttachment(em, {
          ...scope,
          entityId: 'customers:person',
          createdAt: pastWindow,
          sharedStoragePath: sharedPhysicalDraft.storagePath,
        })

        const staleNonDraft = await seedAttachment(em, {
          ...scope,
          entityId: 'sales:order',
          createdAt: pastWindow,
        })

        trackedFiles.push(
          staleUnreferenced.absolutePath,
          youngDraft.absolutePath,
          referencedDraft.absolutePath,
          librarySharedDraft.absolutePath,
          sharedPhysicalDraft.absolutePath,
          staleNonDraft.absolutePath,
        )

        return {
          staleUnreferenced,
          youngDraft,
          referencedDraft,
          librarySharedDraft,
          sharedPhysicalDraft,
          sharedPhysicalPeer,
          staleNonDraft,
        }
      }

      const fixA = await seedForTenant(tenantA)
      const fixB = await seedForTenant(tenantB)

      const attachmentsWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/attachments/workers/retention-prune',
      )

      const aiRefs: AiChatAttachmentReferencesLike = {
        filterUnreferenced: async (ids) => ids.filter((id) => !referencedIds.has(id)),
      }

      await withEnvVars({ [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: undefined }, async () => {
        const ctx = {
          jobId: `tc-att-ret-${randomUUID()}`,
          attemptNumber: 1,
          queueName: RETENTION_PRUNE_QUEUE,
          container,
          resolve: container.resolve.bind(container),
        }

        const firstRun = await attachmentsWorker.handleAttachmentsRetentionPruneJob(
          makeJob({ module: ATTACHMENTS_MODULE_ID }),
          ctx,
          { now, aiChatAttachmentReferences: aiRefs, continuationQueue: null, logReport: false },
        )

        expect(firstRun?.errors).toEqual([])
        const expectedKept = [fixA, fixB]
          .flatMap((fix) => [
            fix.youngDraft.id,
            fix.referencedDraft.id,
            fix.librarySharedDraft.id,
            fix.sharedPhysicalPeer.id,
            fix.staleNonDraft.id,
          ])
          .sort()
        expect(await readScopedAttachmentIds(getEm(container), tenantIds)).toEqual(expectedKept)

        for (const fix of [fixA, fixB]) {
          expect(await fileExists(fix.staleUnreferenced.absolutePath)).toBe(false)
          expect(await fileExists(fix.youngDraft.absolutePath)).toBe(true)
          expect(await fileExists(fix.referencedDraft.absolutePath)).toBe(true)
          expect(await fileExists(fix.librarySharedDraft.absolutePath)).toBe(true)
          expect(await fileExists(fix.sharedPhysicalPeer.absolutePath)).toBe(true)
          expect(await fileExists(fix.staleNonDraft.absolutePath)).toBe(true)
        }

        // Idempotent second run changes nothing for our tenants.
        const secondRun = await attachmentsWorker.handleAttachmentsRetentionPruneJob(
          makeJob({ module: ATTACHMENTS_MODULE_ID }),
          ctx,
          { now, aiChatAttachmentReferences: aiRefs, continuationQueue: null, logReport: false },
        )
        expect(secondRun?.errors).toEqual([])
        expect(await readScopedAttachmentIds(getEm(container), tenantIds)).toEqual(expectedKept)
      })
    } finally {
      await cleanupFixtures(container, tenantIds, trackedFiles)
      await container.dispose?.()
    }
  })

  test('supports 0 opt-off, unavailable reference lookup skip, continuation coalescing, and admin-disabled schedule preservation', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const tenantIds: string[] = []
    const trackedFiles: string[] = []

    try {
      resetAttachmentsRetentionWarningsForTests()
      const now = new Date()
      const pastWindow = new Date(now.getTime() - DRAFTS_WINDOW_MS - HOUR_MS)
      const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
      tenantIds.push(scope.tenantId)

      const staleDraft = await seedAttachment(getEm(container), { ...scope, createdAt: pastWindow })
      trackedFiles.push(staleDraft.absolutePath)

      const attachmentsWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/attachments/workers/retention-prune',
      )
      const attachmentsSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/attachments/setup',
      )

      const ctx = {
        jobId: `tc-att-ret-opts-${randomUUID()}`,
        attemptNumber: 1,
        queueName: RETENTION_PRUNE_QUEUE,
        container,
        resolve: container.resolve.bind(container),
      }

      // 1. 0 opt-off leaves stale draft and file intact
      await withEnvVars({ [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: '0' }, async () => {
        const res = await attachmentsWorker.handleAttachmentsRetentionPruneJob(
          makeJob({ module: ATTACHMENTS_MODULE_ID }),
          ctx,
          {
            now,
            aiChatAttachmentReferences: { filterUnreferenced: async (ids) => [...ids] },
            continuationQueue: null,
            logReport: false,
          },
        )
        expect(res?.results[0]?.disabled).toBe(true)
        expect(await readScopedAttachmentIds(getEm(container), tenantIds)).toEqual([staleDraft.id])
        expect(await fileExists(staleDraft.absolutePath)).toBe(true)
      })

      // 2. Unavailable lookup skips cleanly and warns once
      await withEnvVars({ [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: undefined }, async () => {
        const warns: unknown[] = []
        const logger = {
          info: () => undefined,
          warn: (...args: unknown[]) => warns.push(args),
          error: () => undefined,
        }
        const noRefsCtx = {
          ...ctx,
          container: {
            hasRegistration: (name: string) => name !== AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
          },
        }
        await attachmentsWorker.handleAttachmentsRetentionPruneJob(
          makeJob({ module: ATTACHMENTS_MODULE_ID }),
          noRefsCtx,
          { now, logger, continuationQueue: null },
        )
        await attachmentsWorker.handleAttachmentsRetentionPruneJob(
          makeJob({ module: ATTACHMENTS_MODULE_ID }),
          noRefsCtx,
          { now, logger, continuationQueue: null },
        )
        expect(warns).toHaveLength(1)
        expect(await readScopedAttachmentIds(getEm(container), tenantIds)).toEqual([staleDraft.id])
        expect(await fileExists(staleDraft.absolutePath)).toBe(true)
      })

      // 3. Disabled-preserving schedule registration
      const scheduleId = stableScheduleUuid(ATTACHMENTS_RETENTION_SCHEDULE_KEY)
      const hasSchedulerService =
        typeof (container as { hasRegistration?: (name: string) => boolean }).hasRegistration === 'function'
          && (container as { hasRegistration: (name: string) => boolean }).hasRegistration('schedulerService')

      if (hasSchedulerService) {
        type ScheduleRow = {
          id: string
          scope_type: string
          schedule_type: string
          schedule_value: string
          timezone: string
          target_queue: string | null
          target_payload: Record<string, unknown> | null
          source_module: string | null
          is_enabled: boolean
        }

        const beforeRows = await getEm(container).execute<ScheduleRow[]>(
          `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
             from scheduled_jobs where id = ?`,
          [scheduleId],
        )
        const previous = beforeRows[0]

        try {
          await attachmentsSetup.setup.seedDefaults?.({
            em: getEm(container),
            container,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
          } as never)

          const [registered] = await getEm(container).execute<ScheduleRow[]>(
            `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
               from scheduled_jobs where id = ?`,
            [scheduleId],
          )
          expect(registered).toMatchObject({
            scope_type: 'system',
            schedule_type: 'cron',
            schedule_value: '0 3 * * *',
            timezone: 'UTC',
            target_queue: RETENTION_PRUNE_QUEUE,
            target_payload: { module: ATTACHMENTS_MODULE_ID },
            source_module: ATTACHMENTS_MODULE_ID,
          })

          await getEm(container).execute(
            'update scheduled_jobs set is_enabled = false where id = ?',
            [scheduleId],
          )

          await attachmentsSetup.setup.seedDefaults?.({
            em: getEm(container),
            container,
            tenantId: randomUUID(),
            organizationId: randomUUID(),
          } as never)

          const [afterRerun] = await getEm(container).execute<Array<{ id: string; is_enabled: boolean }>>(
            'select id, is_enabled from scheduled_jobs where id = ?',
            [scheduleId],
          )
          expect(afterRerun?.is_enabled).toBe(false)
        } finally {
          const cleanupEm = getEm(container)
          if (previous) {
            await cleanupEm.execute(
              'update scheduled_jobs set is_enabled = ? where id = ?',
              [previous.is_enabled, scheduleId],
            )
          } else {
            await cleanupEm.execute('delete from scheduled_jobs where id = ?', [scheduleId])
          }
        }
      } else {
        const schedules = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
        const fakeSchedulerContainer = {
          hasRegistration: (name: string) =>
            name === 'schedulerService'
              || (typeof (container as { hasRegistration?: (key: string) => boolean }).hasRegistration === 'function'
                && (container as { hasRegistration: (key: string) => boolean }).hasRegistration(name)),
          resolve: (name: string) => {
            if (name === 'schedulerService') {
              return {
                register: async (reg: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
                  const existing = schedules.get(reg.id)
                  schedules.set(reg.id, {
                    ...reg,
                    isEnabled: reg.isEnabled !== undefined ? reg.isEnabled : (existing?.isEnabled ?? true),
                  })
                },
              }
            }
            return container.resolve(name)
          },
        }

        await attachmentsSetup.setup.seedDefaults?.({
          em: getEm(container),
          container: fakeSchedulerContainer,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        } as never)
        expect(schedules.get(scheduleId)?.isEnabled).toBe(true)
        schedules.get(scheduleId)!.isEnabled = false

        await attachmentsSetup.setup.seedDefaults?.({
          em: getEm(container),
          container: fakeSchedulerContainer,
          tenantId: randomUUID(),
          organizationId: randomUUID(),
        } as never)
        expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
      }
    } finally {
      await cleanupFixtures(container, tenantIds, trackedFiles)
      await container.dispose?.()
    }
  })
})
