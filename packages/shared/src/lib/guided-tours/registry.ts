import { z } from 'zod'
import { anchorIdSchema } from './anchor'

export const tourAnchorDefinitionSchema = z.object({
  id: anchorIdSchema,
  description: z.string().min(1),
  routes: z.array(z.string().min(1)).min(1),
  params: z.record(z.string(), z.enum(['string', 'number'])).optional(),
  deprecated: z
    .object({
      replacedBy: anchorIdSchema,
      earliestRemoval: z.string().min(1),
    })
    .optional(),
})

export type TourAnchorDefinition = z.infer<typeof tourAnchorDefinitionSchema>

export function defineTourAnchors(definitions: TourAnchorDefinition[]): TourAnchorDefinition[] {
  const parsed = z.array(tourAnchorDefinitionSchema).parse(definitions)
  const seen = new Set<string>()
  for (const definition of parsed) {
    if (seen.has(definition.id)) {
      throw new Error(`[internal] Duplicate tour anchor id: ${definition.id}`)
    }
    seen.add(definition.id)
  }
  return parsed
}
