import { z } from 'zod'
import { extractedActionSchema, extractionOutputSchema } from '../data/validators'

// Bound newly generated work without changing the public schemas used to
// parse stored extractions and integrations' existing payloads.
const confidence = z.number().transform((value) => Math.max(0, Math.min(1, value)))
const boundedAction = extractedActionSchema.extend({
  confidence,
  description: z.string().max(4096),
  payloadJson: extractedActionSchema.shape.payloadJson.max(204800).refine((encoded) => {
    try {
      const payload = JSON.parse(encoded)
      return payload && typeof payload === 'object' && !Array.isArray(payload)
        && Object.values(payload).every((value) => !Array.isArray(value) || value.length <= 100)
    } catch {
      return false
    }
  }, 'Invalid or oversized action payload'),
})

export const boundedExtractionSchema = extractionOutputSchema.extend({
  confidence,
  summary: z.string().max(16000),
  participants: extractionOutputSchema.shape.participants.max(100),
  proposedActions: z.array(boundedAction).max(20),
  discrepancies: extractionOutputSchema.shape.discrepancies.max(200),
  draftReplies: z.array(extractionOutputSchema.shape.draftReplies.element.extend({
    body: z.string().max(50000), subject: z.string().max(500),
  })).max(20),
})
