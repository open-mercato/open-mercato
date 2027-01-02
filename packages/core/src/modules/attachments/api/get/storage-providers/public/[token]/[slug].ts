import path from 'node:path'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveStorageProvider } from '@open-mercato/shared/lib/storage/storage-host'
import {
  isPublicStorageKey,
  verifyStoragePublicToken,
} from '@open-mercato/shared/lib/storage/storage-service'
import {
  buildAttachmentContentDisposition,
  canRenderInlineAttachment,
  detectAttachmentMimeType,
} from '../../../../../lib/security'
import { refuseAttachmentStorageTarget } from '../../../../../lib/raw-object-http'
import {
  STORAGE_PROVIDERS_OPENAPI_TAG,
  createReservedPartitionDeniedResponse,
  isReservedStoragePath,
  mapStorageProviderHttpError,
} from '../../../../../lib/storage-provider-http'

export const metadata = {
  path: '/storage-providers/public/[token]/[slug]',
  GET: { requireAuth: false },
}

type RouteContext = { params?: Promise<{ token?: string; slug?: string }> | { token?: string; slug?: string } }

export async function GET(_req: Request, ctx: RouteContext) {
  const { t } = await resolveTranslations()
  const params = ctx.params instanceof Promise ? await ctx.params : ctx.params
  const token = params?.token?.trim() ?? ''
  const slug = params?.slug?.trim() ?? ''

  if (!token) {
    return NextResponse.json(
      { error: t('attachments.errors.fileNotAvailable', 'File not available'), code: 'STORAGE_FILE_MISSING' },
      { status: 404 },
    )
  }

  const verified = verifyStoragePublicToken(token, process.env)
  if (!verified.ok) {
    if (verified.reason === 'secret_missing') {
      return NextResponse.json(
        { error: t('attachments.storageProviders.errors.providerUnavailable', 'Public storage signing secret is not configured.'), code: 'STORAGE_PROVIDER_UNAVAILABLE' },
        { status: 503 },
      )
    }
    if (verified.reason === 'expired') {
      return NextResponse.json(
        { error: t('attachments.storageProviders.errors.publicLinkExpired', 'Public link has expired.'), code: 'STORAGE_LINK_EXPIRED' },
        { status: 410 },
      )
    }
    if (verified.reason === 'private_key') {
      return NextResponse.json(
        { error: t('attachments.storageProviders.errors.accessDenied', 'Access denied.'), code: 'STORAGE_ACCESS_DENIED' },
        { status: 403 },
      )
    }
    return NextResponse.json(
      { error: t('attachments.storageProviders.errors.accessDenied', 'Invalid public link token.'), code: 'STORAGE_ACCESS_DENIED' },
      { status: 403 },
    )
  }

  const { payload } = verified
  if (!isPublicStorageKey(payload.k)) {
    return NextResponse.json(
      { error: t('attachments.storageProviders.errors.accessDenied', 'Access denied.'), code: 'STORAGE_ACCESS_DENIED' },
      { status: 403 },
    )
  }
  if (isReservedStoragePath(payload.k)) {
    return createReservedPartitionDeniedResponse(t)
  }

  const scope = { tenantId: payload.t, organizationId: payload.o }
  const container = await createRequestContainer()
  const attachmentDenial = await refuseAttachmentStorageTarget({ container, scope }, { key: payload.k }, t)
  if (attachmentDenial) return attachmentDenial

  try {
    // Enforce provider edition gate, retired keys, and Marketplace credential enhancement
    const driver = await resolveStorageProvider(payload.p, {
      scope,
      env: process.env,
    })

    // Derive namespace segment from key for partition-aware drivers
    const segments = payload.k.split('/')
    const orgIdx = segments.indexOf(`org_${payload.o}`)
    const namespace = orgIdx >= 1 ? segments[orgIdx - 1] : 'public'

    const { buffer, contentType } = await driver.read(namespace, payload.k)
    const storedKeyFileName = path.posix.basename(payload.k)
    const fileName = payload.n || storedKeyFileName || slug
    const safeMimeType = detectAttachmentMimeType(buffer, storedKeyFileName, contentType ?? payload.c ?? null)
    const renderInline = canRenderInlineAttachment(safeMimeType)
    const disposition: 'inline' | 'attachment' = renderInline ? 'inline' : 'attachment'
    const responseContentType = renderInline ? safeMimeType : 'application/octet-stream'
    const remainingSeconds =
      typeof payload.exp === 'number'
        ? Math.max(0, Math.min(86400, payload.exp - Math.floor(Date.now() / 1000)))
        : null
    const cacheControl =
      remainingSeconds !== null
        ? remainingSeconds > 0
          ? `public, max-age=${remainingSeconds}`
          : 'no-store'
        : 'public, max-age=31536000, immutable'

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Type': responseContentType,
        'Content-Length': String(buffer.length),
        'Content-Disposition': buildAttachmentContentDisposition(fileName, disposition),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': cacheControl,
      },
    })
  } catch (error) {
    return mapStorageProviderHttpError(error, t, { provider: payload.p, operation: 'public-read' })
  }
}

export default GET

export const openApi: OpenApiRouteDoc = {
  tag: STORAGE_PROVIDERS_OPENAPI_TAG,
  summary: 'Serve verified public storage object',
  methods: {
    GET: {
      summary: 'Serve a public storage object via verified HMAC capability token',
      description: 'Unauthenticated read endpoint restricted strictly to objects uploaded with visibility=public and signed with HMAC-SHA256.',
      responses: [{ status: 200, description: 'Public object bytes', schema: z.any() }],
      errors: [
        { status: 403, description: 'Invalid token, private object key or attachment object', schema: z.object({ error: z.string(), code: z.string() }) },
        { status: 404, description: 'Object missing', schema: z.object({ error: z.string(), code: z.string() }) },
        { status: 410, description: 'Public link expired', schema: z.object({ error: z.string(), code: z.string() }) },
        { status: 503, description: 'Provider unavailable, Enterprise disabled, or attachment ownership could not be verified', schema: z.object({ error: z.string(), code: z.string() }) },
      ],
    },
  },
}
