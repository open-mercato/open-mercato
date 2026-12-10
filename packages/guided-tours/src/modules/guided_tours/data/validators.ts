import { z } from 'zod'

export const guidedToursConfigResponseSchema = z.object({
  enabled: z.boolean(),
  embedded: z.object({
    enabled: z.boolean(),
    allowedOrigins: z.array(z.string()),
    navAllowlist: z.array(z.string()),
  }),
  standalone: z.object({
    enabled: z.boolean(),
  }),
  anchorTimeoutMs: z.number().int(),
  moduleVersion: z.string(),
})

export type GuidedToursConfigResponse = z.infer<typeof guidedToursConfigResponseSchema>

export const tourStateStatusSchema = z.enum(['in_progress', 'completed', 'dismissed'])

export type TourStateStatus = z.infer<typeof tourStateStatusSchema>

export const saveTourStateInputSchema = z.object({
  tourVersion: z.number().int().min(1),
  status: tourStateStatusSchema,
  stepKey: z.string().max(128).optional(),
})

export type SaveTourStateInput = z.infer<typeof saveTourStateInputSchema>

export const tourStateResponseSchema = z.object({
  tourId: z.string(),
  tourVersion: z.number().int(),
  status: tourStateStatusSchema,
  stepKey: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  dismissedAt: z.string().nullable(),
  updatedAt: z.string(),
})

export type TourStateResponse = z.infer<typeof tourStateResponseSchema>
