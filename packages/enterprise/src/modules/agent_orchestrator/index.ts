import type { ModuleInfo } from '@open-mercato/shared/modules/registry'
import './commands'

export const metadata: ModuleInfo = {
  name: 'agent_orchestrator',
  title: 'Agent Orchestrator',
  version: '0.1.0',
  description: 'Callable Agent SDK core: defineAgent, agentRuntime, runs and proposals.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
  ejectable: true,
}

export { features } from './acl'

// Public re-exports (single source of the SDK + result contract).
/**
 * Static-only agent registry inspection (`defineAgent` + repository file agents).
 * For tenant- and organization-scoped lookups (including UI-defined agents),
 * resolve `agentRegistry` (`AgentRegistryService`) from the DI container.
 */
export { defineAgent, getAgentEntry, listAgentEntries } from './lib/sdk/defineAgent'
export type { DefineAgentInput, AgentRegistryEntry, AgentResultKind } from './lib/sdk/defineAgent'
export { CUSTOM_AGENT_ID_PREFIX } from './lib/sdk/agentDefinitionSource'
export type { AgentDefinitionSource } from './lib/sdk/agentDefinitionSource'
export {
  AGENT_REGISTRY_DI_KEY,
  createAgentRegistryService,
  resolveAgentRegistry,
  scheduleAgentRegistryInvalidation,
  tryResolveAgentRegistry,
} from './lib/sdk/agentRegistry'
export type {
  AgentRegistryService,
  AgentRegistryScope,
  AgentRegistryGetOptions,
  CachedAgentDefinitionMeta,
} from './lib/sdk/agentRegistry'
export { AgentRuntimeService } from './lib/runtime/agentRuntime'
export {
  AgentNotFoundError,
  AgentDefinitionStaleError,
  isAgentDefinitionStaleError,
  AgentInvokeDeniedError,
  AgentPrincipalMissingError,
  AgentOutputInvalidError,
  AgentGuardrailBlockedError,
} from './lib/runtime/errors'
export type { AgentRunCtx } from './lib/runtime/agentRuntime'
export type { AgentInvoker, AgentEntryPoint } from './lib/runtime/persistence'
export { AgentWorkflowBridgeService } from './lib/runtime/invokeAgentForWorkflow'
export type {
  AgentWorkflowBridge,
  InvokeAgentForWorkflowArgs,
  InvokeAgentForWorkflowOutcome,
} from './lib/runtime/invokeAgentForWorkflow'
export {
  AGENT_EXTERNAL_TOOL_GATEWAY_DI_KEY,
  createAgentExternalToolGateway,
} from './lib/runtime/externalToolGateway'
export type {
  AgentExternalToolGateway,
  AgentExternalToolRequest,
  AgentExternalToolResult,
  AgentExternalToolScope,
  AgentExternalToolSubject,
  AgentExternalToolErrorCode,
  AgentExternalToolGatewayErrorCode,
  AgentExternalToolExecutorErrorCode,
} from './lib/runtime/externalToolGateway'
export { executeProposal } from './lib/runtime/executeProposal'
export type { ExecuteProposalActionResult } from './lib/runtime/executeProposal'
export {
  proposedActionSchema,
  proposalOptionSchema,
  agentProposalSchema,
  autoDispositionBlockSchema,
  agentResultSchema,
  baseAgentResultSchema,
  dealHealthCheckResult,
  disposeProposalSchema,
  proposalListQuerySchema,
  guardrailVerdictSchema,
  guardrailCheckSchema,
  guardrailEvidenceSchema,
  guardResultsSchema,
  guardrailSetBodySchema,
  agentGuardrailSetBodySchema,
  groundingSetBodySchema,
  integritySetBodySchema,
  groundingClaimSchema,
  groundingCitationSchema,
  citableSourceSchema,
} from './data/validators'
export {
  normalizeProposalEnvelope,
  rankProposalOptions,
  leadProposalOption,
  findProposalOption,
  listProposalOptionIds,
  deriveEnvelopeConfidence,
  readProposalActions,
  replaceOptionActions,
  selectProposalPayloadOption,
  isProposalEnvelope,
} from './data/proposalEnvelope'
export { autoApprovable, evaluateAutoApproval } from './lib/disposition/dispositionService'
export type { AutoApprovalDecision } from './lib/disposition/dispositionService'
export type {
  ProposedAction,
  ProposalOption,
  AutoDispositionBlock,
  AgentProposalPayload,
  AgentResult,
  DealHealthCheckResult,
  ProposalDisposition,
  DisposeProposalInput,
  ProposalListQuery,
  GuardrailVerdict,
  GuardrailCheck,
  GuardrailEvidence,
  GuardResults,
  GuardrailPhaseInput,
  GuardrailKindInput,
  GuardrailResultInput,
  GuardrailSetBody,
  GroundingSetBody,
  IntegritySetBody,
  UntrustedInputDecl,
  UntrustedInputDeclInput,
  AgentGuardrailSetBody,
  GroundingClaim,
  GroundingCitation,
  CitableSource,
} from './data/validators'

