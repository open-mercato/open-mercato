export type ApmSqlMigration = {
  version: string
  description: string
  statements: readonly string[]
}

export const migration001Init: ApmSqlMigration = {
  version: '001_init',
  description: 'Initialize external APM partitioned tables, heartbeats, completeness, and apm_sum_hist aggregate',
  statements: [
    `CREATE OR REPLACE FUNCTION apm_add_hist(state int4[], next_val int4[])
RETURNS int4[]
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN state IS NULL THEN next_val
    WHEN next_val IS NULL THEN state
    ELSE ARRAY(
      SELECT COALESCE(state[i], 0) + COALESCE(next_val[i], 0)
      FROM generate_series(1, GREATEST(COALESCE(array_length(state, 1), 0), COALESCE(array_length(next_val, 1), 0))) AS i
    )
  END;
$$`,
    `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proname = 'apm_sum_hist'
      AND n.nspname = current_schema()
  ) THEN
    CREATE AGGREGATE apm_sum_hist(int4[]) (
      SFUNC = apm_add_hist,
      STYPE = int4[],
      COMBINEFUNC = apm_add_hist,
      PARALLEL = SAFE
    );
  END IF;
END
$$`,
    `CREATE TABLE IF NOT EXISTS apm_http_buckets_1m (
  bucket_ts timestamptz NOT NULL,
  instance_id text NOT NULL,
  route_key text NOT NULL,
  module_id text NOT NULL DEFAULT '',
  req_count int4 NOT NULL DEFAULT 0,
  ok_count int4 NOT NULL DEFAULT 0,
  err_5xx_count int4 NOT NULL DEFAULT 0,
  conflict_409_count int4 NOT NULL DEFAULT 0,
  slo_met int4 NOT NULL DEFAULT 0,
  slo_total int4 NOT NULL DEFAULT 0,
  apdex_s int4 NOT NULL DEFAULT 0,
  apdex_t int4 NOT NULL DEFAULT 0,
  apdex_f int4 NOT NULL DEFAULT 0,
  buckets_all int4[] NOT NULL,
  buckets_ok int4[] NOT NULL,
  partial boolean NOT NULL DEFAULT false,
  PRIMARY KEY (bucket_ts, instance_id, route_key)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE TABLE IF NOT EXISTS apm_http_buckets_5m (
  bucket_ts timestamptz NOT NULL,
  route_key text NOT NULL,
  module_id text NOT NULL DEFAULT '',
  req_count int4 NOT NULL DEFAULT 0,
  ok_count int4 NOT NULL DEFAULT 0,
  err_5xx_count int4 NOT NULL DEFAULT 0,
  conflict_409_count int4 NOT NULL DEFAULT 0,
  slo_met int4 NOT NULL DEFAULT 0,
  slo_total int4 NOT NULL DEFAULT 0,
  apdex_s int4 NOT NULL DEFAULT 0,
  apdex_t int4 NOT NULL DEFAULT 0,
  apdex_f int4 NOT NULL DEFAULT 0,
  buckets_all int4[] NOT NULL,
  buckets_ok int4[] NOT NULL,
  PRIMARY KEY (bucket_ts, route_key)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_http_buckets_5m_route_ts
  ON apm_http_buckets_5m (route_key, bucket_ts DESC)`,
    `CREATE TABLE IF NOT EXISTS apm_http_buckets_1h (
  bucket_ts timestamptz NOT NULL,
  route_key text NOT NULL,
  module_id text NOT NULL DEFAULT '',
  req_count int4 NOT NULL DEFAULT 0,
  ok_count int4 NOT NULL DEFAULT 0,
  err_5xx_count int4 NOT NULL DEFAULT 0,
  conflict_409_count int4 NOT NULL DEFAULT 0,
  slo_met int4 NOT NULL DEFAULT 0,
  slo_total int4 NOT NULL DEFAULT 0,
  apdex_s int4 NOT NULL DEFAULT 0,
  apdex_t int4 NOT NULL DEFAULT 0,
  apdex_f int4 NOT NULL DEFAULT 0,
  buckets_all int4[] NOT NULL,
  buckets_ok int4[] NOT NULL,
  PRIMARY KEY (bucket_ts, route_key)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_http_buckets_1h_route_ts
  ON apm_http_buckets_1h (route_key, bucket_ts DESC)`,
    `CREATE TABLE IF NOT EXISTS apm_signal_buckets_1m (
  bucket_ts timestamptz NOT NULL,
  instance_id text NOT NULL,
  series_id varchar(16) NOT NULL,
  signal_type text NOT NULL,
  metric_name text NOT NULL,
  target_key text NOT NULL,
  variant text NOT NULL DEFAULT '',
  sample_count int4 NOT NULL DEFAULT 0,
  val_sum float8 NOT NULL DEFAULT 0,
  val_min float8 NOT NULL DEFAULT 0,
  val_max float8 NOT NULL DEFAULT 0,
  hist int4[],
  partial boolean NOT NULL DEFAULT false,
  PRIMARY KEY (bucket_ts, instance_id, series_id)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE TABLE IF NOT EXISTS apm_signal_buckets_5m (
  bucket_ts timestamptz NOT NULL,
  series_id varchar(16) NOT NULL,
  signal_type text NOT NULL,
  metric_name text NOT NULL,
  target_key text NOT NULL,
  variant text NOT NULL DEFAULT '',
  sample_count int4 NOT NULL DEFAULT 0,
  pod_count int4 NOT NULL DEFAULT 1,
  val_sum float8 NOT NULL DEFAULT 0,
  val_min float8 NOT NULL DEFAULT 0,
  val_max float8 NOT NULL DEFAULT 0,
  hist int4[],
  PRIMARY KEY (bucket_ts, series_id)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_signal_buckets_5m_type_metric_ts
  ON apm_signal_buckets_5m (signal_type, metric_name, bucket_ts DESC)`,
    `CREATE TABLE IF NOT EXISTS apm_signal_buckets_1h (
  bucket_ts timestamptz NOT NULL,
  series_id varchar(16) NOT NULL,
  signal_type text NOT NULL,
  metric_name text NOT NULL,
  target_key text NOT NULL,
  variant text NOT NULL DEFAULT '',
  sample_count int4 NOT NULL DEFAULT 0,
  pod_count int4 NOT NULL DEFAULT 1,
  val_sum float8 NOT NULL DEFAULT 0,
  val_min float8 NOT NULL DEFAULT 0,
  val_max float8 NOT NULL DEFAULT 0,
  hist int4[],
  PRIMARY KEY (bucket_ts, series_id)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_signal_buckets_1h_type_metric_ts
  ON apm_signal_buckets_1h (signal_type, metric_name, bucket_ts DESC)`,
    `CREATE TABLE IF NOT EXISTS apm_tenant_health_raw_5m (
  bucket_ts timestamptz NOT NULL,
  instance_id text NOT NULL,
  tenant_id text NOT NULL,
  req_count int4 NOT NULL DEFAULT 0,
  err_5xx_count int4 NOT NULL DEFAULT 0,
  conflict_409_count int4 NOT NULL DEFAULT 0,
  slo_met int4 NOT NULL DEFAULT 0,
  slo_total int4 NOT NULL DEFAULT 0,
  buckets_all int4[] NOT NULL,
  queue_jobs int4 NOT NULL DEFAULT 0,
  queue_failed int4 NOT NULL DEFAULT 0,
  queue_ms_sum float8 NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ts, instance_id, tenant_id)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE TABLE IF NOT EXISTS apm_tenant_health_5m (
  bucket_ts timestamptz NOT NULL,
  tenant_id text NOT NULL,
  req_count int4 NOT NULL DEFAULT 0,
  err_5xx_count int4 NOT NULL DEFAULT 0,
  conflict_409_count int4 NOT NULL DEFAULT 0,
  slo_met int4 NOT NULL DEFAULT 0,
  slo_total int4 NOT NULL DEFAULT 0,
  buckets_all int4[] NOT NULL,
  queue_jobs int4 NOT NULL DEFAULT 0,
  queue_failed int4 NOT NULL DEFAULT 0,
  queue_ms_sum float8 NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ts, tenant_id)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_tenant_health_5m_tenant_ts
  ON apm_tenant_health_5m (tenant_id, bucket_ts DESC)`,
    `CREATE TABLE IF NOT EXISTS apm_tenant_health_1h (
  bucket_ts timestamptz NOT NULL,
  tenant_id text NOT NULL,
  req_count int4 NOT NULL DEFAULT 0,
  err_5xx_count int4 NOT NULL DEFAULT 0,
  conflict_409_count int4 NOT NULL DEFAULT 0,
  slo_met int4 NOT NULL DEFAULT 0,
  slo_total int4 NOT NULL DEFAULT 0,
  buckets_all int4[] NOT NULL,
  queue_jobs int4 NOT NULL DEFAULT 0,
  queue_failed int4 NOT NULL DEFAULT 0,
  queue_ms_sum float8 NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ts, tenant_id)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_tenant_health_1h_tenant_ts
  ON apm_tenant_health_1h (tenant_id, bucket_ts DESC)`,
    `CREATE TABLE IF NOT EXISTS apm_completeness_1m (
  bucket_ts timestamptz NOT NULL,
  instance_id text NOT NULL,
  dropped_events int4 NOT NULL DEFAULT 0,
  flush_failures int4 NOT NULL DEFAULT 0,
  breaker_open_seconds int4 NOT NULL DEFAULT 0,
  route_overflow_hits int4 NOT NULL DEFAULT 0,
  tenant_overflow_hits int4 NOT NULL DEFAULT 0,
  conflict_dropped_rows int4 NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ts, instance_id)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE TABLE IF NOT EXISTS apm_completeness_1h (
  bucket_ts timestamptz NOT NULL,
  dropped_events int4 NOT NULL DEFAULT 0,
  flush_failures int4 NOT NULL DEFAULT 0,
  breaker_open_seconds int4 NOT NULL DEFAULT 0,
  route_overflow_hits int4 NOT NULL DEFAULT 0,
  tenant_overflow_hits int4 NOT NULL DEFAULT 0,
  conflict_dropped_rows int4 NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ts)
) PARTITION BY RANGE (bucket_ts)`,
    `CREATE TABLE IF NOT EXISTS apm_instance_heartbeats (
  instance_id text PRIMARY KEY,
  role text NOT NULL,
  hostname text NOT NULL,
  pid int4 NOT NULL,
  app_version text,
  started_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  stopped_at timestamptz
)`,
    `CREATE INDEX IF NOT EXISTS idx_apm_instance_heartbeats_last_seen
  ON apm_instance_heartbeats (last_seen_at DESC)`,
  ],
}
