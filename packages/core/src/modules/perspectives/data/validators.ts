import { z } from 'zod'
import type { PerspectiveSettings } from '@open-mercato/shared/modules/perspectives/types'

export const PERSPECTIVE_MAX_PAGE_SIZE = 100

const clampPageSize = (value: unknown): unknown =>
  typeof value === 'number' && Number.isInteger(value) && value > PERSPECTIVE_MAX_PAGE_SIZE
    ? PERSPECTIVE_MAX_PAGE_SIZE
    : value

export const perspectiveSettingsSchema: z.ZodType<PerspectiveSettings> = z.object({
  columnOrder: z.array(z.string().min(1)).max(120).optional(),
  columnVisibility: z.record(z.string(), z.boolean()).optional(),
  // User-resized column widths in pixels, keyed by column id (#1835). Clamped to
  // the same [60, 900] bound the client enforces so a saved perspective cannot
  // carry a column width that collapses or blows out the table.
  columnSizing: z.record(z.string().min(1), z.number().int().min(60).max(900)).optional(),
  recordWatch: z.object({
    hours: z.number().int().min(1).max(8760),
    reviewedIds: z.array(z.string().uuid()).max(10000),
  }).optional(),
  filters: z.record(z.string(), z.unknown()).optional(),
  sorting: z
    .array(z.object({ id: z.string().min(1), desc: z.boolean().optional() }))
    .max(20)
    .optional(),
  pageSize: z.preprocess(clampPageSize, z.number().int().positive().max(PERSPECTIVE_MAX_PAGE_SIZE)).optional(),
  searchValue: z.string().max(200).optional(),
})

export type { PerspectiveSettings }

export const perspectiveSaveSchema = z.object({
  perspectiveId: z.string().uuid().optional(),
  name: z.string().min(1).max(120),
  settings: perspectiveSettingsSchema,
  isDefault: z.boolean().optional(),
  applyToRoles: z.array(z.string().uuid()).optional(),
  clearRoleIds: z.array(z.string().uuid()).optional(),
  roleExpectedUpdatedAtByRoleId: z.record(z.string().uuid(), z.string().min(1).nullable()).optional(),
  roleExpectedUpdatedAtByPerspectiveId: z.record(z.string().uuid(), z.string().min(1).nullable()).optional(),
  setRoleDefault: z.boolean().optional(),
  createOnly: z.boolean().optional(),
})

export const perspectiveDeleteSchema = z.object({
  force: z.boolean().optional(),
})

export const rolePerspectiveSaveSchema = z.object({
  roleIds: z.array(z.string().uuid()).min(1),
  name: z.string().min(1).max(120),
  settings: perspectiveSettingsSchema,
  setDefault: z.boolean().optional(),
})

export type PerspectiveSaveInput = z.infer<typeof perspectiveSaveSchema>
export type RolePerspectiveSaveInput = z.infer<typeof rolePerspectiveSaveSchema>
