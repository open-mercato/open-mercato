import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export type AutopayErrorCode =
  | 'gateway_autopay.setup_preset_failed'
  | 'gateway_autopay.health_check_failed'
  | 'gateway_autopay.cli_configure_failed'
  | 'gateway_autopay.launch_failed'
  | 'gateway_autopay.return_failed'
  | 'gateway_autopay.return_credentials_unavailable'
  | 'gateway_autopay.public_rate_limit_failed'
  | 'gateway_autopay.schedule_registration_failed'

export function reportAutopayError(
  error: unknown,
  code: AutopayErrorCode,
  attributes?: Record<string, string>,
): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'gateway_autopay', code, ...(attributes ? { attributes } : {}) })
  } catch {
    // A failing telemetry sink must never break tenant setup, health probes or the CLI.
  }
}
