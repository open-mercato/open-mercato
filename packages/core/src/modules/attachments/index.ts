import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'attachments',
  title: 'Attachments',
  version: '0.1.0',
  description: 'File attachments and media management.',
  author: 'Open Mercato Team',
  license: 'MIT',
}

export {
  type AttachmentDataExitObjectRef,
  type AttachmentOwner,
  type AttachmentProviderCleanup,
  type AttachmentService,
  type AuthorizeAttachmentReadInput,
  type AuthorizeManyAttachmentsInput,
  type AuthorizedAttachmentContent,
  type AuthorizedAttachmentMetadata,
  type CreatedScopedAttachment,
  type CreateScopedAttachmentInput,
  type DescribedScopedAttachment,
  type DescribeManyScopedAttachmentsInput,
  type DescribeScopedAttachmentInput,
  type ReadScopedAttachmentForOwnerInput,
  type OpenedScopedAttachment,
  type ReadScopedAttachmentInput,
  type ReadScopedAttachmentResult,
  type ReadScopedAttachmentStreamResult,
  type ResolveScopedDownloadUrlInput,
  type ScopedDownloadUrl,
  type ReleaseOwnedScopedAttachmentsInput,
  type ReleaseOwnedScopedAttachmentsResult,
  type ReleaseScopedAttachmentInput,
} from './lib/attachment-service'
export type {
  AttachmentPersistLink,
  AttachmentPersistLinkExtras,
  AttachmentTextExtractionMode,
} from './lib/scoped-upload-service'

export {
  type AttachmentDocumentStructureService,
  type DocumentExtractionSummary,
  type DocumentOutlineNode,
  type DocumentSection,
  type DocumentStructure,
  type DocumentStructureAccessScope,
  type DocumentStructureStats,
  type GetDocumentNormalizedTextInput,
  type GetDocumentSectionInput,
  type GetDocumentStructureInput,
  type GetDocumentStructureStatsInput,
  type ListDocumentSectionsInput,
  type ListDocumentSectionsResult,
  type RequestDocumentExtractionInput,
  type RequestDocumentExtractionResult,
  type ResolveDocumentCitationInput,
  type ResolvedDocumentCitation,
} from './lib/documentStructure/service'

export type { DocumentStructureEngineRegistry } from './lib/documentStructure/engines/registry'

export type {
  DocumentOcrMode,
  DocumentSectionKind,
  DocumentSectionSource,
  DocumentStructureEngine,
  DocumentStructureEngineName,
  ExtractionSkipReason,
  ExtractionStatus,
} from './lib/documentStructure/types'

export {
  AttachmentStorageConfigurationError,
  getAttachmentStoragePolicy,
  isAttachmentStorageConfigurationError,
  registerStorageDriverValidator,
  type AttachmentStoragePolicy,
  type AttachmentStorageScope,
  type AttachmentStorageValidationStage,
  type AttachmentStorageValidationContext,
  type AttachmentStorageValidator,
  type AttachmentStorageConfigurationReason,
} from './lib/drivers/storageValidation'
export type {
  AttachmentAccessAction,
  AttachmentAccessDecision,
  AttachmentAccessInput,
  AttachmentAccessPartition,
  AttachmentAccessRecord,
  AttachmentAccessRequirement,
  AttachmentAccessResolver,
  AttachmentAccessResolverEntry,
  AttachmentAccessSubject,
  AttachmentAccessTarget,
  ProtectedAttachmentTarget,
} from './lib/access-types'
export { registerAttachmentAccessResolvers } from './lib/access-registry'
export {
  ATTACHMENT_ACCESS_REGISTRY_INVALID_MESSAGE,
  isAttachmentAccessRegistryInvalidError,
  syncAttachmentAccessProtection,
} from './lib/access-protection'
export {
  createAttachmentAccessContext,
  evaluateAttachmentAccess,
  ORGANIZATION_BRANDING_LOGO_CHECKER_KEY,
} from './lib/access-runner'
export type {
  AttachmentAccessContext,
  AttachmentAccessResult,
  OrganizationBrandingLogoChecker,
} from './lib/access-runner'
export {
  authorizeAttachmentParentEntityRequest,
  evaluateAttachmentParentEntityAccess,
  mapAttachmentActionToParentAction,
  type AttachmentParentEntityAccessResult,
  type AttachmentParentEntityAction,
  type AttachmentParentFeatureReader,
} from './lib/parent-entity-access'
export { buildAttachmentAccessAuth, evaluateAttachmentRowAccess } from './lib/access-rows'
export {
  isAttachmentAccessRegistryInvalid,
  KNOWN_DIRECT_ATTACHMENT_READER_MODULES,
  listUnguardedAttachmentReaders,
} from './lib/access-readers'
export type {
  AttachmentAccessDestination,
  AttachmentAccessPrincipal,
  EvaluateAttachmentRowAccessInput,
  EvaluateAttachmentRowAccessResult,
} from './lib/access-rows'
export { getAttachmentExtension, hasDangerousExecutableExtension } from './lib/security'
