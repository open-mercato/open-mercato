import { createHash, createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { ConnectionOptions as TLSConnectionOptions } from 'node:tls'
import type { SASLOptions } from '@platformatic/kafka'
import { defaultProvider } from '@aws-sdk/credential-provider-node'
import { SignatureV4 } from '@smithy/signature-v4'
import { isStrictLoopbackHost, type KafkaAuthConfig } from './config'
import { kafkaError, type KafkaErrorContext } from './errors'

export type AwsCredentialIdentity = {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  expiration?: Date
}

export type AwsCredentialProvider = () => Promise<AwsCredentialIdentity>

type BinaryLike = string | ArrayBuffer | ArrayBufferView

const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/
const AWS_IAM_ROLE_ARN_PATTERN = /^arn:aws(?:-[a-z0-9-]+)?:iam::[0-9]{12}:role\/[\w+=,.@/-]{1,512}$/
const MSK_IAM_SIGNING_SERVICE = 'kafka-cluster'
const MSK_IAM_TOKEN_TTL_SECONDS = 900
const MSK_IAM_USER_AGENT = 'open-mercato-enterprise-kafka-kit'
const OIDC_TOKEN_TIMEOUT_MS = 5_000
const STS_TIMEOUT_MS = 5_000
const TOKEN_REFRESH_MARGIN_MS = 60_000

class NodeSha256 {
  private readonly secret?: BinaryLike
  private hash: ReturnType<typeof createHash> | ReturnType<typeof createHmac>

  constructor(secret?: BinaryLike) {
    this.secret = secret
    this.hash = this.fresh()
  }

  private fresh(): ReturnType<typeof createHash> | ReturnType<typeof createHmac> {
    if (this.secret !== undefined) {
      const key = typeof this.secret === 'string'
        ? Buffer.from(this.secret, 'utf8')
        : ArrayBuffer.isView(this.secret)
          ? Buffer.from(this.secret.buffer, this.secret.byteOffset, this.secret.byteLength)
          : Buffer.from(this.secret)
      return createHmac('sha256', key)
    }
    return createHash('sha256')
  }

  update(data: BinaryLike): void {
    const chunk = typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(data)
    this.hash.update(chunk)
  }

  async digest(): Promise<Uint8Array> {
    return new Uint8Array(this.hash.digest())
  }

  reset(): void {
    this.hash = this.fresh()
  }
}

function readRequiredEnv(
  env: Record<string, string | undefined>,
  key: string,
  context: KafkaErrorContext,
  options: { preserveWhitespace?: boolean } = {},
): string {
  const value = env[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw kafkaError('invalid_configuration', context)
  }
  return options.preserveWhitespace ? value : value.trim()
}

async function readPemFileFromEnv(
  env: Record<string, string | undefined>,
  key: string,
  context: KafkaErrorContext,
): Promise<Buffer> {
  const filePath = readRequiredEnv(env, key, context)
  try {
    const content = await readFile(filePath)
    if (content.length === 0) {
      throw kafkaError('invalid_configuration', context)
    }
    return content
  } catch (error) {
    if (error instanceof Error && error.name === 'QueueDriverError') throw error
    throw kafkaError('invalid_configuration', context)
  }
}

export function validateOidcTokenUrl(rawUrl: string, context: KafkaErrorContext = {}): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw kafkaError('invalid_configuration', context)
  }
  if (parsed.username || parsed.password) {
    throw kafkaError('invalid_configuration', context)
  }
  const rawHost = parsed.hostname
  const bracketedIpv6 = rawHost.startsWith('[') && rawHost.endsWith(']')
  const strippedHost = bracketedIpv6 ? rawHost.slice(1, -1) : rawHost
  const isLoopback = isStrictLoopbackHost(strippedHost, bracketedIpv6)
  if (parsed.protocol === 'https:') {
    return parsed
  }
  if (parsed.protocol === 'http:' && isLoopback) {
    return parsed
  }
  throw kafkaError('invalid_configuration', context)
}

export function validateAwsRoleArn(roleArn: string, context: KafkaErrorContext = {}): string {
  if (!AWS_IAM_ROLE_ARN_PATTERN.test(roleArn)) {
    throw kafkaError('invalid_configuration', context)
  }
  return roleArn
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

const XML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITIES[entity] ?? entity)
}

function extractXmlTag(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(xml)
  return match ? decodeXmlEntities(match[1].trim()) : null
}

