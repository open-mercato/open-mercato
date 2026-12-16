import { Migration } from '@mikro-orm/migrations'

const UUID_PATTERN = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`

function uuidOrNull(expression: string): string {
  return `case when (${expression}) ~ ${UUID_PATTERN} then (${expression})::uuid end`
}

function countOrNull(json: string, text: string): string {
  return `case when jsonb_typeof(${json}) = 'number' then case when (${text})::numeric between 0 and 2147483647 then floor((${text})::numeric)::int end end`
}

const INTEGRITY_CHECK_KINDS = `('evidence_quote', 'reference_exists', 'tool_consulted', 'custom_integrity', 'abstain_or_review')`

export class Migration20261215200000_agent_promoted_run_guardrail_columns extends Migration {
  override name = 'Migration20261215200000_agent_promoted_run_guardrail_columns'

  override up(): void {
    // ── agent_guardrail_checks: first-class check attributes leave evidence jsonb ──
    this.addSql(
      `alter table "agent_guardrail_checks" add column "rule_id" varchar(100) null, add column "outcome" varchar(32) null, add column "holds_auto_approval" boolean not null default false, add column "dropped_count" int null, add column "repaired_count" int null, add column "shadow" boolean not null default false;`,
    )
    this.addSql(`
      update "agent_guardrail_checks" set
        "rule_id" = left(nullif("evidence"->>'ruleId', ''), 100),
        "outcome" = left(nullif("evidence"->>'outcome', ''), 32),
        "holds_auto_approval" = coalesce(("evidence"->>'holdsAutoApproval') = 'true', false),
        "dropped_count" = ${countOrNull(`"evidence"->'dropped'`, `"evidence"->>'dropped'`)},
        "repaired_count" = ${countOrNull(`"evidence"->'repaired'`, `"evidence"->>'repaired'`)},
        "shadow" = coalesce(("evidence"->>'shadow') = 'true', false),
        "evidence" = nullif("evidence" - 'ruleId' - 'outcome' - 'holdsAutoApproval' - 'dropped' - 'repaired' - 'shadow', '{}'::jsonb)
      where jsonb_typeof("evidence") = 'object';
    `)
    this.addSql(
      `create index "agent_guardrail_checks_kind_result_outcome_idx" on "agent_guardrail_checks" ("tenant_id", "organization_id", "kind", "result", "outcome");`,
    )
    this.addSql(
      `create index "agent_guardrail_checks_run_holds_idx" on "agent_guardrail_checks" ("tenant_id", "organization_id", "agent_run_id", "holds_auto_approval") where "holds_auto_approval" = true;`,
    )

    // ── agent_guardrail_sets: kind column isolates grounding and integrity versions ──
    this.addSql(`alter table "agent_guardrail_sets" add column "kind" varchar(32) not null default 'grounding';`)
    this.addSql(`update "agent_guardrail_sets" set "kind" = 'integrity' where "body"->>'kind' = 'integrity';`)
    this.addSql(`alter table "agent_guardrail_sets" drop constraint if exists "agent_guardrail_sets_version_uq";`)
    this.addSql(
      `alter table "agent_guardrail_sets" add constraint "agent_guardrail_sets_version_uq" unique ("organization_id", "kind", "capability", "version");`,
    )

    // ── agent_runs: run-level facts leave the synthetic run.manifest / artifact.capture spans ──
    this.addSql(
      `alter table "agent_runs" add column "invoker_kind" varchar(32) null, add column "invoker_user_id" uuid null, add column "invoker_api_key_id" uuid null, add column "invoker_owner_user_id" uuid null, add column "principal_id" uuid null, add column "principal_user_id" uuid null, add column "on_behalf_of_user_id" uuid null, add column "entry_point" varchar(32) null, add column "channel" varchar(32) null, add column "correlation_id" varchar(128) null, add column "definition_hash" varchar(100) null, add column "capture_level" varchar(16) null, add column "raw_output_key" varchar(500) null, add column "integrity_outcome" varchar(32) null, add column "artifact_capture_failed_count" int not null default 0, add column "artifact_capture_failure_reason" varchar(200) null;`,
    )
    this.addSql(`
      update "agent_runs" as "run" set
        "invoker_kind" = left(nullif("manifest"."attributes"->'om.invoker'->>'kind', ''), 32),
        "invoker_user_id" = ${uuidOrNull(`"manifest"."attributes"->'om.invoker'->>'userId'`)},
        "invoker_api_key_id" = ${uuidOrNull(`"manifest"."attributes"->'om.invoker'->>'apiKeyId'`)},
        "invoker_owner_user_id" = ${uuidOrNull(`"manifest"."attributes"->'om.invoker'->>'ownerUserId'`)},
        "principal_id" = ${uuidOrNull(`"manifest"."attributes"->'om.principal'->>'agentPrincipalId'`)},
        "principal_user_id" = ${uuidOrNull(`"manifest"."attributes"->'om.principal'->>'agentUserId'`)},
        "on_behalf_of_user_id" = ${uuidOrNull(`"manifest"."attributes"->'om.principal'->>'onBehalfOfUserId'`)},
        "entry_point" = left(nullif("manifest"."attributes"->>'om.entry_point', ''), 32),
        "channel" = left(nullif("manifest"."attributes"->>'om.channel', ''), 32),
        "correlation_id" = left(nullif("manifest"."attributes"->>'om.correlation_id', ''), 128),
        "definition_hash" = left(nullif("manifest"."attributes"->>'om.agent.definition_hash', ''), 100),
        "capture_level" = left(nullif("manifest"."attributes"->'om.capture'->>'level', ''), 16),
        "raw_output_key" = left(nullif("manifest"."attributes"->>'om.integrity.raw_output_key', ''), 500)
      from "agent_spans" as "manifest"
      where "manifest"."agent_run_id" = "run"."id"
        and "manifest"."tenant_id" = "run"."tenant_id"
        and "manifest"."organization_id" = "run"."organization_id"
        and "manifest"."name" = 'run.manifest'
        and "manifest"."kind" = 'system'
        and jsonb_typeof("manifest"."attributes") = 'object';
    `)
    this.addSql(`
      update "agent_runs" as "run" set
        "artifact_capture_failed_count" = coalesce(${countOrNull(`"capture"."attributes"->'om.artifact_capture.failed_count'`, `"capture"."attributes"->>'om.artifact_capture.failed_count'`)}, 0),
        "artifact_capture_failure_reason" = left("capture"."attributes"->>'om.artifact_capture.reason', 200)
      from "agent_spans" as "capture"
      where "capture"."agent_run_id" = "run"."id"
        and "capture"."tenant_id" = "run"."tenant_id"
        and "capture"."organization_id" = "run"."organization_id"
        and "capture"."name" = 'artifact.capture'
        and "capture"."kind" = 'system'
        and jsonb_typeof("capture"."attributes"->'om.artifact_capture.failed_count') = 'number';
    `)
    this.addSql(`
      update "agent_runs" as "run" set
        "raw_output_key" = left("check_key"."key", 500)
      from (
        select distinct on ("agent_run_id") "agent_run_id", "tenant_id", "organization_id", "evidence"->'rawOutput'->>'key' as "key"
        from "agent_guardrail_checks"
        where nullif("evidence"->'rawOutput'->>'key', '') is not null
        order by "agent_run_id", "created_at" asc
      ) as "check_key"
      where "check_key"."agent_run_id" = "run"."id"
        and "check_key"."tenant_id" = "run"."tenant_id"
        and "check_key"."organization_id" = "run"."organization_id"
        and "run"."raw_output_key" is null;
    `)
    this.addSql(`
      update "agent_runs" as "run" set
        "integrity_outcome" = case
          when "tally"."needs_review" then 'needs_review'
          when "tally"."flagged" then 'flagged'
          when "tally"."not_applicable" then 'not_applicable'
          when "tally"."changed" then 'repaired'
          else 'clean'
        end
      from (
        select "agent_run_id", "tenant_id", "organization_id",
          bool_or("outcome" = 'needs_review') as "needs_review",
          bool_or("result" = 'block' or "holds_auto_approval") as "flagged",
          bool_or("outcome" = 'not_applicable') as "not_applicable",
          bool_or(coalesce("dropped_count", 0) > 0 or coalesce("repaired_count", 0) > 0) as "changed"
        from "agent_guardrail_checks"
        where "phase" = 'output' and "kind" in ${INTEGRITY_CHECK_KINDS} and "rule_id" is not null
        group by "agent_run_id", "tenant_id", "organization_id"
      ) as "tally"
      where "tally"."agent_run_id" = "run"."id"
        and "tally"."tenant_id" = "run"."tenant_id"
        and "tally"."organization_id" = "run"."organization_id";
    `)
    this.addSql(
      `create index "agent_runs_org_correlation_idx" on "agent_runs" ("organization_id", "correlation_id") where "correlation_id" is not null;`,
    )
    this.addSql(
      `create index "agent_runs_org_invoker_user_created_idx" on "agent_runs" ("organization_id", "invoker_user_id", "created_at") where "invoker_user_id" is not null;`,
    )
    this.addSql(
      `create index "agent_runs_org_entry_point_created_idx" on "agent_runs" ("organization_id", "entry_point", "created_at") where "entry_point" is not null;`,
    )
    this.addSql(
      `create index "agent_runs_org_integrity_outcome_created_idx" on "agent_runs" ("organization_id", "integrity_outcome", "created_at") where "integrity_outcome" is not null;`,
    )
  }

  // Pre-GA: down() restores the schema and the guardrail-check evidence keys only.
  // Run facts written after up() are not copied back into run.manifest /
  // artifact.capture span attributes, so they are lost on rollback.
  override down(): void {
    this.addSql(`drop index if exists "agent_runs_org_integrity_outcome_created_idx";`)
    this.addSql(`drop index if exists "agent_runs_org_entry_point_created_idx";`)
    this.addSql(`drop index if exists "agent_runs_org_invoker_user_created_idx";`)
    this.addSql(`drop index if exists "agent_runs_org_correlation_idx";`)
    this.addSql(
      `alter table "agent_runs" drop column "invoker_kind", drop column "invoker_user_id", drop column "invoker_api_key_id", drop column "invoker_owner_user_id", drop column "principal_id", drop column "principal_user_id", drop column "on_behalf_of_user_id", drop column "entry_point", drop column "channel", drop column "correlation_id", drop column "definition_hash", drop column "capture_level", drop column "raw_output_key", drop column "integrity_outcome", drop column "artifact_capture_failed_count", drop column "artifact_capture_failure_reason";`,
    )

    this.addSql(`alter table "agent_guardrail_sets" drop constraint if exists "agent_guardrail_sets_version_uq";`)
    this.addSql(
      `alter table "agent_guardrail_sets" add constraint "agent_guardrail_sets_version_uq" unique ("organization_id", "capability", "version");`,
    )
    this.addSql(`alter table "agent_guardrail_sets" drop column "kind";`)

    this.addSql(`drop index if exists "agent_guardrail_checks_run_holds_idx";`)
    this.addSql(`drop index if exists "agent_guardrail_checks_kind_result_outcome_idx";`)
    this.addSql(`
      update "agent_guardrail_checks" set "evidence" = coalesce("evidence", '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
        'ruleId', "rule_id",
        'outcome', "outcome",
        'holdsAutoApproval', case when "holds_auto_approval" then true end,
        'dropped', "dropped_count",
        'repaired', "repaired_count",
        'shadow', case when "shadow" then true end
      ))
      where "rule_id" is not null or "outcome" is not null or "holds_auto_approval" or "shadow" or "dropped_count" is not null or "repaired_count" is not null;
    `)
    this.addSql(
      `alter table "agent_guardrail_checks" drop column "rule_id", drop column "outcome", drop column "holds_auto_approval", drop column "dropped_count", drop column "repaired_count", drop column "shadow";`,
    )
  }
}
