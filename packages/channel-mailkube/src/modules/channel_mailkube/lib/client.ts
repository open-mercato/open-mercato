import { DEFAULT_BASE_URL, Mailkube } from '@mailkube/mailkube-node'
import { normalizeEnvString } from '@open-mercato/shared/lib/email/config'
import { APP_VERSION } from '@open-mercato/shared/lib/version'

export function createMailkubeClient(apiKey: string, options: { timeoutMs?: number } = {}): Mailkube {
  return new Mailkube({
    apiKey,
    // Passed explicitly so a stray MAILKUBE_BASE_URL on the host cannot send the key elsewhere.
    baseUrl: DEFAULT_BASE_URL,
    userAgentSuffix:
      normalizeEnvString(process.env.OM_INTEGRATION_MAILKUBE_USER_AGENT_SUFFIX) ?? `open-mercato/${APP_VERSION}`,
    timeoutMs: options.timeoutMs,
  })
}
