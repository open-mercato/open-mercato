import { NextResponse } from 'next/server'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import type { StorageScope } from '@open-mercato/shared/lib/storage/storage-service'
import { AttachmentQuotaError } from './quota-service'
export {
  hasReservedStoragePartitionTarget,
  isReservedStoragePath,
  isReservedSystemPartitionCode,
} from './reserved-partitions'

export const STORAGE_PROVIDERS_OPENAPI_TAG = 'Storage Providers' as const

export function createReservedPartitionDeniedResponse(t: TranslateFn): NextResponse {
  return NextResponse.json(
    {
      error: t(
        'attachments.storageProviders.errors.reservedPartitionDenied',
        'Access denied: this storage partition is reserved for system use.',
      ),
      code: 'STORAGE_ACCESS_DENIED',
    },
    { status: 403 },
  )
}

const logger = createLogger('attachments').child({ component: 'storage-providers-api' })

type TranslateFn = (key: string, fallback?: string) => string

type RbacLike = {
  userHasAllFeatures(
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean>
}

export interface StorageProviderRequestContext {
  readonly auth: AuthContext
  readonly container: AppContainer
  readonly scope: StorageScope
  readonly isSuperAdmin: boolean
}

export async function resolveStorageProviderRequest(
  req: Request,
  t: TranslateFn,
): Promise<{ ok: true; ctx: StorageProviderRequestContext } | { ok: false; response: NextResponse }> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId) {
    return {
      ok: false,
      response: NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 }),
    }
  }
  const container = await createRequestContainer()
  let organizationId: string | null = null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: false,
    })
  } catch (error) {
    if (error instanceof CrudHttpError) {
      return {
        ok: false,
        response: NextResponse.json(
          typeof error.body === 'object' && error.body !== null
            ? error.body
            : { error: error.message || t('api.errors.forbidden', 'Forbidden') },
          { status: error.status },
        ),
      }
    }
    const status =
      error && typeof error === 'object' && 'status' in error && typeof (error as { status: unknown }).status === 'number'
        ? (error as { status: number }).status
        : 403
    return {
      ok: false,
      response: NextResponse.json(
        { error: t('api.errors.forbidden', 'Forbidden') },
        { status: status >= 400 && status < 500 ? status : 403 },
      ),
    }
  }
  if (!organizationId) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: t('attachments.storageProviders.errors.organizationScopeRequired', 'Organization scope is required.') },
        { status: 403 },
      ),
    }
  }
  return {
    ok: true,
    ctx: {
      auth,
      container,
      scope: { tenantId: auth.tenantId, organizationId },
      isSuperAdmin: auth.isSuperAdmin === true,
    },
  }
}

export async function canViewStorageProviderCatalog(
  container: AppContainer,
  auth: AuthContext,
  organizationId: string | null,
): Promise<boolean> {
  if (!auth) return false
  if (auth.isSuperAdmin === true) return true
  if (!auth.sub) return false
  try {
    const rbac = container.resolve<RbacLike>('rbacService')
    const rbacScope = { tenantId: auth.tenantId ?? null, organizationId }
    for (const feature of ['storage_providers.view', 'storage_providers.manage', 'attachments.manage']) {
      if (await rbac.userHasAllFeatures(auth.sub, [feature], rbacScope)) return true
    }
    return false
  } catch {
    return false
  }
}

const MISSING_OBJECT_CODES = new Set(['ENOENT', 'NoSuchKey', 'NotFound', 'BlobNotFound', 'object_not_found'])

export function isMissingStorageObjectError(error: unknown): boolean {
  if (isStorageDriverError(error) && error.code === 'object_not_found') return true
  if (!error || typeof error !== 'object') return false
  const rec = error as { code?: unknown; name?: unknown; Code?: unknown }
  return (
    (typeof rec.code === 'string' && MISSING_OBJECT_CODES.has(rec.code)) ||
    (typeof rec.name === 'string' && MISSING_OBJECT_CODES.has(rec.name)) ||
    (typeof rec.Code === 'string' && MISSING_OBJECT_CODES.has(rec.Code))
  )
}

