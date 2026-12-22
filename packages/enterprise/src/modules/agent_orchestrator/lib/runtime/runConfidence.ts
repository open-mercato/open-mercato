import { deriveEnvelopeConfidence } from '../../data/proposalEnvelope'
import type { AgentResult } from '../../data/validators'

/**
 * The confidence stamped on the run row. A proposal reports its envelope's; a
 * research result reports one only when the agent's own output states it as a
 * 0–1 `confidence` (a decision-style researcher), otherwise the run has none.
 */
export function deriveRunConfidence(result: AgentResult): number | null {
  if (result.kind === 'proposal') return deriveEnvelopeConfidence(result.proposal)
  if (result.kind !== 'research') return null
  const data = result.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const value = (data as Record<string, unknown>).confidence
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return null
  return value
}
