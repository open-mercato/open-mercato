import { z } from 'zod'
import { anchorIdSchema, tourAnchorParamsSchema } from './anchor'

export const tourAdvanceOnSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click') }),
  z.object({ type: z.literal('next') }),
  z.object({ type: z.literal('route'), route: z.string().min(1) }),
  z.object({ type: z.literal('event'), event: z.string().min(1) }),
])

export type TourAdvanceOn = z.infer<typeof tourAdvanceOnSchema>

export const tourPlacementSchema = z.enum(['top', 'bottom', 'left', 'right', 'auto'])

export const tourStepSchema = z.object({
  key: z.string().min(1),
  anchor: anchorIdSchema,
  anchorParams: tourAnchorParamsSchema.optional(),
  route: z.string().min(1).optional(),
  titleKey: z.string().min(1),
  bodyKey: z.string().min(1).optional(),
  placement: tourPlacementSchema.optional(),
  advanceOn: tourAdvanceOnSchema,
})

export type GuidedTourStep = z.infer<typeof tourStepSchema>

export const tourIdSchema = z.string().regex(/^[a-z][a-z0-9_]*\.[a-z0-9-]+$/)

export const guidedTourSchema = z
  .object({
    id: tourIdSchema,
    version: z.number().int().min(1),
    titleKey: z.string().min(1),
    requiredFeatures: z.array(z.string().min(1)).default([]),
    autoStart: z.boolean().default(false),
    steps: z.array(tourStepSchema).min(1),
  })
  .superRefine((tour, ctx) => {
    const seen = new Set<string>()
    tour.steps.forEach((step, index) => {
      if (seen.has(step.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['steps', index, 'key'],
          message: `Duplicate step key: ${step.key}`,
        })
      }
      seen.add(step.key)
    })
  })

export type GuidedTourDefinition = z.input<typeof guidedTourSchema>

export type ResolvedGuidedTourDefinition = z.output<typeof guidedTourSchema>

export function defineGuidedTours(definitions: GuidedTourDefinition[]): ResolvedGuidedTourDefinition[] {
  const parsed = z.array(guidedTourSchema).parse(definitions)
  const seen = new Set<string>()
  for (const tour of parsed) {
    if (seen.has(tour.id)) {
      throw new Error(`[internal] Duplicate guided tour id: ${tour.id}`)
    }
    seen.add(tour.id)
  }
  return parsed
}
