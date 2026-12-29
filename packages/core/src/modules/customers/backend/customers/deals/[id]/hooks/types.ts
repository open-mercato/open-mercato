export type DealAssociation = {
  id: string
  label: string
  subtitle: string | null
  kind: 'person' | 'company'
  isPrimary?: boolean
}

export type PipelineStageInfo = {
  id: string
  label: string
  order: number
  defaultProbability?: number | null
  color: string | null
  icon: string | null
}

export type StageTransitionInfo = {
  stageId: string
  stageLabel: string
  stageOrder: number
  transitionedAt: string
}

export type DealDetailPayload = {
  deal: {
    id: string
    title: string
    description: string | null
    status: string | null
    dealType?: string | null
    pipelineStage: string | null
    pipelineId: string | null
    pipelineStageId: string | null
    valueAmount: string | null
    valueCurrency: string | null
    valueMode?: 'manual' | 'line_items'
    calculatedValue?: { amount: string; currencyCode: string } | null
    probability: number | null
    expectedCloseAt: string | null
    closedAt?: string | null
    lastContactedAt?: string | null
    ownerUserId: string | null
    createdByUserId?: string | null
    createdByName?: string | null
    source: string | null
    closureOutcome: 'won' | 'lost' | null
    lossReasonId: string | null
    lossNotes: string | null
    organizationId: string | null
    tenantId: string | null
    createdAt: string
    updatedAt: string
  }
  people: DealAssociation[]
  companies: DealAssociation[]
  linkedPersonIds: string[]
  linkedCompanyIds: string[]
  counts: {
    people: number
    companies: number
  }
  customFields: Record<string, unknown>
  viewer: {
    userId: string | null
    name: string | null
    email: string | null
    canReopenDeal?: boolean
  } | null
  pipelineStages: PipelineStageInfo[]
  pipelineName: string | null
  pipelineStageProbabilitiesEnabled?: boolean
  stageTransitions: StageTransitionInfo[]
  owner: { id: string; name: string; email: string } | null
}

export type DealStatsPayload = {
  dealValue: number | null
  dealCurrency: string | null
  closureOutcome: 'won' | 'lost'
  /** @deprecated Use actualClosedAt when present. earliest-removal=0.14.0 */
  closedAt: string
  actualClosedAt?: string | null
  pipelineName: string | null
  dealsClosedThisPeriod: number
  salesCycleDays: number | null
  dealRankInQuarter: number | null
  lossReason: string | null
}

export type GuardedMutationRunner = <TResult>(
  operation: () => Promise<TResult>,
  mutationPayload?: Record<string, unknown>,
  onSuccess?: () => void | Promise<void>,
) => Promise<TResult>
