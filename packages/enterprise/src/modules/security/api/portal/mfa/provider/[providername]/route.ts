import { NextResponse } from 'next/server'
import { z } from 'zod'
import { portalMfaConfirmRequestSchema, portalMfaSetupRequestSchema } from '../../../../../data/validators'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../../openapi'
import { securityApiError } from '../../../../i18n'
import { mapMfaError, readJsonRecord, readString } from '../../../../mfa/_shared'
import {
  enforcePortalReauth,
  listPortalActiveMethods,
  resolvePortalMfaCustomerContext,
  revokeOtherPortalSessions,
} from '../../_shared'

const paramsSchema = z.object({
  providername: z.string().min(1),
})

const setupResponseSchema = z.object({
  providerType: z.string(),
  setupId: z.string(),
  clientData: z.record(z.string(), z.unknown()),
})

const confirmResponseSchema = z.object({
  ok: z.literal(true),
  recoveryCodes: z.array(z.string()).optional(),
})

export const metadata = {
  POST: { requireAuth: false },
  PUT: { requireAuth: false },
}

type ProviderRouteContext = { params: Promise<{ providername: string }> }

export async function POST(req: Request, routeContext: ProviderRouteContext) {
  const context = await resolvePortalMfaCustomerContext(req, { mutation: true, requireManageFeature: true })
  if (context instanceof NextResponse) return context

  const params = await routeContext.params
  const providerType = readString(params.providername)
  if (!providerType) return securityApiError(400, 'Invalid provider type.')

  const parsed = portalMfaSetupRequestSchema.safeParse(await readJsonRecord(req))
  if (!parsed.success) return securityApiError(400, 'Invalid payload', { issues: parsed.error.issues })
  const { reauth, ...setupPayload } = parsed.data

  try {
    const reauthError = await enforcePortalReauth(context, reauth, req)
    if (reauthError) return reauthError

    const setup = await context.mfaService.setupMethod(context.principal, providerType, setupPayload, { request: req })
    return NextResponse.json({
      providerType,
      setupId: setup.setupId,
      clientData: setup.clientData,
    })
  } catch (error) {
    return await mapMfaError(error)
  }
}

export async function PUT(req: Request, routeContext: ProviderRouteContext) {
  const context = await resolvePortalMfaCustomerContext(req, { mutation: true, requireManageFeature: true })
  if (context instanceof NextResponse) return context

  const params = await routeContext.params
  const providerType = readString(params.providername)
  if (!providerType) return securityApiError(400, 'Invalid provider type.')

  const body = await readJsonRecord(req)
  const parsed = portalMfaConfirmRequestSchema.safeParse(body)
  if (!parsed.success) return securityApiError(400, 'setupId is required.')
  const payload = parsed.data.payload
    ?? Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'setupId'))

  try {
    const existingMethods = await listPortalActiveMethods(context)
    await context.mfaService.confirmMethod(
      context.principal,
      parsed.data.setupId,
      payload,
      providerType,
      { request: req },
    )
    if (existingMethods.length > 0) {
      return NextResponse.json({ ok: true })
    }

    const recoveryCodes = await context.mfaService.generateRecoveryCodes(context.principal)
    await revokeOtherPortalSessions(context, req)
    return NextResponse.json({ ok: true, recoveryCodes })
  } catch (error) {
    return await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA provider routes',
  methods: {
    POST: {
      summary: 'Begin portal MFA provider setup',
      description: 'Customer-authenticated. Requires portal.security.mfa.manage. When the customer user already has an active MFA method the body must carry `reauth` (`{ currentPassword }` or `{ methodType: "totp", payload: { code } }`).',
      pathParams: paramsSchema,
      requestBody: {
        contentType: 'application/json',
        schema: portalMfaSetupRequestSchema,
      },
      responses: [{ status: 200, description: 'Provider setup created', schema: setupResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid provider type or payload', schema: securityErrorSchema },
        { status: 401, description: 'Customer authentication required', schema: securityErrorSchema },
        { status: 403, description: 'Cross-site request, missing feature, or re-authentication required/failed', schema: securityErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable', schema: securityErrorSchema },
        { status: 409, description: 'Provider already configured', schema: securityErrorSchema },
        { status: 429, description: 'Too many requests or failed re-authentication attempts', schema: securityErrorSchema },
      ],
    },
    PUT: {
      summary: 'Confirm portal MFA provider setup',
      description: 'Customer-authenticated. Recovery codes are generated and returned only for the first active method; confirming the first method also revokes every other portal session of the customer user.',
      pathParams: paramsSchema,
      requestBody: {
        contentType: 'application/json',
        schema: portalMfaConfirmRequestSchema,
      },
      responses: [{ status: 200, description: 'Provider setup confirmed', schema: confirmResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid provider type or payload', schema: securityErrorSchema },
        { status: 401, description: 'Customer authentication required', schema: securityErrorSchema },
        { status: 403, description: 'Cross-site request or missing feature', schema: securityErrorSchema },
        { status: 404, description: 'Setup session not found or customer accounts module unavailable', schema: securityErrorSchema },
        { status: 429, description: 'Too many requests', schema: securityErrorSchema },
      ],
    },
  },
})
