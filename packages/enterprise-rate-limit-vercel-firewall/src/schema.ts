import { z } from 'zod'
import {
  RateLimitAdmissionProviderError,
  readRateLimitAdmissionDigestKey,
  readRateLimitAdmissionNamespace,
  validateAdmissionPolicyRequirements,
  type RateLimitAdmissionPolicyDefinition,
  type RateLimitAdmissionSettingsIssue,
} from '@open-mercato/shared/lib/ratelimit/admission'

export const VERCEL_FIREWALL_ADMISSION_PROVIDER_ID = 'open-mercato/vercel-firewall' as const
export const DEFAULT_VERCEL_FIREWALL_TIMEOUT_MS = 1500
export const MIN_VERCEL_FIREWALL_TIMEOUT_MS = 50
export const MAX_VERCEL_FIREWALL_TIMEOUT_MS = 10_000

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const RULE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const POLICY_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/
const NAMESPACE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const HTTP_METHOD_PATTERN = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i
const ROUTE_PATH_PATTERN = /^\/[a-zA-Z0-9/_:-]*(\/\*)?$/

function isValidHostname(raw: string): boolean {
  const value = raw.trim().toLowerCase()
  if (!value || value.length > 253) return false
  // Explicitly reject @vercel/firewall's internal testing sentinel and any URL/path/port injection
  if (value === 'ignore-for-testing') return false
  if (value.includes('://') || value.includes('/') || value.includes(':') || value.includes('?') || value.includes('#') || value.includes('@') || /\s/.test(value)) {
    return false
  }
  const labels = value.split('.')
  if (labels.length < 2) return false
  return labels.every((label) => HOSTNAME_LABEL.test(label))
}

const trustedHostnameSchema = z
  .string()
  .trim()
  .refine(isValidHostname, 'Must be a valid DNS hostname without scheme, port, or path')
  .transform((value) => value.toLowerCase())

const routeMatcherSchema = z
  .object({
    path: z.string().trim().min(1).regex(ROUTE_PATH_PATTERN, 'Route path must start with "/"'),
    methods: z
      .array(z.string().trim().regex(HTTP_METHOD_PATTERN, 'Invalid HTTP method').transform((m) => m.toUpperCase()))
      .min(1)
      .optional(),
  })
  .strict()

const policyRequirementsSchema = z
  .object({
    globalConsistency: z.boolean().optional(),
    dynamicThreshold: z.boolean().optional(),
    weight: z.number().int().optional(),
    requiresReset: z.boolean().optional(),
    requireShared: z.boolean().optional(),
  })
  .strict()

const policyMappingSchema = z
  .object({
    ruleId: z.string().trim().min(1).regex(RULE_ID_PATTERN, 'Invalid Vercel Firewall rule ID'),
    identityScope: z.enum(['tenant', 'user', 'api_key']),
    routes: z.array(routeMatcherSchema).optional(),
    failClosed: z.boolean().optional(),
    requirements: policyRequirementsSchema.optional(),
  })
  .strict()

export const vercelFirewallAdmissionSettingsSchema = z
  .object({
    /** Trusted Vercel project hostname (e.g. "app.example.com" or "my-app.vercel.app"). Never read from inbound Host header. */
    host: trustedHostnameSchema,
    /** Explicit trusted hostname used when NODE_ENV !== "production" (prevents SDK silent dev no-op). */
    developmentHost: trustedHostnameSchema.optional(),
    /** Deployment namespace mixed into HMAC-SHA256 bucket digests (default: OM_RATE_LIMIT_ADMISSION_NAMESPACE or "default"). */
    namespace: z.string().trim().regex(NAMESPACE_PATTERN, 'Invalid admission namespace').optional(),
    /** Shared secret (>= 16 chars) for host-side HMAC-SHA256 bucket-key derivation. */
    digestKey: z.string().trim().min(16, 'Digest key must be at least 16 characters').optional(),
    /** Bounded per-request SDK timeout in milliseconds (50..10000, default 1500). */
    timeoutMs: z
      .number()
      .int()
      .min(MIN_VERCEL_FIREWALL_TIMEOUT_MS)
      .max(MAX_VERCEL_FIREWALL_TIMEOUT_MS)
      .default(DEFAULT_VERCEL_FIREWALL_TIMEOUT_MS),
    /** Explicit opt-in mapping from stable OM policy IDs to operator-published Vercel Firewall rule IDs. */
    policies: z.record(z.string().regex(POLICY_ID_PATTERN, 'Invalid policy ID'), policyMappingSchema).default({}),
  })
  .strict()

