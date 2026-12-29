export { AiChat, type AiChatProps, type AiChatDebugTool, type AiChatDebugPromptSection } from './AiChat'
export { AiIcon } from './AiIcon'
export {
  AiAssistantLauncher,
  AI_ASSISTANT_LAUNCHER_OPEN_EVENT,
  type AiAssistantLauncherAgent,
  type AiAssistantLauncherProps,
  type AiAssistantLauncherOpenDetail,
} from './AiAssistantLauncher'
export {
  AiDockProvider,
  useAiDock,
  type AiDockedAssistant,
} from './AiDock'
export {
  AiChatSessionsProvider,
  useAiChatSessions,
  defaultSessionLabel,
  type AiChatSession,
} from './AiChatSessions'
export { ChatPaneTabs } from './ChatPaneTabs'
export {
  useAiChat,
  type AiChatMessage,
  type AiChatToolCallSnapshot,
  type AiChatMessageFile,
  type AiChatErrorEnvelope,
  type UseAiChatInput,
  type UseAiChatResult,
} from './useAiChat'
export {
  useAiAssistantAvailable,
  AI_ASSISTANT_MODULE_ID,
  AI_ASSISTANT_VIEW_FEATURE,
} from './useAiAssistantAvailable'
export {
  AI_ASSISTANT_RUNS_VIEW_FEATURE,
  buildAiRunTraceHref,
  readRunIdFromLoopTrace,
  readRunIdFromMessageMetadata,
  useCanViewAiRunTrace,
} from './run-trace-link'
export {
  useAiShortcuts,
  type UseAiShortcutsOptions,
  type UseAiShortcutsResult,
} from './useAiShortcuts'
export {
  registerAiUiPart,
  resolveAiUiPart,
  unregisterAiUiPart,
  resetAiUiPartRegistryForTests,
  listAiUiParts,
  createAiUiPartRegistry,
  defaultAiUiPartRegistry,
  RESERVED_AI_UI_PART_IDS,
  isReservedAiUiPartId,
  type AiUiPartComponent,
  type AiUiPartComponentId,
  type AiUiPartProps,
  type AiUiPartRegistry,
  type AiUiPartRegistryEntry,
  type CreateAiUiPartRegistryOptions,
  type ReservedAiUiPartId,
} from './ui-part-registry'
export { PendingPhase3Placeholder } from './ui-parts/pending-phase3-placeholder'
export {
  AI_CITATIONS_COMPONENT_ID,
  registerCitationResolver,
  unregisterCitationResolver,
  getCitationResolver,
  listCitationResolverKinds,
  resolveCitation,
  fallbackCitation,
  isSafeCitationHref,
  isExternalCitationHref,
  resetCitationResolversForTests,
  type AiCitationRef,
  type AiCitationsPartPayload,
  type CitationResolver,
  type CitationResolverResult,
  type ResolvedCitation,
  type ResolvedCitationStep,
} from './citations/registry'
export { collectMessageCitations, mergeConsecutiveCitationParts, readCitationsPayload } from './citations/merge'
export {
  MutationPreviewCard,
  FieldDiffCard,
  ConfirmationCard,
  MutationResultCard,
  CitationsPart,
  AI_MUTATION_APPROVAL_CARDS,
  useAiPendingActionPolling,
  confirmPendingAction,
  cancelPendingAction,
  type UseAiPendingActionPollingOptions,
  type UseAiPendingActionPollingResult,
  type PendingActionMutationOk,
  type PendingActionMutationError,
  type PendingActionMutationResult,
  type AiPendingActionCardAction,
  type AiPendingActionCardStatus,
  type AiPendingActionCardFieldDiff,
  type AiPendingActionCardRecordDiff,
  type AiPendingActionCardFailedRecord,
  type AiPendingActionCardExecutionResult,
} from './parts'
export {
  uploadAttachmentsForChat,
  type UploadAttachmentsForChatOptions,
  type UploadAttachmentsForChatResult,
  type UploadedAttachment,
  type UploadFailure,
  type UploadFailureReason,
} from './upload-adapter'
export {
  RecordCard,
  DealCard,
  PersonCard,
  CompanyCard,
  ProductCard,
  ActivityCard,
  RecordCardShell,
  KeyValueList,
  TagRow,
  statusToTagVariant,
  type RecordCardProps,
  type RecordCardShellProps,
  type KeyValueListItem,
  type DealCardProps,
  type PersonCardProps,
  type CompanyCardProps,
  type ProductCardProps,
  type ActivityCardProps,
  type RecordCardKind,
  type RecordCardPayload,
  type RecordCardBaseProps,
  type DealRecordPayload,
  type PersonRecordPayload,
  type CompanyRecordPayload,
  type ProductRecordPayload,
  type ActivityRecordPayload,
  registerRecordCardUiParts,
  RECORD_CARD_COMPONENT_IDS,
  type RecordCardComponentId,
} from './records'
export {
  AiMessageContent,
  parseAiContentSegments,
  RECORD_CARD_FENCE_INFO_PREFIX,
  type AiMessageContentSegment,
  type AiMessageContentProps,
} from './AiMessageContent'
export {
  useAiChatUpload,
  type UseAiChatUploadOptions,
  type UseAiChatUploadState,
  type AiChatUploadFileState,
  type AiChatUploadFileStatus,
} from './useAiChatUpload'
export { LoopDisabledBanner } from './LoopDisabledBanner'
export { ConversationShareButton } from './ConversationShareButton'
export { ConversationShareDialog } from './ConversationShareDialog'
export {
  LoopTracePanel,
  type LoopTracePanelProps,
  type LoopTracePanelTrace,
  type LoopTracePanelStepRecord,
} from './LoopTracePanel'
