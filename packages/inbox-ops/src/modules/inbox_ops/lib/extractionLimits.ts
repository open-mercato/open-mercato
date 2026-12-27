import { z } from 'zod'
import { extractedActionSchema, extractionOutputSchema } from '../data/validators'

// Bound newly generated work without changing the public schemas used to
// parse stored extractions and integrations' existing payloads.
const boundedAction = extractedActionSchema.extend({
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
  participants: extractionOutputSchema.shape.participants.max(100),
  proposedActions: z.array(boundedAction).max(20),
  discrepancies: extractionOutputSchema.shape.discrepancies.max(200),
  draftReplies: extractionOutputSchema.shape.draftReplies.max(20),
})
