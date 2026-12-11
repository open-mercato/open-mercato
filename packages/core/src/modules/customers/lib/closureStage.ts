import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerPipelineStage } from '../data/entities'

export type DealClosureOutcome = 'won' | 'lost'

export type PipelineStageSnapshot = {
  id: string
  pipelineId: string
  label: string
  order: number
}

// Stage labels that mark a pipeline as terminal for a given closure outcome. Matching is
// label-based because stages are tenant-configurable rows; see #5107.
export const TERMINAL_PIPELINE_STAGE_LABELS: Record<DealClosureOutcome, ReadonlySet<string>> = {
  won: new Set(['won', 'win', 'closed won', 'closed win']),
  lost: new Set(['lost', 'loose', 'closed lost', 'closed loose']),
}

/**
 * Map a deal status spelling (`win`/`lost`, the AI tool's `won`, or the pre-0.7.1
 * `loose`) to its closure
 * outcome. Case-insensitive because callers such as the AI tool pass free-form model
 * text through, while every persisted status is lower-case.
 */
export function dealClosureOutcomeFromStatus(status: string | null | undefined): DealClosureOutcome | null {
  const normalized = typeof status === 'string' ? status.trim().toLowerCase() : status
  if (normalized === 'win' || normalized === 'won') return 'won'
  if (normalized === 'loose' || normalized === 'lost') return 'lost'
  return null
}

export function normalizePipelineStageLabel(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * The closure outcome a pipeline stage stands for, matched by label the same way
 * `loadClosurePipelineStageSnapshot` finds the terminal stage of an outcome (#5107).
 * A stage-only move into such a stage closes the deal (#12269). Returns null for open
 * stages and for labels outside `TERMINAL_PIPELINE_STAGE_LABELS`.
 */
export function closureOutcomeFromPipelineStageLabel(label: string | null | undefined): DealClosureOutcome | null {
  if (typeof label !== 'string') return null
  const normalized = normalizePipelineStageLabel(label)
  if (TERMINAL_PIPELINE_STAGE_LABELS.won.has(normalized)) return 'won'
  if (TERMINAL_PIPELINE_STAGE_LABELS.lost.has(normalized)) return 'lost'
  return null
}

/**
 * Resolve the terminal stage of the deal's pipeline for a closure outcome, so every
 * writer (command, AI tool preview) agrees on where a closed deal lands (#5107).
 */
export async function loadClosurePipelineStageSnapshot(
  em: EntityManager,
  input: {
    pipelineId: string | null
    closureOutcome: DealClosureOutcome
    tenantId: string
    organizationId: string
  },
): Promise<PipelineStageSnapshot | null> {
  if (!input.pipelineId) return null

  const stages = await findWithDecryption(
    em,
    CustomerPipelineStage,
    {
      pipelineId: input.pipelineId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    },
    { orderBy: { order: 'ASC' } },
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
  const aliases = TERMINAL_PIPELINE_STAGE_LABELS[input.closureOutcome]
  const stage = stages.find((candidate) => aliases.has(normalizePipelineStageLabel(candidate.label)))
  if (!stage) return null
  return {
    id: stage.id,
    pipelineId: stage.pipelineId,
    label: stage.label,
    order: stage.order,
  }
}
