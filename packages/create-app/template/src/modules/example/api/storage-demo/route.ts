import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { normalizeIsoToken } from '@open-mercato/shared/lib/crud/optimistic-lock'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_CONFLICT_ERROR,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { getStorageProviderCatalogAsync } from '@open-mercato/shared/lib/storage/storage-host'
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  isPublicStorageKey,
  type StorageProviderCatalogEntry,
  type StorageProviderService,
  type ScopedStorageClient,
  type StorageScope,
} from '@open-mercato/shared/lib/storage/storage-service'
import { exampleErrorSchema, exampleTag } from '../openapi'

/**
 * Reference example showing how a custom module calls platform storage providers
 * from server-side code via the DI-registered `storageProviderService`.
 *
 * Notice that this route has ZERO imports from `@open-mercato/core/modules/attachments`
 * or any cloud storage SDK — it depends only on `@open-mercato/shared/lib/storage/*`.
 * A route that takes object keys from its caller asks the optional
 * `attachmentRawObjectGuard` service which of them belong to attachments, and leaves
 * those to the attachment routes.
 */
export const EXAMPLE_STORAGE_NAMESPACE = 'example-demo' as const
const MAX_DEMO_CONTENT_BYTES = 65_536
const PROVIDER_KEY_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,127}$/
const SAFE_TEXT_EXTENSIONS: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
}

const logger = createLogger('example').child({ component: 'storage-demo-route' })

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['example.backend'],
  },
  POST: {
    requireAuth: true,
    requireFeatures: ['example.backend', 'example.todos.manage'],
  },
  DELETE: {
    requireAuth: true,
    requireFeatures: ['example.backend', 'example.todos.manage'],
  },
}

const providerKeySchema = z.string().trim().regex(PROVIDER_KEY_PATTERN)

const storeActionSchema = z.object({
  action: z.literal('store').optional().default('store'),
  providerKey: providerKeySchema.optional(),
  fileName: z.string().trim().min(1).max(120),
  content: z.string().max(MAX_DEMO_CONTENT_BYTES),
  visibility: z.enum(['private', 'public']).optional().default('private'),
})

const probeActionSchema = z.object({
  action: z.literal('probe'),
  providerKey: providerKeySchema.optional(),
})

const publicUrlActionSchema = z.object({
  action: z.literal('public-url'),
  providerKey: providerKeySchema.optional(),
  key: z.string().trim().min(1).max(1024),
  expiresInSeconds: z.number().int().min(60).max(86_400).optional(),
})

const postBodySchema = z.union([probeActionSchema, publicUrlActionSchema, storeActionSchema])

const deleteBodySchema = z.object({
  providerKey: providerKeySchema.optional(),
  key: z.string().trim().min(1).max(1024),
})

type TranslateFn = (key: string, fallback?: string) => string

type ResolvedDemoContext = {
  readonly auth: AuthContext
  readonly container: AppContainer
  readonly scope: StorageScope
  readonly isSuperAdmin: boolean
}

async function resolveDemoContext(
  request: Request,
  t: TranslateFn,
): Promise<{ ok: true; ctx: ResolvedDemoContext } | { ok: false; response: NextResponse }> {
  const auth = await getAuthFromRequest(request)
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
      request,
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
    return {
      ok: false,
      response: NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 }),
    }
  }

  if (!organizationId) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: t('example.storage.error.orgRequired', 'Select an organization before using storage providers.') },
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

function resolveDemoContentType(fileName: string): string | null {
  const lower = fileName.trim().toLowerCase()
  for (const [ext, contentType] of Object.entries(SAFE_TEXT_EXTENSIONS)) {
    if (lower.endsWith(ext) && lower.length > ext.length) {
      return contentType
    }
  }
  return null
}

