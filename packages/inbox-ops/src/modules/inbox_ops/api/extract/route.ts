import { guardInboxMutation, limitInboxGeneration } from '../mutation'
import { getZodIssueTranslation } from '@open-mercato/shared/lib/i18n/translate'
import { resolveErrorTranslate } from '../../lib/errorTranslate'
import { dispatchExtraction } from '../../lib/extractionDispatch'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { InboxEmail } from '../../data/entities'
import { resolveRequestContext, handleRouteError } from '../routeHelpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.manage'] },
}

function validationMessage(i18nKey: string, i18nFallback: string) {
  return { message: i18nFallback, params: { i18nKey, i18nFallback } }
}

const extractRequestSchema = z.object({
  text: z.string()
    .refine((text) => text.length > 0, validationMessage('inbox_ops.errors.textRequired', 'Text is required'))
    .refine((text) => text.length <= 100_000, validationMessage('inbox_ops.errors.textTooLong', 'Text exceeds maximum length')),
  title: z.string().max(500).optional(),
  metadata: z.record(z.string().max(128), z.unknown()).refine((value) =>
    Object.keys(value).length <= 64 && JSON.stringify(value).length <= 16384
    && !Object.keys(value).some((key) => ['extractionOwner', 'extractionRetries', 'attachmentIngest',
      'submittedByUserId', 'source', '__proto__', 'prototype', 'constructor'].includes(key)),
    validationMessage('inbox_ops.errors.invalidMetadata', 'Metadata exceeds the allowed size or contains a reserved key'),
  ).optional(),
})

export async function POST(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)

    let body: unknown
    try {
      body = await req.json()
    } catch {
      const translate = await resolveErrorTranslate()
      return NextResponse.json({ error: translate('inbox_ops.errors.invalidJsonBody', 'Invalid JSON body') }, { status: 400 })
    }

    const parsed = extractRequestSchema.safeParse(body)
    if (!parsed.success) {
      const translate = await resolveErrorTranslate()
      const errors = parsed.error.issues.map((issue) => {
        const message = getZodIssueTranslation(issue)
        const detail = message ? translate(message.key, message.fallback) : translate('inbox_ops.errors.invalidInput', 'Invalid input')
        return issue.path.length ? `${issue.path.join('.')}: ${detail}` : detail
      }).join('; ')
      return NextResponse.json({ error: errors }, { status: 400 })
    }

    const { text, title, metadata: inputMetadata } = parsed.data

    const guard = await guardInboxMutation(req, ctx, 'inbox_email', null, 'create')
    if (!guard.ok) return guard.response
    const limited = await limitInboxGeneration(ctx)
    if (limited) return limited
    const maxTextSize = parseInt(process.env.INBOX_OPS_MAX_TEXT_SIZE || '204800', 10)
    const truncatedText = text.slice(0, maxTextSize)

    const submitterEmail = ctx.auth?.email || ctx.userId
    const email = ctx.em.create(InboxEmail, {
      forwardedByAddress: submitterEmail,
      forwardedByName: null,
      toAddress: 'text-extract',
      subject: title || 'Text extraction',
      cleanedText: truncatedText,
      rawText: truncatedText,
      receivedAt: new Date(),
      status: 'received' as const,
      isActive: true,
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      metadata: {
        ...inputMetadata,
        source: 'text_extract',
        submittedByUserId: ctx.userId,
      },
    })

    ctx.em.persist(email)
    await ctx.em.flush()

    await dispatchExtraction(email)

    await guard.runAfterSuccess(email.id)
    return NextResponse.json({ ok: true, emailId: email.id })
  } catch (err) {
    return handleRouteError(err, 'extract text')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Extract actions from raw text',
  methods: {
    POST: {
      summary: 'Submit raw text for LLM extraction',
      description: 'Creates an InboxEmail record from raw text and triggers the extraction pipeline. The extraction runs asynchronously.',
      responses: [
        { status: 200, description: 'Extraction queued successfully' },
        { status: 400, description: 'Invalid request body' },
        { status: 401, description: 'Unauthorized' },
      ],
    },
  },
}
