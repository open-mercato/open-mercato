import { randomUUID } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import {
  createApiKey,
  deleteApiKey,
  findApiKeyBySecret,
} from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readHybridMcpFile, writeHybridMcpFile } from './hybrid-mcp-file'
import { reportAiAssistantError } from './report-ai-assistant-error'
import { getUserRoleIds } from './user-role-ids'
import { DEFAULT_MCP_KEY_NAME, isRolelessMcpTransportKey } from './mcp-transport-key'

const logger = createLogger('ai_assistant')

export { DEFAULT_MCP_KEY_NAME } from './mcp-transport-key'
export const DEFAULT_MCP_KEY_OWNER_EMAIL = 'superadmin@acme.com'

export type EnsureMcpApiKeyOptions = {
  em: EntityManager
  filePath: string
  keyName?: string
  ownerEmail?: string
  rotate?: boolean
  rbac?: RbacService
}

export type EnsureMcpApiKeyResult = {
  status: 'valid' | 'created'
  keyId: string
  keyPrefix: string
}

async function readSecretFile(filePath: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  } catch {
    return null
  }
}

async function writeSecretFile(filePath: string, secret: string): Promise<void> {
  await fs.mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${randomUUID()}.tmp`
  // Owner-only 0600: both `app` and `mcp` run as matching UIDs (user: "0" in
  // shipped compose.fullapp*.yml; custom non-root deployments should run them
  // under matching UIDs). Only the `app` and `mcp` processes read this file.
  const handle = await fs.open(tmpPath, 'wx', 0o600)
  try {
    try {
      if (process.getuid) await handle.chmod(0o600)
      await handle.writeFile(`${secret}\n`, 'utf8')
    } finally {
      await handle.close()
    }
    await fs.rename(tmpPath, filePath)
  } finally {
    await fs.rm(tmpPath, { force: true })
  }
}

async function tightenSecretFilePermissions(filePath: string): Promise<void> {
  if (!process.getuid) return
  const entry = await fs.lstat(filePath)
  if (!entry.isFile()) {
    logger.warn('Refusing to chmod non-regular MCP API key path; continuing with valid key', {
      filePath,
    })
    return
  }
  const mode = entry.mode & 0o7777
  if (mode === 0o600 || mode === 0o400) return
  const handle = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await handle.stat()
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || !opened.isFile()) {
      logger.warn('Refusing to chmod replaced MCP API key path; continuing with valid key', {
        filePath,
      })
      return
    }
    await handle.chmod(0o600)
  } finally {
    await handle.close()
  }
}

/**
 * Ensure a valid MCP server API key exists and its plaintext secret is stored
 * in `filePath`. The DB only holds a bcrypt hash, so the secret file is the
 * idempotency anchor: when it still resolves to a live key of the expected
 * name, nothing changes. Otherwise stale keys with that name are soft-deleted
 * and a fresh key is created. The transport key carries no feature roles.
 * Only a verified session supplies access to business tools.
 */
export async function ensureMcpApiKey(options: EnsureMcpApiKeyOptions): Promise<EnsureMcpApiKeyResult> {
  const keyName = options.keyName?.trim() || DEFAULT_MCP_KEY_NAME
  const hybrid = parseBooleanWithDefault(process.env.OM_DEV_HYBRID_MCP, false)
  const existingSecret = await (hybrid ? readHybridMcpFile : readSecretFile)(options.filePath)

  const existingKey = existingSecret?.startsWith('omk_') && !options.rotate
    ? await findApiKeyBySecret(options.em, existingSecret)
    : null
  if (!hybrid && existingKey && isRolelessMcpTransportKey(existingKey, keyName)) {
    // Best-effort tighten existing writable secret files (e.g., upgraded from
    // legacy 0644 volumes) without rejecting a valid key on read-only or
    // other-owner mounts (EROFS/EPERM).
    try {
      await tightenSecretFilePermissions(options.filePath)
    } catch (error) {
      logger.warn(
        'Could not tighten existing MCP API key file permissions to 0600; continuing with valid key',
        {
          filePath: options.filePath,
          error: error instanceof Error ? error.message : String(error),
        },
      )
      reportAiAssistantError(error, 'ai_assistant.mcp_key_permissions_failed')
    }
    return { status: 'valid', keyId: existingKey.id, keyPrefix: existingKey.keyPrefix }
  }

  const isProduction = (process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production'
  const ownerEmail =
    options.ownerEmail?.trim() ||
    process.env.OM_INIT_SUPERADMIN_EMAIL?.trim() ||
    (!isProduction ? process.env.OM_INIT_DEV_FALLBACK_EMAIL?.trim() : undefined) ||
    DEFAULT_MCP_KEY_OWNER_EMAIL
  // User.email is encrypted at rest with an email_hash lookup column, and
  // findOneWithDecryption does not rewrite filters — a plaintext { email }
  // match would find nothing once encryption is on. Mirror the $or pattern
  // from AuthService.findUserByEmail so both modes resolve the owner.
  const owner = await findOneWithDecryption(
    options.em,
    User,
    {
      deletedAt: null,
      $or: [
        { email: ownerEmail },
        { emailHash: { $in: emailHashLookupValues(ownerEmail) } },
      ],
    },
    {},
    { tenantId: null, organizationId: null },
  )
  if (!owner) {
    throw new Error(
      `[internal] MCP API key owner not found: no active user with email "${ownerEmail}". ` +
        'Run "mercato init" first or pass --email pointing at an existing admin user.',
    )
  }

  if (!owner.tenantId || !owner.organizationId) throw new Error('[internal] MCP key owner must belong to a tenant and organization.')
  const roleIds = hybrid ? await getUserRoleIds(options.em, owner.id, owner.tenantId) : []
  if (hybrid && existingKey?.name === keyName
    && existingKey.createdBy === owner.id && existingKey.sessionUserId === owner.id
    && existingKey.tenantId === owner.tenantId
    && (existingKey.organizationId ?? null) === (owner.organizationId ?? null)
    && existingKey.rolesJson?.length === roleIds.length
    && existingKey.rolesJson.every((roleId) => roleIds.includes(roleId))) {
    return { status: 'valid', keyId: existingKey.id, keyPrefix: existingKey.keyPrefix }
  }

  // Scope the cleanup to the owner's tenant: keys with the same name in other
  // tenants belong to other stacks/tenants and must never be revoked here.
  const staleKeys = await options.em.find(ApiKey, {
    name: keyName,
    tenantId: owner.tenantId ?? null,
    deletedAt: null,
  })
  for (const staleKey of staleKeys) {
    await deleteApiKey(options.em, staleKey.id, { rbac: options.rbac })
  }

  const { record, secret } = await createApiKey(
    options.em,
    {
      name: keyName,
      description: 'MCP server key provisioned by mcp:ensure-api-key',
      tenantId: owner.tenantId ?? null,
      organizationId: owner.organizationId,
      sessionUserId: owner.id,
      roles: roleIds,
      createdBy: owner.id,
    },
    { rbac: options.rbac },
  )

  await (hybrid ? writeHybridMcpFile : writeSecretFile)(options.filePath, secret)

  return { status: 'created', keyId: record.id, keyPrefix: record.keyPrefix }
}