function mapDemoStorageError(error: unknown, t: TranslateFn, operation: string): NextResponse {
  if (error instanceof CrudHttpError) return NextResponse.json(error.body, { status: error.status })
  if (isStorageDriverError(error)) {
    switch (error.code) {
      case 'object_not_found':
        return NextResponse.json(
          { error: t('example.storage.error.notFound', 'Storage object not found.'), code: error.code },
          { status: 404 },
        )
      case 'not_registered':
      case 'provider_disabled':
        return NextResponse.json(
          { error: t('example.storage.error.providerUnavailable', 'Selected storage provider is disabled or not registered.'), code: error.code },
          { status: 404 },
        )
      case 'edition_unavailable':
        return NextResponse.json(
          { error: t('example.storage.error.enterpriseRequired', 'Selected storage provider requires Enterprise modules (OM_ENABLE_ENTERPRISE_MODULES=true).'), code: error.code },
          { status: 503 },
        )
      case 'scope_violation':
      case 'permission_denied':
        return NextResponse.json(
          { error: t('example.storage.error.accessDenied', 'Access denied for the requested storage key.'), code: error.code },
          { status: 403 },
        )
      case 'path_traversal':
      case 'invalid_config':
        return NextResponse.json(
          { error: error.message || t('example.storage.error.invalidRequest', 'Invalid storage request.'), code: error.code },
          { status: 400 },
        )
      case 'object_already_exists':
        return NextResponse.json(
          { error: t('example.storage.error.alreadyExists', 'An object with this key already exists.'), code: error.code },
          { status: 409 },
        )
      case 'capability_unsupported':
        return NextResponse.json(
          { error: t('example.storage.error.capabilityUnsupported', 'The selected storage provider does not support this operation.'), code: error.code },
          { status: 501 },
        )
      case 'invalid_settings':
      case 'unsafe_endpoint':
      case 'custody_permissions_unsafe':
      case 'incompatible_driver':
        logger.error('Storage demo provider configuration error', { operation, errorCode: error.code })
        getTelemetryRuntime()?.reportError(error, { module: 'example', code: `storage_demo.${error.code}` })
        return NextResponse.json(
          { error: t('example.storage.error.providerUnavailable', 'Selected storage provider is not configured.'), code: error.code },
          { status: 503 },
        )
      default:
        break
    }
  }

  logger.error('Storage demo operation failed', { operation, err: error })
  getTelemetryRuntime()?.reportError(error, { module: 'example', code: `storage_demo.${operation}` })
  return NextResponse.json(
    { error: t('example.storage.error.operationFailed', 'Storage operation failed.') },
    { status: 500 },
  )
}

function resolveStorageService(
  container: AppContainer,
  t: TranslateFn,
): { ok: true; storage: StorageProviderService } | { ok: false; response: NextResponse } {
  const probe = container as { hasRegistration?: (name: string) => boolean }
  if (typeof probe.hasRegistration === 'function' && !probe.hasRegistration(STORAGE_PROVIDER_SERVICE_DI_KEY)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: t('example.storage.error.providerUnavailable', 'Storage provider service is not available in this deployment.') },
        { status: 503 },
      ),
    }
  }
  return {
    ok: true,
    storage: container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY),
  }
}

async function resolveClient(
  storage: StorageProviderService,
  providerKey: string | undefined,
  ctx: ResolvedDemoContext,
) {
  const options = {
    scope: ctx.scope,
    namespace: EXAMPLE_STORAGE_NAMESPACE,
    isSuperAdmin: ctx.isSuperAdmin,
  }
  return providerKey ? storage.forProvider(providerKey, options) : storage.forDefault(options)
}

function readExpectedVersionHeader(request: Request): string | null {
  const candidates = [
    request.headers.get(OPTIMISTIC_LOCK_HEADER_NAME),
    request.headers.get('x-expected-updated-at'),
    request.headers.get('if-unmodified-since'),
  ]
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim()
  }
  return null
}

function demoObjectPrefix(scope: StorageScope): string {
  return `${EXAMPLE_STORAGE_NAMESPACE}/org_${scope.organizationId}/tenant_${scope.tenantId}/`
}

type AttachmentObjectGuard = {
  findProtectedKeys(keys: readonly string[], scope: StorageScope): Promise<ReadonlySet<string>>
  isProtectedPrefix(prefix: string, scope: StorageScope): Promise<boolean>
}

function createAttachmentCheckError(error: unknown, t: TranslateFn): CrudHttpError {
  logger.error('Attachment ownership check failed', { err: error })
  getTelemetryRuntime()?.reportError(error, { module: 'example', code: 'storage_demo.attachment_check' })
  return new CrudHttpError(503, {
    error: t('example.storage.error.operationFailed', 'Storage operation failed.'),
    code: 'STORAGE_ATTACHMENT_CHECK_UNAVAILABLE',
  })
}

/** Which of the keys belong to attachments; none when the attachments module is not enabled. */
async function findAttachmentKeys(
  ctx: ResolvedDemoContext,
  keys: readonly string[],
  t: TranslateFn,
): Promise<ReadonlySet<string>> {
  try {
    const guard = tryResolve<AttachmentObjectGuard>(ctx.container, 'attachmentRawObjectGuard')
    return guard ? await guard.findProtectedKeys(keys, ctx.scope) : new Set<string>()
  } catch (error) {
    throw createAttachmentCheckError(error, t)
  }
}

