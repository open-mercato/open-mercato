import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { BrandingLogoAsset, BrandingProfile } from '../../../../data/entities'
import { logoRouteParamsSchema } from '../../../../data/validators'

const logger = createLogger('branding_profiles').child({ component: 'api:logo' })

export const metadata = {
  GET: { requireAuth: false },
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
} as const

function matchesIfNoneMatch(headerValue: string | null, expectedEtag: string): boolean {
  if (!headerValue) return false
  const trimmed = headerValue.trim()
  if (trimmed === '*') return true
  const candidates = trimmed.split(',').map((token) => token.trim())
  return candidates.some((candidate) => {
    const normalized = candidate.startsWith('W/') ? candidate.slice(2).trim() : candidate
    return normalized === expectedEtag
  })
}

export async function GET(
  req: Request,
  context?: {
    params?:
      | Promise<{ tenantId?: string; variant?: string }>
      | { tenantId?: string; variant?: string }
  },
) {
  const rawParams = context?.params ? await context.params : undefined
  const parsed = logoRouteParamsSchema.safeParse(rawParams ?? {})
  if (!parsed.success) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const { tenantId, variant } = parsed.data

  try {
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager

    const tenant = await findOneWithDecryption(
      em,
      Tenant,
      { id: tenantId, deletedAt: null, isActive: true },
      { fields: ['id'] },
      { tenantId },
    )
    if (!tenant) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
    }

    const profile = await findOneWithDecryption(
      em,
      BrandingProfile,
      { tenantId, deletedAt: null, isActive: true },
      { fields: ['id', 'logoLightAssetId', 'logoDarkAssetId'] },
      { tenantId },
    )
    if (!profile) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
    }

    const assetId = variant === 'light' ? profile.logoLightAssetId : profile.logoDarkAssetId
    if (!assetId) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
    }

    const asset = await findOneWithDecryption(
      em,
      BrandingLogoAsset,
      { id: assetId, tenantId },
      { fields: ['id', 'mimeType', 'contentBase64', 'sha256', 'byteSize'] },
      { tenantId },
    )
    if (!asset) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
    }

    const url = new URL(req.url)
    const versionParam = url.searchParams.get('v')
    const versionMatches =
      versionParam !== null
      && (versionParam === asset.sha256.slice(0, 16) || versionParam === asset.sha256)
    const cacheControl = versionMatches
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=300'
    const etag = `"${asset.sha256}"`

    const headers = new Headers({
      ...SECURITY_HEADERS,
      ETag: etag,
      'Cache-Control': cacheControl,
    })

    if (matchesIfNoneMatch(req.headers.get('if-none-match'), etag)) {
      return new NextResponse(null, { status: 304, headers })
    }

    const bytes = Buffer.from(asset.contentBase64, 'base64')
    headers.set('Content-Type', asset.mimeType)
    headers.set('Content-Length', String(bytes.byteLength))

    return new NextResponse(bytes, { status: 200, headers })
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, {
      module: 'branding_profiles',
      code: 'branding_profiles.api_logo_failed',
    })
    logger.error('Failed to serve tenant branding logo', { tenantId, variant, err })
    return NextResponse.json({ error: 'Failed to load logo' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Branding Profiles',
  summary: 'Public tenant branding logo asset',
  methods: {
    GET: {
      summary: 'Serve a tenant branding logo image (light or dark variant)',
      description: 'Public same-origin endpoint returning raster PNG, JPEG, or WebP bytes with sandbox headers, ETag support, and immutable caching when ?v matches the asset hash.',
      pathParams: logoRouteParamsSchema,
      query: z.object({
        v: z.string().optional(),
      }),
      responses: [
        { status: 200, description: 'Logo image bytes', mediaType: 'image/png' },
        { status: 304, description: 'Not Modified (ETag match)' },
      ],
      errors: [
        { status: 404, description: 'Tenant, profile, or logo variant not found', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