export type VercelFirewallPolicyMapping = z.infer<typeof policyMappingSchema>
export type VercelFirewallAdmissionSettingsInput = z.input<typeof vercelFirewallAdmissionSettingsSchema>

export type NormalizedVercelFirewallPolicy = RateLimitAdmissionPolicyDefinition & {
  readonly ruleId: string
}

export type NormalizedVercelFirewallSettings = {
  readonly host: string
  readonly developmentHost?: string
  readonly namespace: string
  readonly digestKey: string
  readonly timeoutMs: number
  readonly policies: ReadonlyMap<string, NormalizedVercelFirewallPolicy>
}

export function parseVercelFirewallAdmissionSettings(
  rawSettings: unknown,
  env: NodeJS.ProcessEnv = process.env,
): NormalizedVercelFirewallSettings {
  let candidate: unknown = rawSettings
  if (rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)) {
    const normalizedInput: Record<string, unknown> = { ...(rawSettings as Record<string, unknown>) }
    if (normalizedInput.namespace === undefined) {
      normalizedInput.namespace = readRateLimitAdmissionNamespace(env)
    }
    if (normalizedInput.digestKey === undefined) {
      const envDigest = readRateLimitAdmissionDigestKey(env)
      if (envDigest !== undefined) {
        normalizedInput.digestKey = envDigest
      }
    }
    candidate = normalizedInput
  }

  const parsed = vercelFirewallAdmissionSettingsSchema.safeParse(candidate)
  if (!parsed.success) {
    const issues: RateLimitAdmissionSettingsIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path,
      code: issue.code,
    }))
    throw new RateLimitAdmissionProviderError(
      'invalid_settings',
      '[internal] Invalid configuration for rate-limit admission provider "open-mercato/vercel-firewall".',
      { issues },
    )
  }

  if (!parsed.data.digestKey) {
    throw new RateLimitAdmissionProviderError(
      'invalid_settings',
      '[internal] Rate-limit admission provider "open-mercato/vercel-firewall" requires OM_RATE_LIMIT_ADMISSION_DIGEST_KEY (or digestKey setting) of at least 16 characters.',
      { issues: [{ path: ['digestKey'], code: 'custom' }] },
    )
  }

  const policies = new Map<string, NormalizedVercelFirewallPolicy>()
  for (const [policyId, mapping] of Object.entries(parsed.data.policies)) {
    const unsupported = validateAdmissionPolicyRequirements(mapping.requirements)
    if (unsupported) {
      throw new RateLimitAdmissionProviderError(
        'invalid_settings',
        `[internal] Policy "${policyId}" declares unsupported requirement (${unsupported}) for regional provider "${VERCEL_FIREWALL_ADMISSION_PROVIDER_ID}".`,
        { issues: [{ path: ['policies', policyId, 'requirements'], code: 'custom' }] },
      )
    }
    policies.set(policyId, {
      policyId,
      ruleId: mapping.ruleId,
      identityScope: mapping.identityScope,
      routes: mapping.routes,
      failClosed: mapping.failClosed ?? true,
      requirements: mapping.requirements,
    })
  }

  return {
    host: parsed.data.host,
    developmentHost: parsed.data.developmentHost,
    namespace: parsed.data.namespace ?? 'default',
    digestKey: parsed.data.digestKey,
    timeoutMs: parsed.data.timeoutMs,
    policies,
  }
}