function denyAccess(t: TranslateFn): CrudHttpError {
  return new CrudHttpError(403, {
    error: t('example.storage.error.accessDenied', 'Access denied for the requested storage key.'),
    code: 'STORAGE_ACCESS_DENIED',
  })
}

/** The demo works with its own files only, and never with one an attachment owns. */
async function assertDemoKey(ctx: ResolvedDemoContext, key: string, t: TranslateFn): Promise<void> {
  const ownPrefix = demoObjectPrefix(ctx.scope)
  if (!key.startsWith(ownPrefix) && !key.startsWith(`public/${ownPrefix}`)) throw denyAccess(t)
  // Drivers that separate partitions keep the object below its namespace.
  const storedKeys = [key, `${EXAMPLE_STORAGE_NAMESPACE}/${key}`]
  if ((await findAttachmentKeys(ctx, storedKeys, t)).size > 0) throw denyAccess(t)
}

async function assertDemoNamespace(ctx: ResolvedDemoContext, t: TranslateFn): Promise<void> {
  let isPartition = false
  try {
    const guard = tryResolve<AttachmentObjectGuard>(ctx.container, 'attachmentRawObjectGuard')
    isPartition = guard ? await guard.isProtectedPrefix(demoObjectPrefix(ctx.scope), ctx.scope) : false
  } catch (error) {
    throw createAttachmentCheckError(error, t)
  }
  if (isPartition) throw denyAccess(t)
}

function relativeKeyPrefix(key: string, scope: StorageScope): string | undefined {
  const marker = `/org_${scope.organizationId}/tenant_${scope.tenantId}/`
  const index = key.indexOf(marker)
  if (index < 0) return undefined
  const relative = key.slice(index + marker.length)
  return relative.length > 0 ? relative : undefined
}

async function checkDemoObjectVersion(
  request: Request,
  client: ScopedStorageClient,
  key: string,
  scope: StorageScope,
): Promise<NextResponse | null> {
  const expectedRaw = readExpectedVersionHeader(request)
  if (!expectedRaw || !client.capabilities.listObjects) return null
  const expectedIso = normalizeIsoToken(expectedRaw)
  if (!expectedIso) return null
  const listed = await client.listObjects({
    namespace: EXAMPLE_STORAGE_NAMESPACE,
    prefix: relativeKeyPrefix(key, scope),
    maxKeys: 1000,
  })
  const current = listed.files.find((file) => file.key === key)
  if (!current) return null
  const currentIso = normalizeIsoToken(
    current.lastModified instanceof Date ? current.lastModified.toISOString() : String(current.lastModified),
  )
  if (!currentIso || currentIso === expectedIso) return null
  return NextResponse.json(
    {
      error: OPTIMISTIC_LOCK_CONFLICT_ERROR,
      code: OPTIMISTIC_LOCK_CONFLICT_CODE,
      currentUpdatedAt: currentIso,
      expectedUpdatedAt: expectedIso,
    },
    { status: 409 },
  )
}

async function loadCatalog(storage: StorageProviderService): Promise<StorageProviderCatalogEntry[]> {
  const listed = storage.listProviders()
  if (listed.length > 0) return listed
  return getStorageProviderCatalogAsync(process.env)
}

