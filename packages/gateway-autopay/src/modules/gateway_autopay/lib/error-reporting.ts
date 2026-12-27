import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export type AutopayErrorCode =
  | 'gateway_autopay.setup_preset_failed'
  | 'gateway_autopay.health_check_failed'
  | 'gateway_autopay.cli_configure_failed'
  | 'gateway_autopay.launch_failed'
  | 'gateway_autopay.return_failed'
<<<<<<< HEAD
=======
  | 'gateway_autopay.return_credentials_unavailable'
  | 'gateway_autopay.public_rate_limit_failed'
  | 'gateway_autopay.schedule_registration_failed'
>>>>>>> b64303d95a (fix(payment_gateways): isolate webhook rate-limit buckets without a trusted proxy (#13897) (#14411))

export function reportAutopayError(error: unknown, code: AutopayErrorCode): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'gateway_autopay', code })
  } catch {
    // A failing telemetry sink must never break tenant setup, health probes or the CLI.
  }
}
