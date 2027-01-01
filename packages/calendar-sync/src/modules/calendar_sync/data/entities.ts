import { OptionalProps, PrimaryKeyProp } from '@mikro-orm/core'
import { Check, Entity, Index, ManyToOne, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import type { CalendarMeetingDetails } from '../lib/provider/types'

export type CalendarConnectionStatus = 'active' | 'paused' | 'error' | 'requires_reauth'
export type CalendarConnectionPausedReason = 'disconnect' | 'channel_deleted'
export type CalendarLinkPlacement = 'interaction' | 'external' | 'skipped'
export type CalendarLinkOrigin = 'provider' | 'crm'
export type CalendarLinkState = 'linked' | 'promoting' | 'demoting' | 'deleting' | 'unlinked'
export type CalendarLinkUnlinkReason =
  | 'crm_delete'
  | 'provider_delete_abandoned'
  | 'disconnect'
  | 'channel_deleted'
  | 'provider_cancelled'
  | 'sweep'
  | 'not_organizer'
export type CalendarLinkSkipReason = 'event_type' | 'before_lookback' | 'series_master'
export type CalendarExternalStatus = 'confirmed' | 'tentative' | 'cancelled'
export type CalendarExternalEventKind = 'meeting' | 'event' | 'focus_time' | 'out_of_office'
export type CalendarStatusBasis = 'live' | 'cancelled'

export type CalendarExternalAttendee = {
  email: string
  name: string | null
  status: 'accepted' | 'declined' | 'tentative' | 'needs_action'
  isOrganizer: boolean
  isResource: boolean
}

@Entity({ tableName: 'calendar_sync_connections' })
@Index({
  name: 'calendar_sync_connections_channel_cal_uq',
  expression:
    'create unique index "calendar_sync_connections_channel_cal_uq" on "calendar_sync_connections" ("channel_id", "external_calendar_id") where "deleted_at" is null',
})
@Index({
  name: 'calendar_sync_connections_scope_user_idx',
  properties: ['tenantId', 'organizationId', 'userId'],
})
@Index({
  name: 'calendar_sync_connections_null_org_idx',
  expression:
    'create index "calendar_sync_connections_null_org_idx" on "calendar_sync_connections" ("tenant_id") where "organization_id" is null',
})
export class CalendarConnection {
  [OptionalProps]?:
    | 'status'
    | 'cleanupAttempts'
    | 'rateLimitReportPending'
    | 'traversalInvalidations'
    | 'channelGeneration'
    | 'consecutiveFailures'
    | 'shareEventDetails'
    | 'importInteractionType'
    | 'pushDefaultEnabled'
    | 'notifyAttendeesDefault'
    | 'statusChangedAt'
    | 'leaseEpoch'
    | 'settingsUpdatedAt'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'provider_key', type: 'text' })
  providerKey!: string

  @Property({ name: 'channel_id', type: 'uuid' })
  channelId!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'external_calendar_id', type: 'text' })
  externalCalendarId!: string

  @Property({ name: 'status', type: 'text', default: 'active' })
  status: CalendarConnectionStatus = 'active'

  @Property({ name: 'cleanup_attempts', type: 'int', default: 0 })
  cleanupAttempts: number = 0

  @Property({ name: 'last_provider_success_at', type: Date, nullable: true })
  lastProviderSuccessAt?: Date | null

  @Property({ name: 'last_listing_completed_started_at', type: Date, nullable: true })
  lastListingCompletedStartedAt?: Date | null

  @Property({ name: 'rate_limit_report_pending', type: 'boolean', default: false })
  rateLimitReportPending: boolean = false

  @Property({ name: 'last_rate_limit_report_at', type: Date, nullable: true })
  lastRateLimitReportAt?: Date | null

  @Property({ name: 'traversal_invalidations', type: 'int', default: 0 })
  traversalInvalidations: number = 0

  @Property({ name: 'rate_limited_since', type: Date, nullable: true })
  rateLimitedSince?: Date | null

  @Property({ name: 'last_inbound_failure_report_at', type: Date, nullable: true })
  lastInboundFailureReportAt?: Date | null

  @Property({ name: 'channel_generation', type: 'bigint', default: '0' })
  channelGeneration: string = '0'

  @Property({ name: 'consecutive_failures', type: 'int', default: 0 })
  consecutiveFailures: number = 0

  @Property({ name: 'last_reconcile_requested_at', type: Date, nullable: true })
  lastReconcileRequestedAt?: Date | null

  @Property({ name: 'cleanup_epoch', type: 'bigint', nullable: true })
  cleanupEpoch?: string | null

  @Property({ name: 'paused_reason', type: 'text', nullable: true })
  pausedReason?: CalendarConnectionPausedReason | null

  @Property({ name: 'provider_state', type: 'jsonb', nullable: true })
  providerState?: Record<string, unknown> | null

  @Property({ name: 'provider_page_state', type: 'jsonb', nullable: true })
  providerPageState?: Record<string, unknown> | null

  @Property({ name: 'sync_lease_until', type: Date, nullable: true })
  syncLeaseUntil?: Date | null

  @Property({ name: 'sync_lease_owner', type: 'uuid', nullable: true })
  syncLeaseOwner?: string | null

  @Property({ name: 'share_event_details', type: 'boolean', default: true })
  shareEventDetails: boolean = true

  @Property({ name: 'import_interaction_type', type: 'text', default: 'meeting' })
  importInteractionType: string = 'meeting'

  @Property({ name: 'push_default_enabled', type: 'boolean', default: true })
  pushDefaultEnabled: boolean = true

  @Property({ name: 'notify_attendees_default', type: 'boolean', default: true })
  notifyAttendeesDefault: boolean = true

  @Property({ name: 'last_full_sync_at', type: Date, nullable: true })
  lastFullSyncAt?: Date | null

  @Property({ name: 'last_incremental_sync_at', type: Date, nullable: true })
  lastIncrementalSyncAt?: Date | null

  @Property({ name: 'status_changed_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  statusChangedAt: Date = new Date()

  @Property({ name: 'full_resync_requested_at', type: Date, nullable: true })
  fullResyncRequestedAt?: Date | null

  @Property({ name: 'last_forced_full_request_at', type: Date, nullable: true })
  lastForcedFullRequestAt?: Date | null

  @Property({ name: 'last_retention_at', type: Date, nullable: true })
  lastRetentionAt?: Date | null

  @Property({ name: 'full_resync_progress_job_id', type: 'uuid', nullable: true })
  fullResyncProgressJobId?: string | null

  @Property({ name: 'traversal_mode', type: 'text', nullable: true })
  traversalMode?: 'incremental' | 'full' | null

  @Property({ name: 'traversal_run_id', type: 'uuid', nullable: true })
  traversalRunId?: string | null

  @Property({ name: 'traversal_started_at', type: Date, nullable: true })
  traversalStartedAt?: Date | null

  @Property({ name: 'traversal_horizon_from', type: Date, nullable: true })
  traversalHorizonFrom?: Date | null

  @Property({ name: 'traversal_horizon_to', type: Date, nullable: true })
  traversalHorizonTo?: Date | null

  @Property({ name: 'lease_epoch', type: 'bigint', default: '0' })
  leaseEpoch: string = '0'

  @Property({ name: 'settings_updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  settingsUpdatedAt: Date = new Date()

  @Property({ name: 'last_error', type: 'text', nullable: true })
  lastError?: string | null

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'calendar_sync_event_links' })
@Index({
  name: 'calendar_sync_links_conn_ext_uq',
  expression:
    'create unique index "calendar_sync_links_conn_ext_uq" on "calendar_sync_event_links" ("connection_id", "external_event_id") where "external_event_id" is not null and "deleted_at" is null',
})
@Index({
  name: 'calendar_sync_links_conn_interaction_inst_uq',
  expression:
    'create unique index "calendar_sync_links_conn_interaction_inst_uq" on "calendar_sync_event_links" ("connection_id", "interaction_id", "instance_key") where "interaction_id" is not null and "deleted_at" is null and "state" <> \'unlinked\'',
})
@Index({
  name: 'calendar_sync_links_primary_interaction_uq',
  expression:
    'create unique index "calendar_sync_links_primary_interaction_uq" on "calendar_sync_event_links" ("interaction_id") where "is_primary" = true and "deleted_at" is null',
})
@Index({
  name: 'calendar_sync_links_meeting_key_idx',
  expression:
    'create index "calendar_sync_links_meeting_key_idx" on "calendar_sync_event_links" ("organization_id", "ical_uid", "instance_key") where "ical_uid" is not null and "deleted_at" is null',
})
@Index({
  name: 'calendar_sync_links_primary_meeting_uq',
  expression:
    'create unique index "calendar_sync_links_primary_meeting_uq" on "calendar_sync_event_links" ("organization_id", "ical_uid", "instance_key") where "is_primary" = true and "placement" = \'interaction\' and "deleted_at" is null',
})
@Index({
  name: 'calendar_sync_links_detached_idx',
  expression:
    'create index "calendar_sync_links_detached_idx" on "calendar_sync_event_links" ("detached_from_interaction_id") where "detached_from_interaction_id" is not null',
})
@Index({
  name: 'calendar_sync_links_merged_idx',
  expression:
    'create index "calendar_sync_links_merged_idx" on "calendar_sync_event_links" ("merged_from_interaction_id", "state_changed_at") where "merged_from_interaction_id" is not null',
})
@Index({
  name: 'calendar_sync_links_scope_interaction_idx',
  properties: ['tenantId', 'organizationId', 'interactionId'],
})
@Index({
  name: 'calendar_sync_links_conn_series_idx',
  properties: ['connection', 'externalSeriesId'],
})
@Index({
  name: 'calendar_sync_links_stale_state_idx',
  expression:
    'create index "calendar_sync_links_stale_state_idx" on "calendar_sync_event_links" ("state", "state_changed_at") where "state" in (\'promoting\', \'demoting\', \'deleting\')',
})
@Index({
  name: 'calendar_sync_links_conn_seen_idx',
  properties: ['connection', 'lastSeenAt'],
})
@Index({
  name: 'calendar_sync_links_conn_series_starts_idx',
  properties: ['connection', 'externalSeriesId', 'startsAt'],
})
@Index({
  name: 'calendar_sync_links_pending_ext_idx',
  expression:
    'create index "calendar_sync_links_pending_ext_idx" on "calendar_sync_event_links" ("connection_id", "pending_external_event_id") where "pending_external_event_id" is not null',
})
@Index({
  name: 'calendar_sync_links_expand_due_idx',
  expression:
    'create index "calendar_sync_links_expand_due_idx" on "calendar_sync_event_links" ("connection_id", "expansion_next_at") where "expansion_failed_at" is null and ("expansion_started_at" is not null or "expansion_requested_at" is not null)',
})
@Index({
  name: 'calendar_sync_links_recheck_due_idx',
  expression:
    'create index "calendar_sync_links_recheck_due_idx" on "calendar_sync_event_links" ("connection_id", "recheck_next_at") where "recheck_next_at" is not null and "recheck_failed_at" is null',
})
@Index({
  name: 'calendar_sync_links_retire_due_idx',
  expression:
    'create index "calendar_sync_links_retire_due_idx" on "calendar_sync_event_links" ("connection_id", "retire_next_at") where "retire_next_at" is not null and "retire_failed_at" is null',
})
@Index({
  name: 'calendar_sync_links_replace_due_idx',
  expression:
    'create index "calendar_sync_links_replace_due_idx" on "calendar_sync_event_links" ("connection_id", "replace_next_at") where "replace_requested_at" is not null and "replace_failed_at" is null',
})
@Index({
  name: 'calendar_sync_links_attendee_hashes_gin_idx',
  expression:
    'create index "calendar_sync_links_attendee_hashes_gin_idx" on "calendar_sync_event_links" using gin ("attendee_email_hashes") where "deleted_at" is null and "placement" <> \'skipped\'',
})
export class CalendarEventLink {
  [OptionalProps]?:
    | 'insertGeneration'
    | 'isPrimary'
    | 'instanceKey'
    | 'state'
    | 'externalIdentityAt'
    | 'expansionPagesAtMark'
    | 'expansionHighWaterPages'
    | 'expansionRestartsWithoutProgress'
    | 'expansionAttempts'
    | 'recheckVersion'
    | 'recheckAttempts'
    | 'replaceAttempts'
    | 'expansionGeneration'
    | 'retireAttempts'
    | 'stateChangedAt'
    | 'isOrganizer'
    | 'isPrivate'
    | 'pushEnabled'
    | 'conferenceRequested'
    | 'notifyAttendees'
    | 'intentUpdatedAt'
    | 'conferencePending'
    | 'attendeeEmailHashes'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'unlink_reason', type: 'text', nullable: true })
  unlinkReason?: CalendarLinkUnlinkReason | null

  @Property({ name: 'insert_generation', type: 'int', default: 0 })
  insertGeneration: number = 0

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @ManyToOne(() => CalendarConnection, { fieldName: 'connection_id', updateRule: 'cascade', deleteRule: 'cascade' })
  connection!: CalendarConnection

  @Property({ name: 'provider_key', type: 'text' })
  providerKey!: string

  @Property({ name: 'placement', type: 'text' })
  placement!: CalendarLinkPlacement

  @Property({ name: 'is_primary', type: 'boolean', default: false })
  isPrimary: boolean = false

  @Property({ name: 'interaction_id', type: 'uuid', nullable: true })
  interactionId?: string | null

  @Property({ name: 'external_event_id', type: 'text', nullable: true })
  externalEventId?: string | null

  @Property({ name: 'external_series_id', type: 'text', nullable: true })
  externalSeriesId?: string | null

  @Property({ name: 'ical_uid', type: 'text', nullable: true })
  icalUid?: string | null

  @Property({ name: 'instance_key', type: 'text', default: '' })
  instanceKey: string = ''

  @Property({ name: 'origin', type: 'text' })
  origin!: CalendarLinkOrigin

  @Property({ name: 'state', type: 'text', default: 'linked' })
  state: CalendarLinkState = 'linked'

  @Property({ name: 'starts_at', type: Date, nullable: true })
  startsAt?: Date | null

  @Property({ name: 'external_identity_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  externalIdentityAt: Date = new Date()

  @Property({ name: 'merge_outcome', type: 'text', nullable: true })
  mergeOutcome?: 'delete' | 'keep' | null

  @Property({ name: 'merge_duplicate_updated_at', type: Date, nullable: true })
  mergeDuplicateUpdatedAt?: Date | null

  @Property({ name: 'merged_from_interaction_id', type: 'uuid', nullable: true })
  mergedFromInteractionId?: string | null

  @Property({ name: 'pending_write_was_pristine', type: 'boolean', nullable: true })
  pendingWriteWasPristine?: boolean | null

  @Property({ name: 'pending_write_hash', type: 'text', nullable: true })
  pendingWriteHash?: string | null

  @Property({ name: 'last_seen_at', type: Date, nullable: true })
  lastSeenAt?: Date | null

  @Property({ name: 'expansion_page_state', type: 'jsonb', nullable: true })
  expansionPageState?: Record<string, unknown> | null

  @Property({ name: 'expansion_from', type: Date, nullable: true })
  expansionFrom?: Date | null

  @Property({ name: 'expansion_to', type: Date, nullable: true })
  expansionTo?: Date | null

  @Property({ name: 'expansion_started_at', type: Date, nullable: true })
  expansionStartedAt?: Date | null

  @Property({ name: 'expansion_master_version', type: 'text', nullable: true })
  expansionMasterVersion?: string | null

  @Property({ name: 'expansion_covered_until', type: Date, nullable: true })
  expansionCoveredUntil?: Date | null

  @Property({ name: 'expansion_pages_at_mark', type: 'int', default: 0 })
  expansionPagesAtMark: number = 0

  @Property({ name: 'expansion_high_water_at', type: Date, nullable: true })
  expansionHighWaterAt?: Date | null

  @Property({ name: 'expansion_high_water_pages', type: 'int', default: 0 })
  expansionHighWaterPages: number = 0

  @Property({ name: 'expansion_restarts_without_progress', type: 'int', default: 0 })
  expansionRestartsWithoutProgress: number = 0

  @Property({ name: 'expansion_attempts', type: 'int', default: 0 })
  expansionAttempts: number = 0

  @Property({ name: 'expansion_failed_at', type: Date, nullable: true })
  expansionFailedAt?: Date | null

  @Property({ name: 'pending_confirm_before', type: Date, nullable: true })
  pendingConfirmBefore?: Date | null

  @Property({ name: 'pending_confirm_from', type: Date, nullable: true })
  pendingConfirmFrom?: Date | null

  @Property({ name: 'pending_confirm_to', type: Date, nullable: true })
  pendingConfirmTo?: Date | null

  @Property({ name: 'recheck_version', type: 'int', default: 0 })
  recheckVersion: number = 0

  @Property({ name: 'recheck_next_at', type: Date, nullable: true })
  recheckNextAt?: Date | null

  @Property({ name: 'recheck_attempts', type: 'int', default: 0 })
  recheckAttempts: number = 0

  @Property({ name: 'recheck_failed_at', type: Date, nullable: true })
  recheckFailedAt?: Date | null

  @Property({ name: 'replace_requested_at', type: Date, nullable: true })
  replaceRequestedAt?: Date | null

  @Property({ name: 'replace_next_at', type: Date, nullable: true })
  replaceNextAt?: Date | null

  @Property({ name: 'replace_attempts', type: 'int', default: 0 })
  replaceAttempts: number = 0

  @Property({ name: 'replace_failed_at', type: Date, nullable: true })
  replaceFailedAt?: Date | null

  @Property({ name: 'expansion_requested_at', type: Date, nullable: true })
  expansionRequestedAt?: Date | null

  @Property({ name: 'expansion_requested_from', type: Date, nullable: true })
  expansionRequestedFrom?: Date | null

  @Property({ name: 'expansion_requested_to', type: Date, nullable: true })
  expansionRequestedTo?: Date | null

  @Property({ name: 'expansion_next_at', type: Date, nullable: true })
  expansionNextAt?: Date | null

  @Property({ name: 'expansion_generation', type: 'bigint', default: '0' })
  expansionGeneration: string = '0'

  @Property({ name: 'retire_attempts', type: 'int', default: 0 })
  retireAttempts: number = 0

  @Property({ name: 'retire_next_at', type: Date, nullable: true })
  retireNextAt?: Date | null

  @Property({ name: 'retire_failed_at', type: Date, nullable: true })
  retireFailedAt?: Date | null

  @Property({ name: 'expanded_until', type: Date, nullable: true })
  expandedUntil?: Date | null

  @Property({ name: 'last_expansion_completed_at', type: Date, nullable: true })
  lastExpansionCompletedAt?: Date | null

  @Property({ name: 'last_expansion_started_at', type: Date, nullable: true })
  lastExpansionStartedAt?: Date | null

  @Property({ name: 'cancelled_kept_since', type: Date, nullable: true })
  cancelledKeptSince?: Date | null

  @Property({ name: 'status_held_at', type: Date, nullable: true })
  statusHeldAt?: Date | null

  @Property({ name: 'status_at_detach', type: 'text', nullable: true })
  statusAtDetach?: CalendarExternalStatus | null

  @Property({ name: 'external_status', type: 'text', nullable: true })
  externalStatus?: CalendarExternalStatus | null

  @Property({ name: 'pending_external_event_id', type: 'text', nullable: true })
  pendingExternalEventId?: string | null

  @Property({ name: 'last_expansion_from', type: Date, nullable: true })
  lastExpansionFrom?: Date | null

  @Property({ name: 'last_expansion_to', type: Date, nullable: true })
  lastExpansionTo?: Date | null

  @Property({ name: 'recurrence_ends_at', type: Date, nullable: true })
  recurrenceEndsAt?: Date | null

  @Property({ name: 'retired_at', type: Date, nullable: true })
  retiredAt?: Date | null

  @Property({ name: 'state_changed_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  stateChangedAt: Date = new Date()

  @Property({ name: 'auto_promote_suppressed_at', type: Date, nullable: true })
  autoPromoteSuppressedAt?: Date | null

  @Property({ name: 'auto_promote_suppressed_hashes', type: 'text[]', nullable: true })
  autoPromoteSuppressedHashes?: string[] | null

  @Property({ name: 'deletion_marker', type: Date, nullable: true })
  deletionMarker?: Date | null

  @Property({ name: 'detached_from_interaction_id', type: 'uuid', nullable: true })
  detachedFromInteractionId?: string | null

  @Property({ name: 'skip_reason', type: 'text', nullable: true })
  skipReason?: CalendarLinkSkipReason | null

  @Property({ name: 'is_organizer', type: 'boolean', default: false })
  isOrganizer: boolean = false

  @Property({ name: 'is_private', type: 'boolean', default: false })
  isPrivate: boolean = false

  @Property({ name: 'push_enabled', type: 'boolean', default: false })
  pushEnabled: boolean = false

  @Property({ name: 'conference_requested', type: 'boolean', default: false })
  conferenceRequested: boolean = false

  @Property({ name: 'notify_attendees', type: 'boolean', default: false })
  notifyAttendees: boolean = false

  @Property({ name: 'intent_updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  intentUpdatedAt: Date = new Date()

  @Property({ name: 'conference_pending', type: 'boolean', default: false })
  conferencePending: boolean = false

  @Property({ name: 'content_hash', type: 'text', nullable: true })
  contentHash?: string | null

  @Property({ name: 'managed_person_ids', type: 'jsonb', nullable: true })
  managedPersonIds?: string[] | null

  @Property({ name: 'attendee_email_hashes', type: 'text[]', defaultRaw: `'{}'` })
  attendeeEmailHashes: string[] = []

  @Property({ name: 'external_version', type: 'text', nullable: true })
  externalVersion?: string | null

  @Property({ name: 'external_updated_at', type: Date, nullable: true })
  externalUpdatedAt?: Date | null

  @Property({ name: 'synced_interaction_updated_at', type: Date, nullable: true })
  syncedInteractionUpdatedAt?: Date | null

  @Property({ name: 'html_link', type: 'text', nullable: true })
  htmlLink?: string | null

  @Property({ name: 'last_conflict_at', type: Date, nullable: true })
  lastConflictAt?: Date | null

  @Property({ name: 'last_synced_at', type: Date, nullable: true })
  lastSyncedAt?: Date | null

  @Property({ name: 'last_error', type: 'text', nullable: true })
  lastError?: string | null

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'calendar_sync_external_events' })
@Index({ name: 'calendar_sync_external_events_connection_idx', properties: ['connectionId'] })
@Index({
  name: 'calendar_sync_external_events_link_uq',
  expression:
    'create unique index "calendar_sync_external_events_link_uq" on "calendar_sync_external_events" ("link_id") where "deleted_at" is null',
})
@Index({
  name: 'calendar_sync_external_events_scope_starts_idx',
  expression:
    'create index "calendar_sync_external_events_scope_starts_idx" on "calendar_sync_external_events" ("tenant_id", "organization_id", "starts_at") where "deleted_at" is null',
})
@Index({
  name: 'calendar_sync_external_events_owner_starts_idx',
  properties: ['tenantId', 'organizationId', 'ownerUserId', 'startsAt'],
})
export class CalendarExternalEvent {
  [OptionalProps]?: 'isPrivate' | 'isBusy' | 'allDay' | 'attendeeCount' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @ManyToOne(() => CalendarEventLink, { fieldName: 'link_id', updateRule: 'cascade', deleteRule: 'cascade' })
  link!: CalendarEventLink

  @Property({ name: 'connection_id', type: 'uuid' })
  connectionId!: string

  @Property({ name: 'owner_user_id', type: 'uuid' })
  ownerUserId!: string

  @Property({ name: 'provider_key', type: 'text' })
  providerKey!: string

  @Property({ name: 'kind', type: 'text' })
  kind!: CalendarExternalEventKind

  @Property({ name: 'is_private', type: 'boolean', default: false })
  isPrivate: boolean = false

  @Property({ name: 'is_busy', type: 'boolean', default: true })
  isBusy: boolean = true

  @Property({ name: 'all_day', type: 'boolean', default: false })
  allDay: boolean = false

  @Property({ name: 'starts_at', type: Date })
  startsAt!: Date

  @Property({ name: 'ends_at', type: Date })
  endsAt!: Date

  @Property({ name: 'timezone', type: 'text', nullable: true })
  timezone?: string | null

  @Property({ name: 'title', type: 'text', nullable: true })
  title?: string | null

  @Property({ name: 'description', type: 'text', nullable: true })
  description?: string | null

  @Property({ name: 'location', type: 'text', nullable: true })
  location?: string | null

  @Property({ name: 'meeting_url', type: 'text', nullable: true })
  meetingUrl?: string | null

  @Property({ name: 'organizer_email', type: 'text', nullable: true })
  organizerEmail?: string | null

  @Property({ name: 'meeting_provider', type: 'text', nullable: true })
  meetingProvider?: string | null

  @Property({ name: 'meeting_details', type: 'jsonb', nullable: true })
  meetingDetails?: CalendarMeetingDetails | null

  @Property({ name: 'attendees', type: 'jsonb', nullable: true })
  attendees?: CalendarExternalAttendee[] | null

  @Property({ name: 'attendee_count', type: 'int', default: 0 })
  attendeeCount: number = 0

  @Property({ name: 'html_link', type: 'text', nullable: true })
  htmlLink?: string | null

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'calendar_sync_channel_setups' })
@Index({ name: 'calendar_sync_channel_setups_scope_idx', properties: ['tenantId', 'organizationId'] })
@Check({ name: 'calendar_sync_channel_setups_attempts_check', expression: '"attempts" >= 0' })
@Index({
  name: 'calendar_sync_channel_setups_tenant_user_idx',
  properties: ['tenantId', 'userId'],
})
export class CalendarChannelSetup {
  [OptionalProps]?: 'attempts' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ name: 'channel_id', type: 'uuid' })
  channelId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'attempts', type: 'int', default: 0 })
  attempts: number = 0

  @Property({ name: 'attempt_token', type: 'uuid', nullable: true })
  attemptToken?: string | null

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'channel_generation_seen', type: 'bigint', nullable: true })
  channelGenerationSeen?: string | null

  @Property({ name: 'last_attempt_at', type: Date, nullable: true })
  lastAttemptAt?: Date | null

  @Property({ name: 'retry_after_at', type: Date, nullable: true })
  retryAfterAt?: Date | null

  @Property({ name: 'last_error', type: 'text', nullable: true })
  lastError?: string | null

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'calendar_sync_series_identities' })
@Index({ name: 'calendar_sync_series_identities_scope_idx', properties: ['tenantId', 'organizationId'] })
@Index({
  name: 'calendar_sync_series_identities_pending_idx',
  expression:
    'create index "calendar_sync_series_identities_pending_idx" on "calendar_sync_series_identities" ("connection_id", "next_at") where "ical_uid" is null and "failed_at" is null',
})
export class CalendarSeriesIdentity {
  [PrimaryKeyProp]?: ['connectionId', 'seriesExternalId']
  [OptionalProps]?: 'attempts' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ name: 'connection_id', type: 'uuid' })
  connectionId!: string

  @PrimaryKey({ name: 'series_external_id', type: 'text' })
  seriesExternalId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'ical_uid', type: 'text', nullable: true })
  icalUid?: string | null

  @Property({ name: 'attempts', type: 'int', default: 0 })
  attempts: number = 0

  @Property({ name: 'next_at', type: Date, nullable: true })
  nextAt?: Date | null

  @Property({ name: 'failed_at', type: Date, nullable: true })
  failedAt?: Date | null

  @Property({ name: 'master_version', type: 'text', nullable: true })
  masterVersion?: string | null

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'calendar_sync_interaction_statuses' })
@Index({ name: 'calendar_sync_interaction_statuses_scope_idx', properties: ['tenantId', 'organizationId'] })
@Unique({
  name: 'calendar_sync_interaction_statuses_org_interaction_uq',
  properties: ['organizationId', 'interactionId'],
})
export class CalendarInteractionStatus {
  [OptionalProps]?: 'statusBasis' | 'basisUserOwned' | 'observedCanceled' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'interaction_id', type: 'uuid' })
  interactionId!: string

  @Property({ name: 'status_basis', type: 'text', default: 'live' })
  statusBasis: CalendarStatusBasis = 'live'

  @Property({ name: 'basis_user_owned', type: 'boolean', default: false })
  basisUserOwned: boolean = false

  @Property({ name: 'observed_canceled', type: 'boolean', default: false })
  observedCanceled: boolean = false

  @Property({ name: 'status_push_pending_at', type: Date, nullable: true })
  statusPushPendingAt?: Date | null

  @Property({ name: 'last_status_push_updated_at', type: Date, nullable: true })
  lastStatusPushUpdatedAt?: Date | null

  @Property({ name: 'last_status_push_provider_key', type: 'text', nullable: true })
  lastStatusPushProviderKey?: string | null

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'calendar_sync_settings' })
@Index({
  name: 'calendar_sync_settings_scope_uq',
  expression:
    'create unique index "calendar_sync_settings_scope_uq" on "calendar_sync_settings" ("tenant_id", "organization_id") where "deleted_at" is null',
})
export class CalendarSyncSettings {
  [OptionalProps]?: 'autoCreateEnabled' | 'autoCreateExcludedDomains' | 'autoCreateMaxAttendees' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'auto_create_enabled', type: 'boolean', default: false })
  autoCreateEnabled: boolean = false

  @Property({ name: 'auto_create_excluded_domains', type: 'jsonb', defaultRaw: `'[]'::jsonb` })
  autoCreateExcludedDomains: string[] = []

  @Property({ name: 'auto_create_max_attendees', type: 'int', default: 15 })
  autoCreateMaxAttendees: number = 15

  @Property({ name: 'created_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}