async function assumeRoleCredentials(
  region: string,
  roleArn: string,
  baseCredentials: AwsCredentialProvider,
  context: KafkaErrorContext,
): Promise<AwsCredentialIdentity> {
  const hostname = `sts.${region}.amazonaws.com`
  const body = new URLSearchParams({
    Action: 'AssumeRole',
    Version: '2011-06-15',
    RoleArn: roleArn,
    RoleSessionName: 'open-mercato-kafka',
    DurationSeconds: '900',
  }).toString()
  let xml: string
  try {
    const signer = new SignatureV4({
      service: 'sts',
      region,
      credentials: baseCredentials,
      sha256: NodeSha256,
    })
    const signed = await signer.sign({
      method: 'POST',
      protocol: 'https:',
      hostname,
      path: '/',
      headers: {
        host: hostname,
        'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body,
    })
    const response = await fetch(`https://${hostname}/`, {
      method: 'POST',
      headers: signed.headers as Record<string, string>,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(STS_TIMEOUT_MS),
    })
    if (!response.ok) {
      throw kafkaError('unavailable', context)
    }
    xml = await response.text()
  } catch (error) {
    if (error instanceof Error && error.name === 'QueueDriverError') throw error
    throw kafkaError('unavailable', context)
  }
  const accessKeyId = extractXmlTag(xml, 'AccessKeyId')
  const secretAccessKey = extractXmlTag(xml, 'SecretAccessKey')
  const sessionToken = extractXmlTag(xml, 'SessionToken')
  const expirationRaw = extractXmlTag(xml, 'Expiration')
  if (!accessKeyId || !secretAccessKey) {
    throw kafkaError('unavailable', context)
  }
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
    ...(expirationRaw ? { expiration: new Date(expirationRaw) } : {}),
  }
}

export type MskIamTokenInput = {
  region: string
  credentials: AwsCredentialIdentity | AwsCredentialProvider
  signingDate?: Date
}

/**
 * Generates an AWS MSK IAM SASL/OAUTHBEARER token:
 * a base64url-encoded SigV4 presigned GET URL for `kafka-cluster:Connect`
 * against `https://kafka.<region>.amazonaws.com/`.
 */
export async function createMskIamBearerToken(input: MskIamTokenInput): Promise<string> {
  const hostname = `kafka.${input.region}.amazonaws.com`
  const signer = new SignatureV4({
    service: MSK_IAM_SIGNING_SERVICE,
    region: input.region,
    credentials: input.credentials,
    sha256: NodeSha256,
    applyChecksum: false,
  })
  const presigned = await signer.presign(
    {
      method: 'GET',
      protocol: 'https:',
      hostname,
      path: '/',
      query: { Action: 'kafka-cluster:Connect' },
      headers: { host: hostname },
    },
    {
      expiresIn: MSK_IAM_TOKEN_TTL_SECONDS,
      ...(input.signingDate ? { signingDate: input.signingDate } : {}),
    },
  )
  const queryEntries = Object.entries(presigned.query ?? {})
    .flatMap(([key, value]) =>
      Array.isArray(value)
        ? value.map((item) => [key, item] as const)
        : value === null || value === undefined
          ? []
          : [[key, value] as const],
    )
  queryEntries.push(['User-Agent', MSK_IAM_USER_AGENT])
  const canonicalQuery = queryEntries
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${rfc3986(key)}=${rfc3986(String(value))}`)
    .join('&')
  const presignedUrl = `https://${hostname}/?${canonicalQuery}`
  return Buffer.from(presignedUrl, 'utf8').toString('base64url')
}

function createOidcTokenProvider(
  tokenUrl: URL,
  clientId: string,
  clientSecret: string,
  scope: string | undefined,
  context: KafkaErrorContext,
): () => Promise<string> {
  let cached: { token: string; expiresAt: number } | null = null
  return async () => {
    const now = Date.now()
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > now) {
      return cached.token
    }
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      ...(scope ? { scope } : {}),
    })
    let response: Response
    try {
      response = await fetch(tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(OIDC_TOKEN_TIMEOUT_MS),
      })
    } catch {
      throw kafkaError('unavailable', context)
    }
    if (!response.ok) {
      throw kafkaError('unavailable', context)
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      throw kafkaError('unavailable', context)
    }
    const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null
    const token = typeof record?.access_token === 'string' && record.access_token.length > 0 ? record.access_token : null
    if (!token) {
      throw kafkaError('unavailable', context)
    }
    const expiresInSec =
      typeof record?.expires_in === 'number' && Number.isFinite(record.expires_in) && record.expires_in > 0
        ? record.expires_in
        : 300
    cached = {
      token,
      expiresAt: now + expiresInSec * 1000,
    }
    return token
  }
}

