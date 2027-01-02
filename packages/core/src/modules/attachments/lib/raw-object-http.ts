import { NextResponse } from 'next/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { STORAGE_NAMESPACE_PATTERN, type StorageScope } from '@open-mercato/shared/lib/storage/storage-service'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveAttachmentRawObjectGuard, type AttachmentRawObjectGuard } from './raw-object-guard'
import type { StorageProviderRequestContext } from './storage-provider-http'

const logger = createLogger('attachments').child({ component: 'raw-object-http' })

const DEFAULT_STORAGE_PARTITION = 'storage'

type Translate = (key: string, fallback: string) => string
type RawObjectContext = Pick<StorageProviderRequestContext, 'container' | 'scope'>

export type StorageObjectTarget = { key: string; namespace?: string | null }

/**
 * Where a provider that separates partitions keeps the object: `<partition>/<key>`.
 * Mirrors the partition choice of `createScopedStorageClient`.
 */
export function resolvePartitionedStorageKey({ key, namespace }: StorageObjectTarget, scope: StorageScope): string {
  const segments = key.trim().replace(/\\/g, '/').split('/')
  const keyNamespace = segments[segments.indexOf(`org_${scope.organizationId}`) - 1] ?? ''
  const isNamespace = STORAGE_NAMESPACE_PATTERN.test(keyNamespace) && keyNamespace !== 'public'
  return `${namespace?.trim() || (isNamespace ? keyNamespace : DEFAULT_STORAGE_PARTITION)}/${key}`
}

function attachmentCheckUnavailableResponse(error: unknown, context: RawObjectContext, t: Translate): NextResponse {
  logger.error('Attachment ownership check of a storage object failed', { tenantId: context.scope.tenantId, err: error })
  reportTelemetryError(error, {
    module: 'attachments',
    code: 'attachments.raw_object_check_failed',
    attributes: { tenantId: context.scope.tenantId },
  })
  return NextResponse.json(
    {
      error: t(
        'attachments.storageProviders.errors.attachmentCheckUnavailable',
        'Could not verify whether this object belongs to an attachment. Try again shortly.',
      ),
      code: 'STORAGE_ATTACHMENT_CHECK_UNAVAILABLE',
    },
    { status: 503 },
  )
}

async function refuseWhenProtected(
  context: RawObjectContext,
  t: Translate,
  isProtected: (guard: AttachmentRawObjectGuard) => Promise<boolean>,
): Promise<NextResponse | null> {
  try {
    if (!await isProtected(resolveAttachmentRawObjectGuard(context.container))) return null
  } catch (error) {
    return attachmentCheckUnavailableResponse(error, context, t)
  }
  return NextResponse.json(
    {
      error: t(
        'attachments.storageProviders.errors.attachmentObjectDenied',
        'Access denied: this object belongs to an attachment. Use the attachments API instead.',
      ),
      code: 'STORAGE_ACCESS_DENIED',
    },
    { status: 403 },
  )
}

/** For routes bound to one bucket, where the key alone names the stored object. */
export function refuseAttachmentObject(context: RawObjectContext, key: string, t: Translate): Promise<NextResponse | null> {
  return refuseWhenProtected(context, t, (guard) => guard.isProtectedKey(key, context.scope))
}

/** For routes that reach any provider through `storageProviderService`. */
export function refuseAttachmentStorageTarget(
  context: RawObjectContext,
  target: StorageObjectTarget,
  t: Translate,
): Promise<NextResponse | null> {
  return refuseWhenProtected(context, t, async (guard) => {
    const storedKeys = [target.key, resolvePartitionedStorageKey(target, context.scope)]
    return (await guard.findProtectedKeys(storedKeys, context.scope)).size > 0
  })
}

export function refuseAttachmentPrefix(context: RawObjectContext, prefix: string, t: Translate): Promise<NextResponse | null> {
  return refuseWhenProtected(context, t, (guard) => guard.isProtectedPrefix(prefix, context.scope))
}

export async function omitAttachmentObjects<T extends { key: string }>(
  context: RawObjectContext,
  files: readonly T[],
  t: Translate,
): Promise<{ ok: true; files: T[] } | { ok: false; response: NextResponse }> {
  try {
    const guard = resolveAttachmentRawObjectGuard(context.container)
    const protectedKeys = await guard.findProtectedKeys(files.map((file) => file.key), context.scope)
    return { ok: true, files: files.filter((file) => !protectedKeys.has(file.key)) }
  } catch (error) {
    return { ok: false, response: attachmentCheckUnavailableResponse(error, context, t) }
  }
}
