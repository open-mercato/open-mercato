import { isIPv6 } from 'node:net'
import { z } from 'zod'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { QueueDriverError } from '@open-mercato/queue/driver'

export const ENTERPRISE_KAFKA_KIT_PACKAGE = '@open-mercato/enterprise-kafka-kit'

export const environmentKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/)
export const kafkaTopicNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9._-]{1,249}$/)
  .refine((value) => value !== '.' && value !== '..', 'Topic name cannot be "." or ".."')
export const kafkaGroupIdSchema = z.string().regex(/^[a-zA-Z0-9._-]{1,200}$/)
export const kafkaExpectedClusterIdSchema = z.string().trim().min(1).max(256)

const kafkaOauthBearerSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mechanism: z.literal('oauthbearer'),
    mode: z.literal('oidc'),
    tokenUrlEnv: environmentKeySchema,
    clientIdEnv: environmentKeySchema,
    clientSecretEnv: environmentKeySchema,
    scope: z.string().min(1).max(512).optional(),
  }),
  z.strictObject({
    mechanism: z.literal('oauthbearer'),
    mode: z.literal('aws-msk-iam'),
    regionEnv: environmentKeySchema.optional(),
    roleArnEnv: environmentKeySchema.optional(),
  }),
])

export const kafkaSaslSchema = z.union([
  z.strictObject({
    mechanism: z.literal('none'),
  }),
  z.strictObject({
    mechanism: z.enum(['plain', 'scram-sha-256', 'scram-sha-512']),
    usernameEnv: environmentKeySchema,
    passwordEnv: environmentKeySchema,
  }),
  kafkaOauthBearerSchema,
])

export const kafkaAuthSchema = z
  .strictObject({
    caFileEnv: environmentKeySchema.optional(),
    certFileEnv: environmentKeySchema.optional(),
    keyFileEnv: environmentKeySchema.optional(),
    sasl: kafkaSaslSchema.optional(),
  })
  .superRefine((auth, ctx) => {
    const hasCert = auth.certFileEnv !== undefined
    const hasKey = auth.keyFileEnv !== undefined
    if (hasCert !== hasKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'certFileEnv and keyFileEnv must be provided together.',
      })
    }
  })

export type KafkaSaslConfig = z.infer<typeof kafkaSaslSchema>
export type KafkaAuthConfig = z.infer<typeof kafkaAuthSchema>

export type ParsedKafkaBroker = {
  host: string
  port: number
  address: string
  isLoopback: boolean
}

export function requireEnterpriseKafka(packageName: string = ENTERPRISE_KAFKA_KIT_PACKAGE): void {
  if (!parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false)) {
    throw new QueueDriverError('enterprise_required', { packageName })
  }
}

export function isStrictLoopbackHost(host: string, bracketedIpv6 = false): boolean {
  if (host.endsWith('.')) return false
  if (bracketedIpv6) {
    return host.toLowerCase() === '::1'
  }
  const lower = host.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1'
}

export function parseKafkaBroker(raw: string): ParsedKafkaBroker | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed !== raw) return null
  if (/[/?#@\s]/.test(trimmed) || trimmed.includes('://')) return null

  let host: string
  let portStr: string
  let bracketedIpv6 = false

  if (trimmed.startsWith('[')) {
    const match = /^\[([^\]]+)\]:([1-9][0-9]{0,4})$/.exec(trimmed)
    if (!match) return null
    host = match[1].toLowerCase()
    portStr = match[2]
    if (!isIPv6(host)) return null
    bracketedIpv6 = true
  } else {
    const lastColon = trimmed.lastIndexOf(':')
    if (lastColon <= 0 || trimmed.indexOf(':') !== lastColon) return null
    host = trimmed.slice(0, lastColon).toLowerCase()
    portStr = trimmed.slice(lastColon + 1)
    if (!/^[1-9][0-9]{0,4}$/.test(portStr)) return null
    if (host.endsWith('.') || host.startsWith('.') || host.includes('..')) return null
    if (!/^[a-z0-9.-]{1,253}$/.test(host)) return null
    if (host === '0.0.0.0') return null
  }

  const port = Number(portStr)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null

  const isLoopback = isStrictLoopbackHost(host, bracketedIpv6)
  const address = bracketedIpv6 ? `[${host}]:${port}` : `${host}:${port}`
  return { host, port, address, isLoopback }
}

