export const PRIVACY_MODULE_ID = 'privacy'
export const PRIVACY_RESOURCE_KIND = 'privacy.request'
export const PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND = 'privacy.retention_settings'
export const PRIVACY_RETENTION_OPERATION_RESOURCE_KIND = 'privacy.retention_operation'
export const PRIVACY_RETENTION_SCHEDULE_RESOURCE_KIND = 'privacy.retention_schedule'
export const PRIVACY_TENANT_PURGE_OPERATION_RESOURCE_KIND = 'privacy.tenant_purge_operation'
export const PRIVACY_RETENTION_MANAGE_FEATURE = 'privacy.retention.manage'
export const PRIVACY_RETENTION_SCHEDULE_FEATURE = 'privacy.retention.schedule'
export const PRIVACY_TENANT_PURGE_FEATURE = 'privacy.tenant_purge'
export const PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY = 'privacyRetentionSettingsService'
export const PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY = 'privacyRetentionRunnerService'
export const PRIVACY_TENANT_PURGE_SERVICE_DI_KEY = 'privacyTenantPurgeService'
export const PRIVACY_ACTION_LOG_MIN_RETENTION_DAYS = 90
export const PRIVACY_ACTION_LOG_RECOMMENDED_RETENTION_DAYS = 365
export const PRIVACY_AI_CONVERSATIONS_RECOMMENDED_RETENTION_DAYS = 90
export const PRIVACY_MAX_RETENTION_DAYS = 36_500

export const PRIVACY_DISPATCH_QUEUE = 'privacy:dispatch-request-actions'
export const PRIVACY_RETENTION_QUEUE = 'privacy:retention-sweep'
export const PRIVACY_DATA_RETENTION_QUEUE = 'privacy-retention'
export const PRIVACY_DATA_RETENTION_WORKER_ID = 'privacy:retention'
export const PRIVACY_DATA_RETENTION_CRON = '17 3 * * *'
export const PRIVACY_TENANT_PURGE_QUEUE = 'privacy-tenant-purge'
export const PRIVACY_TENANT_PURGE_WORKER_ID = 'privacy:tenant-purge'
export const PRIVACY_TENANT_PURGE_BATCH_LIMIT = 1000

export const PRIVACY_DISPATCH_SCHEDULE_ID = '9c42e81b-3f1d-5a72-8c0a-7e3b9d1a2001'
export const PRIVACY_RETENTION_SCHEDULE_ID = '9c42e81b-3f1d-5a72-8c0a-7e3b9d1a2002'
export const PRIVACY_DATA_RETENTION_SCHEDULE_ID = '9c42e81b-3f1d-5a72-8c0a-7e3b9d1a2003'

export const PRIVACY_OPERATION_KINDS = ['retention', 'tenant_purge'] as const
export type PrivacyOperationKind = (typeof PRIVACY_OPERATION_KINDS)[number]

export const PRIVACY_OPERATION_STATUSES = ['queued', 'running', 'completed', 'incomplete', 'failed'] as const
export type PrivacyOperationStatus = (typeof PRIVACY_OPERATION_STATUSES)[number]

export const PRIVACY_ACTIVE_OPERATION_STATUSES: readonly PrivacyOperationStatus[] = ['queued', 'running']

export const PRIVACY_OPERATION_TRIGGER_SOURCES = ['manual_api', 'manual_cli', 'scheduled'] as const
export type PrivacyOperationTriggerSource = (typeof PRIVACY_OPERATION_TRIGGER_SOURCES)[number]

export const PRIVACY_PLAN_TOKEN_STATUSES = ['active', 'consumed', 'expired'] as const
export type PrivacyPlanTokenStatus = (typeof PRIVACY_PLAN_TOKEN_STATUSES)[number]

export const PRIVACY_OPERATION_PLAN_TTL_MS = 15 * 60 * 1000
export const PRIVACY_OPERATION_LEASE_MS = 5 * 60 * 1000
export const PRIVACY_RETENTION_BATCH_LIMIT = 500
export const PRIVACY_RETENTION_CLASS_BUDGET_MS = 5 * 60 * 1000

export const PRIVACY_REQUESTED_RIGHTS = ['access_export', 'removal'] as const
export type PrivacyRequestedRight = (typeof PRIVACY_REQUESTED_RIGHTS)[number]

export const PRIVACY_REQUEST_SOURCES = ['portal', 'staff_ui', 'staff_api', 'cli', 'mcp'] as const
export type PrivacyRequestSource = (typeof PRIVACY_REQUEST_SOURCES)[number]

export const PRIVACY_REQUESTER_ACTOR_KINDS = ['customer', 'staff', 'external'] as const
export type PrivacyRequesterActorKind = (typeof PRIVACY_REQUESTER_ACTOR_KINDS)[number]

export const PRIVACY_RECORDER_ACTOR_KINDS = ['customer', 'staff', 'api_key', 'mcp'] as const
export type PrivacyRecorderActorKind = (typeof PRIVACY_RECORDER_ACTOR_KINDS)[number]

