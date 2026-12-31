import { boundedExtractionSchema } from '../extractionLimits'

const action = { actionType: 'create_order', description: 'Order', confidence: -2, payloadJson: '{}' }
const output = {
  participants: [], summary: 'Order', confidence: 95, discrepancies: [], draftReplies: [], proposedActions: [action],
}

describe('generated extraction limits', () => {
  it('normalizes confidence at proposal and action level before storage', () => {
    const parsed = boundedExtractionSchema.parse(output)
    expect(parsed.confidence).toBe(1)
    expect(parsed.proposedActions[0].confidence).toBe(0)
  })

  it.each([
    { summary: 'x'.repeat(16001) },
    { proposedActions: [{ ...action, description: 'x'.repeat(4097) }] },
    { proposedActions: [{ ...action, payloadJson: JSON.stringify({ lines: Array(101).fill({}) }) }] },
    { draftReplies: [{ to: 'recipient@example.org', subject: 'Reply', body: 'x'.repeat(50001) }] },
  ])('rejects oversized generated fields (%#)', (fields) => {
    expect(boundedExtractionSchema.safeParse({ ...output, ...fields }).success).toBe(false)
  })
})