export function parseKafkaBrokers(
  rawBrokers: readonly string[],
  tls: boolean,
): ParsedKafkaBroker[] | null {
  if (!Array.isArray(rawBrokers) || rawBrokers.length < 1 || rawBrokers.length > 32) {
    return null
  }
  const parsed: ParsedKafkaBroker[] = []
  for (const raw of rawBrokers) {
    const broker = parseKafkaBroker(raw)
    if (!broker) return null
    parsed.push(broker)
  }
  if (!tls && !parsed.every((broker) => broker.isLoopback)) {
    return null
  }
  return parsed
}

export function validateAuthForTls(auth: KafkaAuthConfig | undefined, tls: boolean): boolean {
  if (!auth) return true
  if (!tls && (auth.caFileEnv || auth.certFileEnv || auth.keyFileEnv)) {
    return false
  }
  return true
}

export function extractCredentialEnvVars(auth: KafkaAuthConfig | undefined): string[] {
  if (!auth) return []
  const vars: string[] = []
  if (auth.keyFileEnv) vars.push(auth.keyFileEnv)
  if (auth.sasl) {
    if (auth.sasl.mechanism === 'plain' || auth.sasl.mechanism === 'scram-sha-256' || auth.sasl.mechanism === 'scram-sha-512') {
      vars.push(auth.sasl.passwordEnv)
    } else if (auth.sasl.mechanism === 'oauthbearer' && auth.sasl.mode === 'oidc') {
      vars.push(auth.sasl.clientSecretEnv)
    } else if (auth.sasl.mechanism === 'oauthbearer' && auth.sasl.mode === 'aws-msk-iam' && auth.sasl.roleArnEnv) {
      vars.push(auth.sasl.roleArnEnv)
    }
  }
  return vars
}

export function isOperatorAuthDistinct(
  operatorAuth: KafkaAuthConfig | undefined,
  otherAuths: readonly (KafkaAuthConfig | undefined)[],
  tls: boolean,
): boolean {
  if (!operatorAuth) return true
  const operatorVars = extractCredentialEnvVars(operatorAuth)
  const otherVars = new Set<string>()
  let otherUsesAmbientAwsIam = false
  for (const other of otherAuths) {
    for (const key of extractCredentialEnvVars(other)) {
      otherVars.add(key)
    }
    if (other?.sasl?.mechanism === 'oauthbearer' && other.sasl.mode === 'aws-msk-iam' && !other.sasl.roleArnEnv) {
      otherUsesAmbientAwsIam = true
    }
  }
  for (const key of operatorVars) {
    if (otherVars.has(key)) return false
  }
  // Ambient AWS MSK IAM without distinct roleArnEnv would share the same process IAM principal.
  if (
    operatorAuth.sasl?.mechanism === 'oauthbearer' &&
    operatorAuth.sasl.mode === 'aws-msk-iam' &&
    !operatorAuth.sasl.roleArnEnv &&
    otherUsesAmbientAwsIam
  ) {
    return false
  }
  // When worker/producer auth defines credentials or TLS is active on non-loopback, operatorAuth must provide distinct credentials.
  if (otherVars.size > 0 && operatorVars.length === 0) {
    const hasNonAmbientMskIam =
      operatorAuth.sasl?.mechanism === 'oauthbearer' &&
      operatorAuth.sasl.mode === 'aws-msk-iam' &&
      !otherUsesAmbientAwsIam
    if (!hasNonAmbientMskIam) return false
  }
  if (tls && operatorVars.length === 0) {
    const hasDistinctMskIam =
      operatorAuth.sasl?.mechanism === 'oauthbearer' &&
      operatorAuth.sasl.mode === 'aws-msk-iam' &&
      !otherUsesAmbientAwsIam
    if (!hasDistinctMskIam) return false
  }
  return true
}
