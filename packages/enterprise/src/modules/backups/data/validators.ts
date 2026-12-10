import { z } from 'zod'

export const BACKUPS_SCHEDULE_RESOURCE_KIND = 'backups.schedule'

export const backupRunStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'interrupted',
  'expired',
  'deleted',
])

export const backupRunTriggerSchema = z.enum(['schedule', 'manual', 'cli'])

export const backupVerifyStatusSchema = z.enum(['none', 'running', 'passed', 'failed'])

export const backupConsistencySchema = z.enum(['single-snapshot', 'quiesced', 'multi-snapshot'])

export const backupCreateRunSchema = z
  .object({
    label: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional(),
  })
  .strict()

export type BackupCreateRunInput = z.infer<typeof backupCreateRunSchema>

export const backupListRunsQuerySchema = z.object({
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().trim().min(1).max(256).optional(),
  status: backupRunStatusSchema.optional(),
})

export type BackupListRunsQuery = z.infer<typeof backupListRunsQuerySchema>

export const backupSchedulePresetSchema = z.enum(['daily', 'twice_daily', 'weekly', 'custom'])

export type BackupSchedulePreset = z.infer<typeof backupSchedulePresetSchema>

export const backupScheduleItemInputSchema = z
  .object({
    id: z.string().uuid().optional(),
    enabled: z.boolean(),
    preset: backupSchedulePresetSchema,
    cron: z.string().trim().min(1).max(100),
    timezone: z.literal('UTC').default('UTC'),
    verifyAfter: z.boolean().default(false),
  })
  .strict()

export type BackupScheduleItemInput = z.infer<typeof backupScheduleItemInputSchema>

export const backupPutSchedulesSchema = z
  .object({
    schedules: z.array(backupScheduleItemInputSchema).min(1).max(10),
    expectedVersions: z.array(z.object({ id: z.string().uuid(), updatedAt: z.string().datetime() }).strict()).max(100).optional(),
  })
  .strict()

export type BackupPutSchedulesInput = z.infer<typeof backupPutSchedulesSchema>

export const backupRunIdParamSchema = z.object({
  id: z.string().uuid(),
})