export const PRIVACY_IDENTITY_ASSURANCE_STATES = [
  'portal_authenticated',
  'unverified',
  'staff_verified',
] as const
export type PrivacyIdentityAssuranceState = (typeof PRIVACY_IDENTITY_ASSURANCE_STATES)[number]

export const PRIVACY_VERIFICATION_METHODS = [
  'portal_session_recheck',
  'government_id_in_person',
  'verified_email_challenge',
  'signed_letter',
  'support_kba',
  'controller_attestation',
] as const
export type PrivacyVerificationMethod = (typeof PRIVACY_VERIFICATION_METHODS)[number]

export const PRIVACY_IP_ATTRIBUTIONS = [
  'portal_transport',
  'recorder_transport',
  'mcp_remote_transport',
  'unavailable_no_proxy',
  'unavailable_cli',
  'unavailable_mcp_stdio',
  'unavailable_mcp_unverified',
  'scrubbed',
] as const
export type PrivacyIpAttribution = (typeof PRIVACY_IP_ATTRIBUTIONS)[number]

export const PRIVACY_REQUEST_STATES = [
  'received',
  'in_review',
  'dispatching',
  'processing',
  'pending_approval',
  'ready_for_response',
  'attention_required',
  'closed',
] as const
export type PrivacyRequestState = (typeof PRIVACY_REQUEST_STATES)[number]

export const PRIVACY_FROZEN_STATES: readonly PrivacyRequestState[] = [
  'dispatching',
  'processing',
  'pending_approval',
]

export const PRIVACY_PORTAL_STATUSES = ['received', 'in_review', 'closed'] as const
export type PrivacyPortalStatus = (typeof PRIVACY_PORTAL_STATUSES)[number]

export const PRIVACY_ACTION_CONFIRMATION_STATES = [
  'reviewed',
  'confirmed',
  'dispatching',
  'admitted',
  'completed',
  'incomplete',
  'failed',
  'refused',
  'cancelled',
  'expired',
  'superseded',
] as const
export type PrivacyActionConfirmationState = (typeof PRIVACY_ACTION_CONFIRMATION_STATES)[number]

export const PRIVACY_LIVE_ACTION_STATES: readonly PrivacyActionConfirmationState[] = [
  'confirmed',
  'dispatching',
  'admitted',
]

export const PRIVACY_CLOSE_DISPOSITIONS = [
  'response_sent',
  'delivery_expired',
  'rejected_unverified',
  'rejected_out_of_scope',
  'rejected_manifestly_unfounded',
  'withdrawn',
  'duplicate',
  'legal_hold',
] as const
export type PrivacyCloseDisposition = (typeof PRIVACY_CLOSE_DISPOSITIONS)[number]

export const PRIVACY_NON_RUN_DISPOSITIONS: readonly PrivacyCloseDisposition[] = [
  'rejected_unverified',
  'rejected_out_of_scope',
  'rejected_manifestly_unfounded',
  'withdrawn',
  'duplicate',
  'legal_hold',
]

export const PRIVACY_DECISION_CODES = [
  'request_received',
  'subject_verified',
  'action_previewed',
  'action_reviewed',
  'action_confirmed',
  'action_dispatched',
  'action_admitted',
  'action_dispatch_failed',
  'action_reconciled',
  'action_approved',
  'action_retried',
  'export_delivery_expired',
  'evidence_viewed',
  'request_closed',
  'evidence_scrubbed',
] as const
export type PrivacyDecisionCode = (typeof PRIVACY_DECISION_CODES)[number]

export const DEFAULT_IP_RETENTION_DAYS = 90
export const DEFAULT_CASE_RETENTION_DAYS = 365
export const DEFAULT_REVIEW_TARGET_DAYS = 30
export const DEFAULT_DISPATCH_LEASE_MS = 60_000
export const DEFAULT_MAX_PAGE_SIZE = 100

export function resolveIpRetentionDays(): number {
  const parsed = Number.parseInt(process.env.OM_PRIVACY_IP_RETENTION_DAYS ?? '', 10)
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 3650 ? parsed : DEFAULT_IP_RETENTION_DAYS
}

export function resolveCaseRetentionDays(): number {
  const parsed = Number.parseInt(process.env.OM_PRIVACY_CASE_RETENTION_DAYS ?? '', 10)
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 3650 ? parsed : DEFAULT_CASE_RETENTION_DAYS
}

export function resolveReviewTargetDays(): number {
  const parsed = Number.parseInt(process.env.OM_PRIVACY_REVIEW_TARGET_DAYS ?? '', 10)
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 365 ? parsed : DEFAULT_REVIEW_TARGET_DAYS
}

export function projectPortalStatus(state: PrivacyRequestState): PrivacyPortalStatus {
  if (state === 'received') return 'received'
  if (state === 'closed') return 'closed'
  return 'in_review'
}
