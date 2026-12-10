import { Migration } from '@mikro-orm/migrations'

export class Migration20261210121000_privacy extends Migration {
  override name = 'Migration20261210121000'

  override up(): void | Promise<void> {
    this.addSql(`
      create table if not exists "privacy_requests" (
        "id" uuid not null default gen_random_uuid(),
        "receipt" text not null,
        "tenant_id" uuid not null,
        "organization_id" uuid null,
        "requested_right" text not null,
        "source" text not null,
        "requester_actor_kind" text not null,
        "requester_actor_id" uuid null,
        "recorder_actor_kind" text not null,
        "recorded_by_user_id" uuid null,
        "approved_by_user_id" uuid null,
        "identity_assurance_state" text not null,
        "candidate_subject" jsonb null,
        "verified_subject" jsonb null,
        "controller_reference" text null,
        "verification_method" text null,
        "verified_by_user_id" uuid null,
        "verified_at" timestamptz null,
        "source_ip" text null,
        "source_ip_attribution" text not null default 'unavailable_no_proxy',
        "source_ip_expires_at" timestamptz null,
        "source_ip_scrubbed_at" timestamptz null,
        "intake_idempotency_key" text null,
        "idempotency_actor_key" text null,
        "intake_payload_hash" text null,
        "state" text not null default 'received',
        "active_action_id" uuid null,
        "linked_run_id" uuid null,
        "linked_run_status" text null,
        "linked_run_action" text null,
        "applied_destructive_effect" boolean not null default false,
        "disposition" text null,
        "closed_by_user_id" uuid null,
        "closed_at" timestamptz null,
        "response_recorded_at" timestamptz null,
        "evidence_scrubbed_at" timestamptz null,
        "retention_expires_at" timestamptz null,
        "received_at" timestamptz not null,
        "review_target_at" timestamptz not null,
        "created_at" timestamptz not null default now(),
        "updated_at" timestamptz not null default now(),
        "deleted_at" timestamptz null,
        constraint "privacy_requests_pkey" primary key ("id")
      );
    `)
    this.addSql(`create unique index if not exists "privacy_requests_receipt_unique" on "privacy_requests" ("receipt");`)
    this.addSql(`create index if not exists "privacy_requests_tenant_org_created_idx" on "privacy_requests" ("tenant_id", "organization_id", "created_at");`)
    this.addSql(`create index if not exists "privacy_requests_tenant_state_created_idx" on "privacy_requests" ("tenant_id", "state", "created_at");`)
    this.addSql(`create unique index if not exists "privacy_requests_intake_idempotency_unique" on "privacy_requests" ("tenant_id", "idempotency_actor_key", "intake_idempotency_key") where "intake_idempotency_key" is not null and "deleted_at" is null;`)
    this.addSql(`create unique index if not exists "privacy_requests_open_portal_removal_unique" on "privacy_requests" ("tenant_id", "organization_id", "requester_actor_id") where "source" = 'portal' and "requested_right" = 'removal' and "state" <> 'closed' and "deleted_at" is null and "requester_actor_id" is not null;`)

    this.addSql(`
      create table if not exists "privacy_request_actions" (
        "id" uuid not null default gen_random_uuid(),
        "request_id" uuid not null,
        "attempt_id" uuid not null,
        "tenant_id" uuid not null,
        "organization_id" uuid null,
        "actor_user_id" uuid null,
        "actor_is_api_key" boolean not null default false,
        "action" text not null,
        "target_subject" jsonb null,
        "request_version" text not null,
        "plan_reference" text null,
        "plan_digest" text not null,
        "review_token_hash" text null,
        "confirmation_phrase" text null,
        "requires_independent_approval" boolean not null default false,
        "confirmation_state" text not null,
        "expires_at" timestamptz not null,
        "confirmed_at" timestamptz null,
        "consumed_at" timestamptz null,
        "dispatch_origin_key" text null,
        "linked_run_id" uuid null,
        "linked_run_status" text null,
        "applied_effects" boolean not null default false,
        "delivery_expired_at" timestamptz null,
        "lease_id" uuid null,
        "lease_expires_at" timestamptz null,
        "dispatch_attempts" integer not null default 0,
        "last_error_code" text null,
        "created_at" timestamptz not null default now(),
        "updated_at" timestamptz not null default now(),
        constraint "privacy_request_actions_pkey" primary key ("id")
      );
    `)
    this.addSql(`create unique index if not exists "privacy_request_actions_attempt_id_unique" on "privacy_request_actions" ("attempt_id");`)
    this.addSql(`create unique index if not exists "privacy_request_actions_dispatch_origin_unique" on "privacy_request_actions" ("dispatch_origin_key") where "dispatch_origin_key" is not null;`)
    this.addSql(`create unique index if not exists "privacy_request_actions_one_live_per_request" on "privacy_request_actions" ("request_id") where "confirmation_state" in ('confirmed', 'dispatching', 'admitted');`)
    this.addSql(`create index if not exists "privacy_request_actions_request_created_idx" on "privacy_request_actions" ("request_id", "created_at");`)
    this.addSql(`create index if not exists "privacy_request_actions_state_lease_idx" on "privacy_request_actions" ("confirmation_state", "lease_expires_at");`)

    this.addSql(`
      create table if not exists "privacy_request_events" (
        "id" uuid not null default gen_random_uuid(),
        "request_id" uuid not null,
        "tenant_id" uuid not null,
        "organization_id" uuid null,
        "transition_id" text null,
        "actor_user_id" uuid null,
        "actor_kind" text not null,
        "decision_code" text not null,
        "action" text null,
        "attempt_id" uuid null,
        "linked_run_id" uuid null,
        "disposition" text null,
        "created_at" timestamptz not null default now(),
        constraint "privacy_request_events_pkey" primary key ("id")
      );
    `)
    this.addSql(`create unique index if not exists "privacy_request_events_transition_id_unique" on "privacy_request_events" ("transition_id") where "transition_id" is not null;`)
    this.addSql(`create index if not exists "privacy_request_events_request_created_idx" on "privacy_request_events" ("request_id", "created_at");`)
    this.addSql(`create index if not exists "privacy_request_events_tenant_created_idx" on "privacy_request_events" ("tenant_id", "created_at");`)
  }

  override down(): void | Promise<void> {
    this.addSql(`drop table if exists "privacy_request_events";`)
    this.addSql(`drop table if exists "privacy_request_actions";`)
    this.addSql(`drop table if exists "privacy_requests";`)
  }
}