export type ResolvedKafkaConnectionAuth = {
  tls?: TLSConnectionOptions
  sasl?: SASLOptions
}

export async function resolveKafkaConnectionAuth(options: {
  tls: boolean
  auth?: KafkaAuthConfig
  env?: Record<string, string | undefined>
  context?: KafkaErrorContext
}): Promise<ResolvedKafkaConnectionAuth> {
  const env = options.env ?? process.env
  const context = options.context ?? {}
  const auth = options.auth

  let tlsConfig: TLSConnectionOptions | undefined
  if (options.tls) {
    tlsConfig = { rejectUnauthorized: true }
    if (auth?.caFileEnv) {
      tlsConfig.ca = await readPemFileFromEnv(env, auth.caFileEnv, context)
    }
    if (auth?.certFileEnv && auth?.keyFileEnv) {
      const [cert, key] = await Promise.all([
        readPemFileFromEnv(env, auth.certFileEnv, context),
        readPemFileFromEnv(env, auth.keyFileEnv, context),
      ])
      tlsConfig.cert = cert
      tlsConfig.key = key
    }
  } else if (auth?.caFileEnv || auth?.certFileEnv || auth?.keyFileEnv) {
    throw kafkaError('invalid_configuration', context)
  }

  let saslConfig: SASLOptions | undefined
  const sasl = auth?.sasl
  if (sasl && sasl.mechanism !== 'none') {
    if (sasl.mechanism === 'plain' || sasl.mechanism === 'scram-sha-256' || sasl.mechanism === 'scram-sha-512') {
      const username = readRequiredEnv(env, sasl.usernameEnv, context)
      const password = readRequiredEnv(env, sasl.passwordEnv, context, { preserveWhitespace: true })
      const mechanismMap = {
        plain: 'PLAIN',
        'scram-sha-256': 'SCRAM-SHA-256',
        'scram-sha-512': 'SCRAM-SHA-512',
      } as const
      saslConfig = {
        mechanism: mechanismMap[sasl.mechanism],
        username,
        password,
      }
    } else if (sasl.mechanism === 'oauthbearer' && sasl.mode === 'oidc') {
      const rawUrl = readRequiredEnv(env, sasl.tokenUrlEnv, context)
      const tokenUrl = validateOidcTokenUrl(rawUrl, context)
      const clientId = readRequiredEnv(env, sasl.clientIdEnv, context)
      const clientSecret = readRequiredEnv(env, sasl.clientSecretEnv, context, { preserveWhitespace: true })
      saslConfig = {
        mechanism: 'OAUTHBEARER',
        token: createOidcTokenProvider(tokenUrl, clientId, clientSecret, sasl.scope, context),
      }
    } else if (sasl.mechanism === 'oauthbearer' && sasl.mode === 'aws-msk-iam') {
      const region = sasl.regionEnv
        ? readRequiredEnv(env, sasl.regionEnv, context)
        : readRequiredEnv(env, 'AWS_REGION', context)
      if (!AWS_REGION_PATTERN.test(region)) {
        throw kafkaError('invalid_configuration', context)
      }
      const roleArn = sasl.roleArnEnv
        ? validateAwsRoleArn(readRequiredEnv(env, sasl.roleArnEnv, context), context)
        : undefined
      const baseCredentials = defaultProvider()
      let cachedAssumed: { creds: AwsCredentialIdentity; expiresAt: number } | null = null
      const resolveCredentials: AwsCredentialProvider = async () => {
        if (!roleArn) return baseCredentials()
        const now = Date.now()
        if (cachedAssumed && cachedAssumed.expiresAt - TOKEN_REFRESH_MARGIN_MS > now) {
          return cachedAssumed.creds
        }
        const assumed = await assumeRoleCredentials(region, roleArn, baseCredentials, context)
        cachedAssumed = {
          creds: assumed,
          expiresAt: assumed.expiration ? assumed.expiration.getTime() : now + 14 * 60 * 1000,
        }
        return assumed
      }
      saslConfig = {
        mechanism: 'OAUTHBEARER',
        token: () => createMskIamBearerToken({ region, credentials: resolveCredentials }),
      }
    }
  }

  return {
    ...(tlsConfig ? { tls: tlsConfig } : {}),
    ...(saslConfig ? { sasl: saslConfig } : {}),
  }
}
