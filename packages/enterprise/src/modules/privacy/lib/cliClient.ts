import fs from 'node:fs/promises'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export type PrivacyCliClientConfig = {
  baseUrl: string
  token: string
  fetchImpl?: typeof fetch
}

export class PrivacyCliError extends Error {
  readonly code: string
  readonly status?: number

  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'PrivacyCliError'
    this.code = code
    this.status = status
  }
}

export async function assertProtectedFilePermissions(filePath: string): Promise<void> {
  if (process.platform === 'win32') return
  const stat = await fs.stat(filePath)
  if ((stat.mode & 0o077) !== 0) {
    throw new PrivacyCliError(
      'validation_failed',
      `Protected file "${filePath}" must not be readable by group or others (run chmod 600).`,
    )
  }
}

export function assertStaffSessionToken(token: string): void {
  const trimmed = token.trim()
  if (!trimmed) {
    throw new PrivacyCliError('unauthorized', 'A staff session token is required (--token-file or OM_STAFF_TOKEN).', 401)
  }
  if (/^omk_/i.test(trimmed)) {
    throw new PrivacyCliError('forbidden', 'API keys are rejected by the staff privacy CLI; use a staff session credential.', 403)
  }
  const parts = trimmed.split('.')
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
      if (payload.type === 'customer' || payload.aud === 'customer' || payload.aud === 'portal') {
        throw new PrivacyCliError('forbidden', 'Portal customer credentials are rejected by the staff privacy CLI.', 403)
      }
    } catch (error) {
      if (error instanceof PrivacyCliError) throw error
    }
  }
}

export async function readConfidentialInput(inputPath: string | undefined): Promise<Record<string, unknown>> {
  if (!inputPath) {
    throw new PrivacyCliError('validation_failed', 'Missing required --input <file|-> option.')
  }
  let raw: string
  if (inputPath === '-') {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    raw = Buffer.concat(chunks).toString('utf8')
  } else {
    await assertProtectedFilePermissions(inputPath)
    raw = await fs.readFile(inputPath, 'utf8')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new PrivacyCliError('validation_failed', 'Input must be valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PrivacyCliError('validation_failed', 'Input JSON must be an object.')
  }
  const obj = parsed as Record<string, unknown>
  if ('actorId' in obj || 'actorUserId' in obj || 'recordedByUserId' in obj) {
    throw new PrivacyCliError('validation_failed', 'Caller-supplied actor IDs are rejected; actor is derived from staff credentials.')
  }
  return obj
}

export async function callPrivacyApi<T = Record<string, unknown>>(
  config: PrivacyCliClientConfig,
  input: {
    method: 'GET' | 'POST' | 'PUT'
    path: string
    body?: Record<string, unknown>
    expectedUpdatedAt?: string
    idempotencyKey?: string
  },
): Promise<{ status: number; data: T }> {
  assertStaffSessionToken(config.token)
  const fetchFn = config.fetchImpl ?? fetch
  const base = config.baseUrl.replace(/\/+$/, '')
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.token.trim()}`,
    Accept: 'application/json',
    'x-om-privacy-source': 'cli',
  }
  if (input.body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  if (input.expectedUpdatedAt) {
    headers[OPTIMISTIC_LOCK_HEADER_NAME] = input.expectedUpdatedAt
  }
  if (input.idempotencyKey) {
    headers['Idempotency-Key'] = input.idempotencyKey
  }

  const response = await fetchFn(`${base}${input.path}`, {
    method: input.method,
    headers,
    ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
  })
  const text = await response.text()
  let parsed: Record<string, unknown> = {}
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      parsed = { error: text }
    }
  }
  if (!response.ok) {
    const code = typeof parsed.code === 'string' ? parsed.code : `http_${response.status}`
    const message = typeof parsed.error === 'string' ? parsed.error : `Request failed with HTTP ${response.status}`
    throw new PrivacyCliError(code, message, response.status)
  }
  return { status: response.status, data: parsed as T }
}