export async function GET(request: Request) {
  const { t } = await resolveTranslations()
  const resolved = await resolveDemoContext(request, t)
  if (!resolved.ok) return resolved.response

  const url = new URL(request.url)
  const rawProvider = url.searchParams.get('provider')?.trim() || undefined
  if (rawProvider && !PROVIDER_KEY_PATTERN.test(rawProvider)) {
    return NextResponse.json(
      { error: t('example.storage.error.invalidProvider', 'Invalid storage provider key.') },
      { status: 400 },
    )
  }
  const previewKey = url.searchParams.get('key')?.trim() || undefined

  try {
    const storageResult = resolveStorageService(resolved.ctx.container, t)
    if (!storageResult.ok) return storageResult.response
    const { storage } = storageResult
    const defaultProviderKey = storage.getDefaultProviderKey()
    const selectedProviderKey = rawProvider ?? defaultProviderKey

    if (previewKey) await assertDemoKey(resolved.ctx, previewKey, t)
    else await assertDemoNamespace(resolved.ctx, t)

    if (previewKey) {
      const client = await resolveClient(storage, selectedProviderKey, resolved.ctx)
      const { buffer, contentType } = await client.getObject({
        namespace: EXAMPLE_STORAGE_NAMESPACE,
        key: previewKey,
      })
      const isPublic = isPublicStorageKey(previewKey)
      const publicUrl = isPublic ? client.getPublicUrl({ key: previewKey }).url : undefined
      return NextResponse.json({
        providerKey: client.providerKey,
        key: previewKey,
        size: buffer.length,
        contentType: contentType ?? 'text/plain; charset=utf-8',
        visibility: isPublic ? 'public' : 'private',
        content: buffer.toString('utf8'),
        ...(publicUrl ? { publicUrl } : {}),
      })
    }

    const providers = await loadCatalog(storage)
    let files: Array<{ key: string; size: number; lastModified: string }> = []
    let listWarning: string | null = null
    let capabilities = providers.find(
      (entry) => entry.driverKey === selectedProviderKey || entry.id === selectedProviderKey,
    )?.capabilities ?? null

    try {
      const client = await resolveClient(storage, selectedProviderKey, resolved.ctx)
      capabilities = client.capabilities
      const listed = await client.listObjects({
        namespace: EXAMPLE_STORAGE_NAMESPACE,
        maxKeys: 50,
      })
      const attachmentKeys = await findAttachmentKeys(resolved.ctx, listed.files.map((file) => file.key), t)
      files = listed.files.filter((file) => !attachmentKeys.has(file.key)).map((file) => ({
        key: file.key,
        size: file.size,
        lastModified: file.lastModified instanceof Date ? file.lastModified.toISOString() : String(file.lastModified),
      }))
    } catch (error) {
      if (isStorageDriverError(error)) {
        listWarning = error.code
      } else {
        throw error
      }
    }

    return NextResponse.json({
      namespace: EXAMPLE_STORAGE_NAMESPACE,
      defaultProviderKey,
      selectedProviderKey,
      capabilities,
      providers: providers.map((entry) => ({
        id: entry.id,
        driverKey: entry.driverKey,
        defaultLabel: entry.defaultLabel,
        labelKey: entry.labelKey,
        mode: entry.mode,
        edition: entry.edition,
        status: entry.status,
        capabilities: entry.capabilities,
      })),
      files,
      ...(listWarning ? { listWarning } : {}),
    })
  } catch (error) {
    return mapDemoStorageError(error, t, previewKey ? 'read' : 'list')
  }
}

export async function POST(request: Request) {
  const { t } = await resolveTranslations()
  const resolved = await resolveDemoContext(request, t)
  if (!resolved.ok) return resolved.response

  const rawBody = await readJsonSafe<unknown>(request, null)
  const parsed = postBodySchema.safeParse(rawBody)
  if (!parsed.success) {
    return NextResponse.json(
      { error: t('example.storage.error.invalidRequest', 'Invalid storage demo request payload.') },
      { status: 400 },
    )
  }

  try {
    const storageResult = resolveStorageService(resolved.ctx.container, t)
    if (!storageResult.ok) return storageResult.response
    const { storage } = storageResult

    if (parsed.data.action === 'probe') {
      const client = await resolveClient(storage, parsed.data.providerKey, resolved.ctx)
      const result = await client.probe(request.signal)
      return NextResponse.json(
        {
          providerKey: client.providerKey,
          ok: result.ok,
          ...(result.code ? { code: result.code } : {}),
          ...(result.detail ? { detail: result.detail } : {}),
        },
        { status: result.ok ? 200 : 503 },
      )
    }

    if (parsed.data.action === 'public-url') {
      await assertDemoKey(resolved.ctx, parsed.data.key, t)
      const client = await resolveClient(storage, parsed.data.providerKey, resolved.ctx)
      const result = client.getPublicUrl({
        key: parsed.data.key,
        expiresInSeconds: parsed.data.expiresInSeconds,
      })
      return NextResponse.json({
        url: result.url,
        mode: result.mode,
        ...(result.expiresAt ? { expiresAt: result.expiresAt.toISOString() } : {}),
      })
    }

    const contentType = resolveDemoContentType(parsed.data.fileName)
    if (!contentType) {
      return NextResponse.json(
        {
          error: t(
            'example.storage.error.unsupportedExtension',
            'Demo files must use a safe text extension (.txt, .md, .json, or .csv).',
          ),
        },
        { status: 400 },
      )
    }

    const buffer = Buffer.from(parsed.data.content, 'utf8')
    if (buffer.length === 0) {
      return NextResponse.json(
        { error: t('example.storage.error.emptyContent', 'File content cannot be empty.') },
        { status: 400 },
      )
    }
    if (buffer.length > MAX_DEMO_CONTENT_BYTES) {
      return NextResponse.json(
        { error: t('example.storage.error.contentTooLarge', 'Demo file content exceeds the 64 KiB limit.') },
        { status: 413 },
      )
    }

    await assertDemoNamespace(resolved.ctx, t)

    const client = await resolveClient(storage, parsed.data.providerKey, resolved.ctx)
    const item = await client.putObject({
      namespace: EXAMPLE_STORAGE_NAMESPACE,
      fileName: parsed.data.fileName,
      buffer,
      contentType,
      visibility: parsed.data.visibility,
    })

    return NextResponse.json({ item }, { status: 201 })
  } catch (error) {
    return mapDemoStorageError(error, t, parsed.data.action ?? 'store')
  }
}

