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

export const guidedTourStepResponseSchema = z.object({
  key: z.string(),
  anchor: z.string(),
  anchorParams: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  route: z.string().optional(),
  titleKey: z.string(),
  bodyKey: z.string().optional(),
  placement: z.enum(['top', 'bottom', 'left', 'right', 'auto']).optional(),
  advanceOn: z.discriminatedUnion('type', [
    z.object({ type: z.literal('click') }),
    z.object({ type: z.literal('next') }),
    z.object({ type: z.literal('route'), route: z.string() }),
    z.object({ type: z.literal('event'), event: z.string() }),
  ]),
})

export type GuidedTourStepResponse = z.infer<typeof guidedTourStepResponseSchema>

export const guidedTourListItemSchema = z.object({
  id: z.string(),
  version: z.number().int(),
  titleKey: z.string(),
  autoStart: z.boolean(),
  stepCount: z.number().int(),
  steps: z.array(guidedTourStepResponseSchema),
  state: tourStateResponseSchema.nullable(),
})

export type GuidedTourListItem = z.infer<typeof guidedTourListItemSchema>

export const guidedTourListResponseSchema = z.object({
  items: z.array(guidedTourListItemSchema),
})

export type GuidedTourListResponse = z.infer<typeof guidedTourListResponseSchema>

export const saveTourStateResponseSchema = z.object({
  state: tourStateResponseSchema,
})

export type SaveTourStateResponse = z.infer<typeof saveTourStateResponseSchema>
