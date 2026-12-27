import { Migration } from '@mikro-orm/migrations'

export class Migration20261215123000_calendar_sync extends Migration {
  override name = 'Migration20261215123000_calendar_sync'

  override up(): void {
    this.addSql(`
      create table if not exists "calendar_sync_connections" (
        "id" uuid not null default gen_random_uuid(),
        "tenant_id" uuid not null,
        "organization_id" uuid null,
        "provider_key" text not null,
        "channel_id" uuid not null,
        "user_id" uuid not null,
        "external_calendar_id" text not null,
        "status" text not null default 'active',
        "cleanup_attempts" int not null default 0,
        "last_provider_success_at" timestamptz(6) null,
        "last_listing_completed_started_at" timestamptz(6) null,
        "rate_limit_report_pending" boolean not null default false,
        "last_rate_limit_report_at" timestamptz(6) null,
        "traversal_invalidations" int not null default 0,
        "rate_limited_since" timestamptz(6) null,
        "last_inbound_failure_report_at" timestamptz(6) null,
        "channel_generation" bigint not null default 0,
        "consecutive_failures" int not null default 0,
        "last_reconcile_requested_at" timestamptz(6) null,
        "cleanup_epoch" bigint null,
        "paused_reason" text null,
        "provider_state" jsonb null,
        "provider_page_state" jsonb null,
        "sync_lease_until" timestamptz(6) null,
        "sync_lease_owner" uuid null,
        "share_event_details" boolean not null default true,
        "import_interaction_type" text not null default 'meeting',
        "push_default_enabled" boolean not null default true,
        "notify_attendees_default" boolean not null default true,
        "last_full_sync_at" timestamptz(6) null,
        "last_incremental_sync_at" timestamptz(6) null,
        "status_changed_at" timestamptz(6) not null default now(),
        "full_resync_requested_at" timestamptz(6) null,
        "last_forced_full_request_at" timestamptz(6) null,
        "last_retention_at" timestamptz(6) null,
        "full_resync_progress_job_id" uuid null,
        "traversal_mode" text null,
        "traversal_run_id" uuid null,
        "traversal_started_at" timestamptz(6) null,
        "traversal_horizon_from" timestamptz(6) null,
        "traversal_horizon_to" timestamptz(6) null,
        "lease_epoch" bigint not null default 0,
        "settings_updated_at" timestamptz(6) not null default now(),
        "last_error" text null,
        "created_at" timestamptz(6) not null default now(),
        "updated_at" timestamptz(6) not null default now(),
        "deleted_at" timestamptz(6) null,
        constraint "calendar_sync_connections_pkey" primary key ("id")
      );
    `)
    this.addSql('create unique index if not exists "calendar_sync_connections_channel_cal_uq" on "calendar_sync_connections" ("channel_id", "external_calendar_id") where "deleted_at" is null;')
    this.addSql('create index if not exists "calendar_sync_connections_scope_user_idx" on "calendar_sync_connections" ("tenant_id", "organization_id", "user_id");')
    this.addSql('create index if not exists "calendar_sync_connections_null_org_idx" on "calendar_sync_connections" ("tenant_id") where "organization_id" is null;')

    this.addSql(`
      create table if not exists "calendar_sync_event_links" (
        "id" uuid not null default gen_random_uuid(),
        "unlink_reason" text null,
        "insert_generation" int not null default 0,
        "tenant_id" uuid not null,
        "organization_id" uuid not null,
        "connection_id" uuid not null,
        "provider_key" text not null,
        "placement" text not null,
        "is_primary" boolean not null default false,
        "interaction_id" uuid null,
        "external_event_id" text null,
        "external_series_id" text null,
        "ical_uid" text null,
        "instance_key" text not null default '',
        "origin" text not null,
        "state" text not null default 'linked',
        "starts_at" timestamptz(6) null,
        "external_identity_at" timestamptz(6) not null default now(),
        "merge_outcome" text null,
        "merge_duplicate_updated_at" timestamptz(6) null,
        "merged_from_interaction_id" uuid null,
        "pending_write_was_pristine" boolean null,
        "pending_write_hash" text null,
        "last_seen_at" timestamptz(6) null,
        "expansion_page_state" jsonb null,
        "expansion_from" timestamptz(6) null,
        "expansion_to" timestamptz(6) null,
        "expansion_started_at" timestamptz(6) null,
        "expansion_master_version" text null,
        "expansion_covered_until" timestamptz(6) null,
        "expansion_pages_at_mark" int not null default 0,
        "expansion_high_water_at" timestamptz(6) null,
        "expansion_high_water_pages" int not null default 0,
        "expansion_restarts_without_progress" int not null default 0,
        "expansion_attempts" int not null default 0,
        "expansion_failed_at" timestamptz(6) null,
        "pending_confirm_before" timestamptz(6) null,
        "pending_confirm_from" timestamptz(6) null,
        "pending_confirm_to" timestamptz(6) null,
        "recheck_version" int not null default 0,
        "recheck_next_at" timestamptz(6) null,
        "recheck_attempts" int not null default 0,
        "recheck_failed_at" timestamptz(6) null,
        "replace_requested_at" timestamptz(6) null,
        "replace_next_at" timestamptz(6) null,
        "replace_attempts" int not null default 0,
        "replace_failed_at" timestamptz(6) null,
        "expansion_requested_at" timestamptz(6) null,
        "expansion_requested_from" timestamptz(6) null,
        "expansion_requested_to" timestamptz(6) null,
        "expansion_next_at" timestamptz(6) null,
        "expansion_generation" bigint not null default 0,
        "retire_attempts" int not null default 0,
        "retire_next_at" timestamptz(6) null,
        "retire_failed_at" timestamptz(6) null,
        "expanded_until" timestamptz(6) null,
        "last_expansion_completed_at" timestamptz(6) null,
        "last_expansion_started_at" timestamptz(6) null,
        "cancelled_kept_since" timestamptz(6) null,
        "status_held_at" timestamptz(6) null,
        "status_at_detach" text null,
        "external_status" text null,
        "pending_external_event_id" text null,
        "last_expansion_from" timestamptz(6) null,
        "last_expansion_to" timestamptz(6) null,
        "recurrence_ends_at" timestamptz(6) null,
        "retired_at" timestamptz(6) null,
        "state_changed_at" timestamptz(6) not null default now(),
        "auto_promote_suppressed_at" timestamptz(6) null,
        "auto_promote_suppressed_hashes" text[] null,
        "deletion_marker" timestamptz(6) null,
        "detached_from_interaction_id" uuid null,
        "skip_reason" text null,
        "is_organizer" boolean not null default false,
        "is_private" boolean not null default false,
        "push_enabled" boolean not null default false,
        "conference_requested" boolean not null default false,
        "notify_attendees" boolean not null default false,
        "intent_updated_at" timestamptz(6) not null default now(),
        "conference_pending" boolean not null default false,
        "content_hash" text null,
        "managed_person_ids" jsonb null,
        "attendee_email_hashes" text[] not null default '{}',
        "external_version" text null,
        "external_updated_at" timestamptz(6) null,
        "synced_interaction_updated_at" timestamptz(6) null,
        "html_link" text null,
        "last_conflict_at" timestamptz(6) null,
        "last_synced_at" timestamptz(6) null,
        "last_error" text null,
        "created_at" timestamptz(6) not null default now(),
        "updated_at" timestamptz(6) not null default now(),
        "deleted_at" timestamptz(6) null,
        constraint "calendar_sync_event_links_pkey" primary key ("id"),
        constraint "calendar_sync_event_links_connection_id_foreign" foreign key ("connection_id") references "calendar_sync_connections" ("id") on update cascade on delete cascade
      );
    `)
    this.addSql('create unique index if not exists "calendar_sync_links_conn_ext_uq" on "calendar_sync_event_links" ("connection_id", "external_event_id") where "external_event_id" is not null and "deleted_at" is null;')
    this.addSql('create unique index if not exists "calendar_sync_links_conn_interaction_inst_uq" on "calendar_sync_event_links" ("connection_id", "interaction_id", "instance_key") where "interaction_id" is not null and "deleted_at" is null and "state" <> \'unlinked\';')
    this.addSql('create unique index if not exists "calendar_sync_links_primary_interaction_uq" on "calendar_sync_event_links" ("interaction_id") where "is_primary" = true and "deleted_at" is null;')
    this.addSql('create index if not exists "calendar_sync_links_meeting_key_idx" on "calendar_sync_event_links" ("organization_id", "ical_uid", "instance_key") where "ical_uid" is not null and "deleted_at" is null;')
    this.addSql('create unique index if not exists "calendar_sync_links_primary_meeting_uq" on "calendar_sync_event_links" ("organization_id", "ical_uid", "instance_key") where "is_primary" = true and "placement" = \'interaction\' and "deleted_at" is null;')
    this.addSql('create index if not exists "calendar_sync_links_detached_idx" on "calendar_sync_event_links" ("detached_from_interaction_id") where "detached_from_interaction_id" is not null;')
    this.addSql('create index if not exists "calendar_sync_links_merged_idx" on "calendar_sync_event_links" ("merged_from_interaction_id", "state_changed_at") where "merged_from_interaction_id" is not null;')
    this.addSql('create index if not exists "calendar_sync_links_scope_interaction_idx" on "calendar_sync_event_links" ("tenant_id", "organization_id", "interaction_id");')
    this.addSql('create index if not exists "calendar_sync_links_conn_series_idx" on "calendar_sync_event_links" ("connection_id", "external_series_id");')
    this.addSql('create index if not exists "calendar_sync_links_stale_state_idx" on "calendar_sync_event_links" ("state", "state_changed_at") where "state" in (\'promoting\', \'demoting\', \'deleting\');')
    this.addSql('create index if not exists "calendar_sync_links_conn_seen_idx" on "calendar_sync_event_links" ("connection_id", "last_seen_at");')
    this.addSql('create index if not exists "calendar_sync_links_conn_series_starts_idx" on "calendar_sync_event_links" ("connection_id", "external_series_id", "starts_at");')
    this.addSql('create index if not exists "calendar_sync_links_pending_ext_idx" on "calendar_sync_event_links" ("connection_id", "pending_external_event_id") where "pending_external_event_id" is not null;')
    this.addSql('create index if not exists "calendar_sync_links_expand_due_idx" on "calendar_sync_event_links" ("connection_id", "expansion_next_at") where "expansion_failed_at" is null and ("expansion_started_at" is not null or "expansion_requested_at" is not null);')
    this.addSql('create index if not exists "calendar_sync_links_recheck_due_idx" on "calendar_sync_event_links" ("connection_id", "recheck_next_at") where "recheck_next_at" is not null and "recheck_failed_at" is null;')
    this.addSql('create index if not exists "calendar_sync_links_retire_due_idx" on "calendar_sync_event_links" ("connection_id", "retire_next_at") where "retire_next_at" is not null and "retire_failed_at" is null;')
    this.addSql('create index if not exists "calendar_sync_links_replace_due_idx" on "calendar_sync_event_links" ("connection_id", "replace_next_at") where "replace_requested_at" is not null and "replace_failed_at" is null;')
    this.addSql('create index if not exists "calendar_sync_links_attendee_hashes_gin_idx" on "calendar_sync_event_links" using gin ("attendee_email_hashes") where "deleted_at" is null and "placement" <> \'skipped\';')

    this.addSql(`
      create table if not exists "calendar_sync_external_events" (
        "id" uuid not null default gen_random_uuid(),
        "tenant_id" uuid not null,
        "organization_id" uuid not null,
        "link_id" uuid not null,
        "connection_id" uuid not null,
        "owner_user_id" uuid not null,
        "provider_key" text not null,
        "kind" text not null,
        "is_private" boolean not null default false,
        "is_busy" boolean not null default true,
        "all_day" boolean not null default false,
        "starts_at" timestamptz(6) not null,
        "ends_at" timestamptz(6) not null,
        "timezone" text null,
        "title" text null,
        "description" text null,
        "location" text null,
        "meeting_url" text null,
        "organizer_email" text null,
        "meeting_provider" text null,
        "meeting_details" jsonb null,
        "attendees" jsonb null,
        "attendee_count" int not null default 0,
        "html_link" text null,
        "created_at" timestamptz(6) not null default now(),
        "updated_at" timestamptz(6) not null default now(),
        "deleted_at" timestamptz(6) null,
        constraint "calendar_sync_external_events_pkey" primary key ("id"),
        constraint "calendar_sync_external_events_link_id_foreign" foreign key ("link_id") references "calendar_sync_event_links" ("id") on update cascade on delete cascade
      );
    `)
    this.addSql('create unique index if not exists "calendar_sync_external_events_link_uq" on "calendar_sync_external_events" ("link_id") where "deleted_at" is null;')
    this.addSql('create index if not exists "calendar_sync_external_events_scope_starts_idx" on "calendar_sync_external_events" ("tenant_id", "organization_id", "starts_at") where "deleted_at" is null;')
    this.addSql('create index if not exists "calendar_sync_external_events_owner_starts_idx" on "calendar_sync_external_events" ("tenant_id", "organization_id", "owner_user_id", "starts_at");')

    this.addSql(`
      create table if not exists "calendar_sync_channel_setups" (
        "channel_id" uuid not null,
        "tenant_id" uuid not null,
        "organization_id" uuid null,
        "attempts" int not null default 0 check ("attempts" >= 0),
        "attempt_token" uuid null,
        "user_id" uuid not null,
        "channel_generation_seen" bigint null,
        "last_attempt_at" timestamptz(6) null,
        "retry_after_at" timestamptz(6) null,
        "last_error" text null,
        "created_at" timestamptz(6) not null default now(),
        "updated_at" timestamptz(6) not null default now(),
        constraint "calendar_sync_channel_setups_pkey" primary key ("channel_id")
      );
    `)
    this.addSql('create index if not exists "calendar_sync_channel_setups_tenant_user_idx" on "calendar_sync_channel_setups" ("tenant_id", "user_id");')

    this.addSql(`
      create table if not exists "calendar_sync_series_identities" (
        "connection_id" uuid not null,
        "series_external_id" text not null,
        "tenant_id" uuid not null,
        "organization_id" uuid not null,
        "ical_uid" text null,
        "attempts" int not null default 0,
        "next_at" timestamptz(6) null,
        "failed_at" timestamptz(6) null,
        "master_version" text null,
        "created_at" timestamptz(6) not null default now(),
        "updated_at" timestamptz(6) not null default now(),
        constraint "calendar_sync_series_identities_pkey" primary key ("connection_id", "series_external_id")
      );
    `)
    this.addSql('create index if not exists "calendar_sync_series_identities_pending_idx" on "calendar_sync_series_identities" ("connection_id", "next_at") where "ical_uid" is null and "failed_at" is null;')

    this.addSql(`
      create table if not exists "calendar_sync_interaction_statuses" (
        "id" uuid not null default gen_random_uuid(),
        "tenant_id" uuid not null,
        "organization_id" uuid not null,
        "interaction_id" uuid not null,
        "status_basis" text not null default 'live',
        "basis_user_owned" boolean not null default false,
        "observed_canceled" boolean not null default false,
        "status_push_pending_at" timestamptz(6) null,
        "last_status_push_updated_at" timestamptz(6) null,
        "last_status_push_provider_key" text null,
        "created_at" timestamptz(6) not null default now(),
        "updated_at" timestamptz(6) not null default now(),
        constraint "calendar_sync_interaction_statuses_pkey" primary key ("id"),
        constraint "calendar_sync_interaction_statuses_org_interaction_uq" unique ("organization_id", "interaction_id")
      );
    `)

    this.addSql(`
      create table if not exists "calendar_sync_settings" (
        "id" uuid not null default gen_random_uuid(),
        "tenant_id" uuid not null,
        "organization_id" uuid not null,
        "auto_create_enabled" boolean not null default false,
        "auto_create_excluded_domains" jsonb not null default '[]'::jsonb,
        "auto_create_max_attendees" int not null default 15,
        "created_at" timestamptz(6) not null default now(),
        "updated_at" timestamptz(6) not null default now(),
        "deleted_at" timestamptz(6) null,
        constraint "calendar_sync_settings_pkey" primary key ("id")
      );
    `)
    this.addSql('create unique index if not exists "calendar_sync_settings_scope_uq" on "calendar_sync_settings" ("tenant_id", "organization_id") where "deleted_at" is null;')
  }

  override down(): void {
    this.addSql('drop table if exists "calendar_sync_settings" cascade;')
    this.addSql('drop table if exists "calendar_sync_interaction_statuses" cascade;')
    this.addSql('drop table if exists "calendar_sync_series_identities" cascade;')
    this.addSql('drop table if exists "calendar_sync_channel_setups" cascade;')
    this.addSql('drop table if exists "calendar_sync_external_events" cascade;')
    this.addSql('drop table if exists "calendar_sync_event_links" cascade;')
    this.addSql('drop table if exists "calendar_sync_connections" cascade;')
  }
}