// Runtime guardrails (Phase 1) — service + constant for cross-module consumers.
export { GuardrailService, GUARDRAIL_SET_VERSION } from './lib/guardrails/guardrailService'
export type { CheckOutputArgs, CheckInputArgs } from './lib/guardrails/guardrailService'

// Runtime guardrails (Phase 4) — grounding sets + cite-or-abstain check.
export {
  registerGroundingSet,
  resolveGroundingSet,
  listGroundingSets,
  guardrailSetVersionFor,
} from './lib/guardrails/groundingSets'
export { checkGrounding, evaluateGrounding } from './lib/guardrails/grounding'
export { syncGroundingSets, resolveCurrentGroundingSet } from './lib/guardrails/syncGroundingSets'
export {
  integritySetBodyFor,
  integritySetVersionFor,
  resolveIntegritySet,
  syncIntegritySets,
  isAgentIntegrityEnforced,
  AGENT_INTEGRITY_ENV,
} from './lib/guardrails/integrity/integritySets'

// Context overlay (Phase 1) — TDCR resolver + registry + provenance schemas for
// trace ("context assembled" panel), guardrails grounding, and compliance lineage.
export {
  ContextResolverImpl,
  ContextModuleNotFoundError,
  assembleInputSchema,
  registerContextModule,
  resolveContextModule,
  listContextCapabilities,
  entityProvenance,
  estimateTokens,
  packCandidates,
} from './lib/context'
export type {
  ContextResolver,
  AssembleInput,
  AssembleResult,
  RetrieveScope,
  RetrievedSnippet,
  ContextViewerInput,
  ContextModule,
  ContextSourceDecl,
  ContextSourceHit,
  PackCandidate,
  PackResult,
} from './lib/context'
export {
  contextSourceKind,
  contextRoutedSourceSchema,
  contextPrunedSourceSchema,
  contextProvenanceSchema,
  contextRedactionAppliedSchema,
  contextBundleRoutedSourcesSchema,
  contextBundlePrunedSourcesSchema,
  contextBundleSourcesSchema,
  contextBundleRedactionAppliedSchema,
  contextBundleListQuerySchema,
} from './data/validators'
export type {
  ContextSourceKind,
  ContextRoutedSource,
  ContextPrunedSource,
  ContextProvenance,
  ContextRedactionApplied,
  ContextBundleListQuery,
} from './data/validators'

// Disposition seam (area 03) — consumed inline by area 02's INVOKE_AGENT executor.
export type {
  DispositionService,
  DispositionOutcome,
  DispositionOnResult,
  DispositionCtx,
} from './lib/disposition/dispositionService'
export {
  AGENT_ARTIFACT_DATA_EXIT_SERVICE_DI_KEY,
} from './lib/runtime/artifactDataExitService'
export type {
  AgentArtifactDataExitObjectRef,
  AgentArtifactDataExitService,
  AgentArtifactDataExitStream,
} from './lib/runtime/artifactDataExitService'
export { disposeProposalCommand } from './commands/dispose'
export type {
  DisposeProposalCommandInput,
  DisposeProposalCommandResult,
} from './commands/dispose'
