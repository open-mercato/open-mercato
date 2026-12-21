import { z } from 'zod'

export const BACKUPS_SCHEDULE_RESOURCE_KIND = 'backups.schedule'
export const MAX_BACKUP_SCHEDULES = 20

const DESTINATION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

export const backupDestinationIdSchema = z
  .string()
  .trim()
  .regex(DESTINATION_ID_RE, 'Destination identifier must be a lowercase slug (a-z, 0-9, -, _).')
  .refine((value) => value !== 'all' && value !== '__foreign__', {
    message: 'Destination identifier uses a reserved keyword.',
  })

export const backupListDestinationFilterSchema = z.union([
  z.literal('__foreign__'),
  backupDestinationIdSchema,
])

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
    destinationId: backupDestinationIdSchema.optional(),
    destinationIds: z.array(backupDestinationIdSchema).min(1).max(20).optional(),
  })
  .strict()
  .refine((v) => !(v.destinationId && v.destinationIds), {
    message: 'Specify either destinationId or destinationIds, not both.',
  })

export type BackupCreateRunInput = z.infer<typeof backupCreateRunSchema>

export const backupListRunsQuerySchema = z.object({
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().trim().min(1).max(256).optional(),
  status: backupRunStatusSchema.optional(),
  destinationId: backupListDestinationFilterSchema.optional(),
})

export type BackupListRunsQuery = z.infer<typeof backupListRunsQuerySchema>

export const backupSchedulePresetSchema = z.enum(['daily', 'twice_daily', 'weekly', 'custom'])

export type BackupSchedulePreset = z.infer<typeof backupSchedulePresetSchema>

export const backupScheduleItemInputSchema = z
  .object({
    id: z.string().uuid().optional(),
    destinationId: backupDestinationIdSchema.optional(),
    label: z.string().trim().max(80).nullable().optional(),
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
    schedules: z.array(backupScheduleItemInputSchema).min(0).max(MAX_BACKUP_SCHEDULES),
    expectedVersions: z.array(z.object({ id: z.string().uuid(), updatedAt: z.string().datetime() }).strict()).max(100).optional(),
  })
  .strict()

export type BackupPutSchedulesInput = z.infer<typeof backupPutSchedulesSchema>

export const backupRunIdParamSchema = z.object({
  id: z.string().uuid(),
})
