import { DEV_SERVER_CHILD_ENV } from '@open-mercato/shared/lib/encryption/keyRequirement'

export const LEGACY_NEW_RELIC_AGENT_DEPRECATION_WARNING =
  '[deprecated] NEW_RELIC_LICENSE_KEY preloads the legacy New Relic agent (-r newrelic). ' +
  'This bridge and the bundled newrelic dependency are scheduled for removal in 0.12.0. ' +
  'Switch to TELEMETRY_BACKEND=newrelic (OTLP export via @open-mercato/telemetry), or install ' +
  'newrelic in your app and add "-r newrelic" to NODE_OPTIONS yourself. See UPGRADE_NOTES.md.'

let legacyNewRelicWarningShown = false

export function resetLegacyNewRelicWarningForTests(): void {
  legacyNewRelicWarningShown = false
}

/**
 * @deprecated The legacy New Relic host agent preload (`-r newrelic`, enabled by
 * `NEW_RELIC_LICENSE_KEY`) is deprecated; earliest-removal=0.12.0. Export to New Relic
 * over OTLP with `TELEMETRY_BACKEND=newrelic` (`@open-mercato/telemetry`), or install
 * the `newrelic` package yourself and add `-r newrelic` to `NODE_OPTIONS`.
 */
export function applyLegacyNewRelicAgentPreload(
  normalizedNodeOptions: string,
  warn: (message: string) => void,
): string {
  if (!legacyNewRelicWarningShown) {
    legacyNewRelicWarningShown = true
    warn(LEGACY_NEW_RELIC_AGENT_DEPRECATION_WARNING)
  }
  return normalizedNodeOptions.length > 0
    ? `${normalizedNodeOptions} -r newrelic`
    : '-r newrelic'
}

export function buildServerProcessEnvironment(
  environment: NodeJS.ProcessEnv,
  warn: (message: string) => void = console.warn,
): NodeJS.ProcessEnv {
  const runtimeEnv = { ...environment }
  runtimeEnv.NODE_ENV = 'production'
  runtimeEnv.OM_ALLOW_PUBLISHED_DEV_KEY = '0'
  delete runtimeEnv[DEV_SERVER_CHILD_ENV]
  const normalizedNodeOptions = (runtimeEnv.NODE_OPTIONS ?? '')
    .replace(/(?:^|\s)--require=newrelic(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)-r\s+newrelic(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (runtimeEnv.NEW_RELIC_LICENSE_KEY?.trim()) {
    runtimeEnv.NODE_OPTIONS = applyLegacyNewRelicAgentPreload(normalizedNodeOptions, warn)
    return runtimeEnv
  }

  if (normalizedNodeOptions.length > 0) {
    runtimeEnv.NODE_OPTIONS = normalizedNodeOptions
  } else {
    delete runtimeEnv.NODE_OPTIONS
  }

  return runtimeEnv
}