export function mapStorageProviderHttpError(
  error: unknown,
  t: TranslateFn,
  context: { provider?: string; operation?: string } = {},
): NextResponse {
  if (isMissingStorageObjectError(error)) {
    return NextResponse.json(
      { error: t('attachments.errors.fileNotAvailable', 'File not available'), code: 'STORAGE_FILE_MISSING' },
      { status: 404 },
    )
  }

  if (error instanceof AttachmentQuotaError) {
    if (error.code === 'quota_exceeded') {
      return NextResponse.json(
        { error: t('attachments.errors.quotaExceeded', 'Attachment storage quota exceeded for this tenant.'), code: 'STORAGE_QUOTA_EXCEEDED' },
        { status: 413 },
      )
    }
    if (error.code === 'quota_target_exists') {
      return NextResponse.json(
        { error: t('attachments.storageProviders.errors.objectExists', 'Target storage object already exists.'), code: 'STORAGE_OBJECT_ALREADY_EXISTS' },
        { status: 409 },
      )
    }
    return NextResponse.json(
      { error: t('attachments.errors.quotaUnavailable', 'Storage quota accounting is unavailable.'), code: 'STORAGE_QUOTA_UNAVAILABLE' },
      { status: 500 },
    )
  }

  if (isStorageDriverError(error)) {
    switch (error.code) {
      case 'edition_unavailable':
        return NextResponse.json(
          {
            error: t('attachments.storageProviders.errors.enterpriseRequired', 'This storage provider requires Enterprise modules (OM_ENABLE_ENTERPRISE_MODULES=true).'),
            code: 'STORAGE_PROVIDER_UNAVAILABLE',
            reason: 'edition_unavailable',
          },
          { status: 503 },
        )
      case 'capability_unsupported':
        return NextResponse.json(
          {
            error: t('attachments.storageProviders.errors.capabilityUnsupported', 'This storage provider does not support the requested operation.'),
            code: 'STORAGE_CAPABILITY_UNSUPPORTED',
          },
          { status: 501 },
        )
      case 'not_registered':
      case 'provider_disabled':
        return NextResponse.json(
          {
            error: t('attachments.storageProviders.errors.providerNotFound', 'Storage provider is not registered or is disabled.'),
            code: 'STORAGE_PROVIDER_NOT_FOUND',
          },
          { status: 404 },
        )
      case 'scope_violation':
      case 'permission_denied':
        return NextResponse.json(
          {
            error: t('attachments.storageProviders.errors.accessDenied', 'Access denied for the requested storage key.'),
            code: 'STORAGE_ACCESS_DENIED',
          },
          { status: 403 },
        )
      case 'path_traversal':
      case 'invalid_config':
        return NextResponse.json(
          {
            error: error.message || t('attachments.storageProviders.errors.invalidRequest', 'Invalid storage request.'),
            code: 'STORAGE_INVALID_REQUEST',
          },
          { status: 400 },
        )
      case 'object_already_exists':
        return NextResponse.json(
          {
            error: t('attachments.storageProviders.errors.objectExists', 'Target storage object already exists.'),
            code: 'STORAGE_OBJECT_ALREADY_EXISTS',
          },
          { status: 409 },
        )
      case 'unsafe_endpoint':
      case 'custody_permissions_unsafe':
      case 'invalid_settings':
      case 'incompatible_driver':
        logger.error('Storage provider configuration error', {
          provider: context.provider,
          operation: context.operation,
          errorCode: error.code,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'attachments',
          code: `storage.${error.code}`,
        })
        return NextResponse.json(
          {
            error: t('attachments.storageProviders.errors.providerUnavailable', 'Storage provider configuration is unavailable.'),
            code: 'STORAGE_PROVIDER_UNAVAILABLE',
          },
          { status: 503 },
        )
      default:
        logger.error('Storage provider operation failed', {
          provider: context.provider,
          operation: context.operation,
          errorCode: error.code,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'attachments',
          code: `storage.${error.code}`,
        })
        return NextResponse.json(
          {
            error: t('attachments.storageProviders.errors.operationFailed', 'Storage operation failed.'),
            code: 'STORAGE_OPERATION_FAILED',
          },
          { status: 500 },
        )
    }
  }

  logger.error('Unexpected storage provider error', {
    provider: context.provider,
    operation: context.operation,
    err: error,
  })
  getTelemetryRuntime()?.reportError(error, {
    module: 'attachments',
    code: 'storage.unexpected_error',
  })
  return NextResponse.json(
    {
      error: t('attachments.storageProviders.errors.operationFailed', 'Storage operation failed.'),
      code: 'STORAGE_OPERATION_FAILED',
    },
    { status: 500 },
  )
}

export class StorageUploadBodyTooLargeError extends Error {
  constructor() {
    super('Upload exceeds the reserved byte limit.')
    this.name = 'StorageUploadBodyTooLargeError'
  }
}

export async function readBoundedStorageUploadBody(req: Request, maxBytes: number): Promise<Buffer> {
  if (!req.body) return Buffer.alloc(0)
  const reader = req.body.getReader()
  const chunks: Buffer[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel()
        throw new StorageUploadBodyTooLargeError()
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, totalBytes)
}
