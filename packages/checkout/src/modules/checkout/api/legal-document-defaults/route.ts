import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTenantLegalDocumentDefaults } from '../../lib/optionalLegalServices'
import { handleCheckoutRouteError, requireAdminContext } from '../helpers'
import { checkoutTag } from '../openapi'

export const metadata = {
  path: '/checkout/legal-document-defaults',
  GET: {
    requireAuth: true,
    requireFeatures: ['checkout.create'],
  },
}

const DEFAULT_KINDS = ['terms', 'privacy'] as const
const MAX_KINDS = 10

function parseKindsParam(raw: string | null): string[] {
  if (!raw || !raw.trim()) return [...DEFAULT_KINDS]
  const unique = new Set<string>()
  for (const part of raw.split(',')) {
    const trimmed = part.trim().toLowerCase()
    if (trimmed && /^[a-z0-9_-]{1,64}$/.test(trimmed)) {
      unique.add(trimmed)
      if (unique.size >= MAX_KINDS) break
    }
  }
  return Array.from(unique)
}

export async function GET(req: Request) {
  try {
    const { auth, container } = await requireAdminContext(req)
    const url = new URL(req.url)
    const kinds = parseKindsParam(url.searchParams.get('kinds'))
    const locale = url.searchParams.get('locale')?.trim() || null

    const items = await resolveTenantLegalDocumentDefaults(container, {
      tenantId: auth.tenantId,
      kinds,
      locale,
    })

    return NextResponse.json({ items })
  } catch (error) {
    return handleCheckoutRouteError(error)
  }
}

const defaultItemSchema = z.object({
  id: z.string().uuid(),
  kind: z.string(),
  version: z.number().int(),
  title: z.string(),
  markdown: z.string(),
  locale: z.string(),
  contentHash: z.string().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Checkout legal document prefill defaults',
  methods: {
    GET: {
      summary: 'Fetch tenant published legal document defaults for new pay links/templates',
      description:
        'Resolves currently effective tenant-scoped published legal documents via soft-optional DI coupling with content. Returns an empty list when content is disabled or unpublished.',
      responses: [
        {
          status: 200,
          description: 'Published legal document defaults for the active tenant',
          schema: z.object({ items: z.array(defaultItemSchema) }),
        },
      ],
    },
  },
}

export default GET
