import type { ApmSqlMigration } from './001_init'

export const RL_MIGRATION_VERSION = '002_rate_limit_overruns'

export const migration002RateLimitOverruns: ApmSqlMigration = {
  version: RL_MIGRATION_VERSION,
  description:
    'Add external APM rate-limit overrun tables, rollup state, apm_merge_hll aggregate, and completeness RL columns',
  statements: [
    `CREATE TABLE IF NOT EXISTS apm_rl_rollup_state (
  id int2 PRIMARY KEY CHECK (id = 1),
  buckets_5m_through timestamptz,
  buckets_1h_through timestamptz,
  offenders_1h_through timestamptz,
  last_1h_rollup_at timestamptz
)`,
    `CREATE OR REPLACE FUNCTION apm_hll_merge_state(state bytea, next_val bytea)
RETURNS bytea
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  res bytea;
  i int;
  a int;
  b int;
BEGIN
  IF state IS NULL OR octet_length(state) <> 64 THEN
    IF next_val IS NULL OR octet_length(next_val) <> 64 THEN
      RETURN state;
    END IF;
    RETURN next_val;
  END IF;
  IF next_val IS NULL OR octet_length(next_val) <> 64 THEN
    RETURN state;
  END IF;
  res := state;
  FOR i IN 0..63 LOOP
    a := get_byte(res, i);
    b := get_byte(next_val, i);
    IF b > a THEN
      res := set_byte(res, i, b);
    END IF;
  END LOOP;
  RETURN res;
END;
$$`,
    `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proname = 'apm_merge_hll'
      AND n.nspname = current_schema()
  ) THEN
    CREATE AGGREGATE apm_merge_hll(bytea) (
      SFUNC = apm_hll_merge_state,
      STYPE = bytea,
      COMBINEFUNC = apm_hll_merge_state,
      PARALLEL = SAFE
    );
  END IF;
END
$$`,
    `CREATE TABLE IF NOT EXISTS apm_rl_buckets_1m (
  bucket_ts timestamptz NOT NULL,
  instance_id text NOT NULL,
  bucket_key varchar(16) NOT NULL,
  route_key text NOT NULL,
  module_id text NOT NULL DEFAULT '',
  policy_key text NOT NULL,
  source text NOT NULL,
  tenant_id text NOT NULL DEFAULT '__unscoped__',
  org_id text NOT NULL DEFAULT '__unscoped__',
  limited_429_count int4 NOT NULL DEFAULT 0,
  fail_closed_503_count int4 NOT NULL DEFAULT 0,
  fail_open_degraded_count int4 NOT NULL DEFAULT 0,
  max_retry_after_sec int4 NOT NULL DEFAULT 0,
  client_hll bytea NOT NULL,
  partial boolean NOT NULL DEFAULT false,
  PRIMARY KEY (bucket_ts, instance_id, bucket_key)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE TABLE IF NOT EXISTS apm_rl_buckets_5m (
  bucket_ts timestamptz NOT NULL,
  bucket_key varchar(16) NOT NULL,
  route_key text NOT NULL,
  module_id text NOT NULL DEFAULT '',
  policy_key text NOT NULL,
  source text NOT NULL,
  tenant_id text NOT NULL DEFAULT '__unscoped__',
  org_id text NOT NULL DEFAULT '__unscoped__',
  limited_429_count int8 NOT NULL DEFAULT 0,
  fail_closed_503_count int8 NOT NULL DEFAULT 0,
  fail_open_degraded_count int8 NOT NULL DEFAULT 0,
  max_retry_after_sec int4 NOT NULL DEFAULT 0,
  client_hll bytea NOT NULL,
  PRIMARY KEY (bucket_ts, bucket_key)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_rl_buckets_5m_route_ts
  ON apm_rl_buckets_5m (route_key, bucket_ts DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_rl_buckets_5m_policy_ts
  ON apm_rl_buckets_5m (policy_key, bucket_ts DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_rl_buckets_5m_tenant_ts
  ON apm_rl_buckets_5m (tenant_id, bucket_ts DESC)`,
    `CREATE TABLE IF NOT EXISTS apm_rl_buckets_1h (
  bucket_ts timestamptz NOT NULL,
  bucket_key varchar(16) NOT NULL,
  route_key text NOT NULL,
  module_id text NOT NULL DEFAULT '',
  policy_key text NOT NULL,
  source text NOT NULL,
  tenant_id text NOT NULL DEFAULT '__unscoped__',
  org_id text NOT NULL DEFAULT '__unscoped__',
  limited_429_count int8 NOT NULL DEFAULT 0,
  fail_closed_503_count int8 NOT NULL DEFAULT 0,
  fail_open_degraded_count int8 NOT NULL DEFAULT 0,
  max_retry_after_sec int4 NOT NULL DEFAULT 0,
  client_hll bytea NOT NULL,
  PRIMARY KEY (bucket_ts, bucket_key)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_rl_buckets_1h_route_ts
  ON apm_rl_buckets_1h (route_key, bucket_ts DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_rl_buckets_1h_policy_ts
  ON apm_rl_buckets_1h (policy_key, bucket_ts DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_rl_buckets_1h_tenant_ts
  ON apm_rl_buckets_1h (tenant_id, bucket_ts DESC)`,
    `CREATE TABLE IF NOT EXISTS apm_rl_offenders_1m (
  bucket_ts timestamptz NOT NULL,
  instance_id text NOT NULL,
  client_hash varchar(16) NOT NULL,
  client_kind text NOT NULL,
  client_hint text,
  top_route_key text NOT NULL,
  top_policy_key text NOT NULL,
  top_source text NOT NULL DEFAULT 'store',
  tenant_id text NOT NULL DEFAULT '__unscoped__',
  org_id text NOT NULL DEFAULT '__unscoped__',
  limited_429_count int4 NOT NULL DEFAULT 0,
  fail_closed_503_count int4 NOT NULL DEFAULT 0,
  est_error int4 NOT NULL DEFAULT 0,
  partial boolean NOT NULL DEFAULT false,
  PRIMARY KEY (bucket_ts, instance_id, client_hash)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE TABLE IF NOT EXISTS apm_rl_offenders_5m (
  bucket_ts timestamptz NOT NULL,
  client_hash varchar(16) NOT NULL,
  client_kind text NOT NULL,
  client_hint text,
  top_route_key text NOT NULL,
  top_policy_key text NOT NULL,
  top_source text NOT NULL DEFAULT 'store',
  tenant_id text NOT NULL DEFAULT '__unscoped__',
  org_id text NOT NULL DEFAULT '__unscoped__',
  limited_429_count int8 NOT NULL DEFAULT 0,
  fail_closed_503_count int8 NOT NULL DEFAULT 0,
  est_error int8 NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ts, client_hash)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_rl_offenders_5m_ts_429
  ON apm_rl_offenders_5m (bucket_ts DESC, limited_429_count DESC)`,
    `CREATE TABLE IF NOT EXISTS apm_rl_offenders_1h (
  bucket_ts timestamptz NOT NULL,
  client_hash varchar(16) NOT NULL,
  client_kind text NOT NULL,
  client_hint text,
  top_route_key text NOT NULL,
  top_policy_key text NOT NULL,
  top_source text NOT NULL DEFAULT 'store',
  tenant_id text NOT NULL DEFAULT '__unscoped__',
  org_id text NOT NULL DEFAULT '__unscoped__',
  limited_429_count int8 NOT NULL DEFAULT 0,
  fail_closed_503_count int8 NOT NULL DEFAULT 0,
  est_error int8 NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ts, client_hash)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_rl_offenders_1h_ts_429
  ON apm_rl_offenders_1h (bucket_ts DESC, limited_429_count DESC)`,
    `ALTER TABLE apm_completeness_1m
  ADD COLUMN IF NOT EXISTS rl_overflow_hits int4 NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rl_shed_rows int4 NOT NULL DEFAULT 0`,
    `ALTER TABLE apm_completeness_1h
  ADD COLUMN IF NOT EXISTS rl_overflow_hits int4 NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rl_shed_rows int4 NOT NULL DEFAULT 0`,
  ],
}