export async function DELETE(request: Request) {
  const { t } = await resolveTranslations()
  const resolved = await resolveDemoContext(request, t)
  if (!resolved.ok) return resolved.response

  const rawBody = await readJsonSafe<unknown>(request, null)
  const parsed = deleteBodySchema.safeParse(rawBody)
  if (!parsed.success) {
    return NextResponse.json(
      { error: t('example.storage.error.invalidRequest', 'Invalid delete payload.') },
      { status: 400 },
    )
  }

  try {
    const storageResult = resolveStorageService(resolved.ctx.container, t)
    if (!storageResult.ok) return storageResult.response
    const { storage } = storageResult
    await assertDemoKey(resolved.ctx, parsed.data.key, t)
    const client = await resolveClient(storage, parsed.data.providerKey, resolved.ctx)
    const versionConflict = await checkDemoObjectVersion(request, client, parsed.data.key, resolved.ctx.scope)
    if (versionConflict) return versionConflict
    await client.deleteObject({
      namespace: EXAMPLE_STORAGE_NAMESPACE,
      key: parsed.data.key,
    })
    return NextResponse.json({ ok: true })
  } catch (error) {
    return mapDemoStorageError(error, t, 'delete')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: exampleTag,
  summary: 'Example storage provider usage via storageProviderService',
  methods: {
    GET: {
      summary: 'List registered providers and demo objects, or preview an object by key',
      tags: [exampleTag],
      responses: [
        {
          status: 200,
          description: 'Provider catalog + scoped object list, or text preview when key is passed.',
          schema: z.record(z.string(), z.unknown()),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameter', schema: exampleErrorSchema },
        { status: 401, description: 'Unauthorized', schema: exampleErrorSchema },
        { status: 403, description: 'Forbidden, or the object belongs to an attachment', schema: exampleErrorSchema },
        { status: 404, description: 'Object or provider not found', schema: exampleErrorSchema },
        { status: 503, description: 'Attachment ownership could not be verified', schema: exampleErrorSchema },
      ],
    },
    POST: {
      summary: 'Store a text object (private or public), mint a public URL, or probe a storage provider',
      tags: [exampleTag],
      requestBody: {
        contentType: 'application/json',
        schema: postBodySchema,
      },
      responses: [
        { status: 201, description: 'Object stored', schema: z.record(z.string(), z.unknown()) },
        { status: 200, description: 'Probe or public URL result', schema: z.record(z.string(), z.unknown()) },
      ],
      errors: [
        { status: 400, description: 'Validation error', schema: exampleErrorSchema },
        { status: 401, description: 'Unauthorized', schema: exampleErrorSchema },
        { status: 403, description: 'Forbidden, or the object belongs to an attachment', schema: exampleErrorSchema },
        { status: 413, description: 'Content exceeds demo limit', schema: exampleErrorSchema },
        { status: 503, description: 'Provider unavailable, Enterprise required, or attachment ownership could not be verified', schema: exampleErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete a scoped demo object via storageProviderService',
      tags: [exampleTag],
      requestBody: {
        contentType: 'application/json',
        schema: deleteBodySchema,
      },
      responses: [
        { status: 200, description: 'Object deleted', schema: z.object({ ok: z.literal(true) }) },
      ],
      errors: [
        { status: 400, description: 'Invalid delete payload', schema: exampleErrorSchema },
        { status: 401, description: 'Unauthorized', schema: exampleErrorSchema },
        { status: 403, description: 'Forbidden, or the object belongs to an attachment', schema: exampleErrorSchema },
        { status: 409, description: 'Object changed since the expected version', schema: exampleErrorSchema },
        { status: 503, description: 'Attachment ownership could not be verified', schema: exampleErrorSchema },
      ],
    },
  },
}
