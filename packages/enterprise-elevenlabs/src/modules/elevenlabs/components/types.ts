export type AgentMirror = {
  agentId: string
  name: string | null
  firstMessage: string | null
  language: string | null
  prompt: string | null
  llm: string | null
  voiceId: string | null
  maxDurationSeconds: number | null
  toolIds: string[]
  knowledgeBaseCount: number
  versionId: string | null
  branchId: string | null
  updatedAt: string | null
}

export type SecurityPosture = { authEnabled: boolean; enabledOverrides: string[] }

export type VariableMappingEntry =
  | { kind: 'subject'; field: string }
  | { kind: 'input'; path: string }
  | { kind: 'literal'; value: string | number | boolean }

export type BindingItem = {
  id: string
  key: string
  name: string
  aoAgentId: string
  remoteAgentId: string
  remoteBranchId: string | null
  remoteAgentName: string | null
  channels: string[]
  allowedTools: string[]
  variableMapping: Record<string, VariableMappingEntry>
  maxDurationSeconds: number
  ringTimeoutSeconds: number
  writeSubjectNote: boolean
  provisionedTools: Record<string, string>
  pendingToolRemovals?: string[]
  toolEndpointPath?: string
  snapshotVersionId: string | null
  snapshotFetchedAt: string | null
  remoteUpdatedAt: string | null
  isActive: boolean
  createdAt: string
  updatedAt: string
  mirror?: AgentMirror | null
}

export type BindingListResponse = {
  items: BindingItem[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  totalIsCapped?: boolean
}

export type RemoteAgentItem = {
  agentId: string
  name: string | null
  tags: string[]
  createdAt: string | null
  lastCallAt: string | null
}

export type RemoteAgentPage = { ok: boolean; items: RemoteAgentItem[]; nextCursor: string | null; hasMore: boolean }

export type ToolCandidate = {
  name: string
  displayName: string
  description: string
  isMutation: boolean
  mutationAllowed: boolean
  writeActive?: boolean
  effectiveMutationMode?: 'deny' | 'approval' | 'direct' | null
  requiredFeatures: string[]
  timeoutMs: number
}

export type ToolCandidatesResponse = { ok: boolean; writesEnabled: boolean; items: ToolCandidate[] }

export type ProvisioningDiff = {
  create: string[]
  update: string[]
  remove: string[]
  retryRemovals: string[]
  keptForeignToolCount: number
  overridesToDisable: string[]
  enableAuth: boolean
  webhook: 'reuse' | 'create' | 'manual'
  warnings: string[]
  errors: Array<{ code: string; toolName?: string }>
}

export type ProvisionResponse = {
  ok: boolean
  bindingId: string
  dryRun: boolean
  diff: ProvisioningDiff
  provisionedTools: Record<string, string>
  failedRemovals: string[]
}

export type DriftReport = {
  status: 'in_sync' | 'drifted' | 'unknown'
  snapshotVersionId: string | null
  remoteVersionId: string | null
  snapshotUpdatedAt: string | null
  remoteUpdatedAt: string | null
  warnings: string[]
  security: SecurityPosture | null
}

export type StatusResponse = {
  ok: boolean
  integrationEnabled: boolean
  apiKeyConfigured: boolean
  region: string
  toolSecretConfigured: boolean
  postCallWebhookSecretConfigured: boolean
  postCallWebhookManagedByOm: boolean
  publicBaseUrl: string | null
  postCallWebhookUrl: string | null
  writesEnabled: boolean
}

export type ApiErrorBody = { error?: string; code?: string; retryAfter?: number | null; diff?: ProvisioningDiff }
