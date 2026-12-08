import { NextResponse } from "next/server";
import { z } from "zod";
import { createRequestContainer } from "@open-mercato/shared/lib/di/container";
import { resolveTranslations } from "@open-mercato/shared/lib/i18n/server";
import { isCrudHttpError, notFound } from "@open-mercato/shared/lib/crud/errors";
import type { OpenApiRouteDoc } from "@open-mercato/shared/lib/openapi";
import type { EntityManager } from "@mikro-orm/postgresql";
import { findOneWithDecryption, findWithDecryption } from "@open-mercato/shared/lib/encryption/find";
import { hashAuthToken } from "../../../../../auth/lib/tokenHash";
import {
  SalesQuote,
  SalesQuoteLine,
  SalesQuoteAdjustment,
} from "../../../../data/entities";
import { Organization } from "@open-mercato/core/modules/directory/data/entities";
import { resolveDocumentLogoUrl } from "@open-mercato/core/modules/directory/lib/documentLogo";
import { serializePublicQuote } from "../../../../lib/publicQuoteSerializer";
import { loadPublicViewTracking } from "../../../../lib/quoteViewTracking";
import { quoteViewCrudErrorJson, quoteViewEncryptionUnavailableResponse, quoteViewRouteAuth, type QuoteViewRouteContext } from "../../../../lib/quoteViewRoutes";
import { isForeignTenantActor } from "../../../../lib/publicQuoteTenantScope";
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sales')

const paramsSchema = z.object({
  token: z.string().uuid(),
});

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export const metadata = {
  GET: { requireAuth: false },
};

export async function GET(req: Request, ctx: QuoteViewRouteContext & { params: { token: string } }) {
  try {
    const { token } = paramsSchema.parse(ctx.params ?? {});
    const container = await createRequestContainer();
    const em = container.resolve("em") as EntityManager;
    const hashedToken = hashAuthToken(token);
    const quote = await findOneWithDecryption(em, SalesQuote, {
      acceptanceToken: hashedToken,
      deletedAt: null,
    });
    const { translate } = await resolveTranslations();
    if (!quote) {
      throw notFound(translate("sales.quotes.public.notFound", "Quote not found."));
    }

    const auth = quoteViewRouteAuth(ctx);
    if (isForeignTenantActor(auth, quote.tenantId)) {
      throw notFound(translate("sales.quotes.public.notFound", "Quote not found."));
    }

    const [lines, adjustments, organization] = await Promise.all([
      findWithDecryption(
        em,
        SalesQuoteLine,
        { quote: quote.id, organizationId: quote.organizationId, tenantId: quote.tenantId, deletedAt: null },
        { orderBy: { lineNumber: "asc" } },
      ),
      findWithDecryption(
        em,
        SalesQuoteAdjustment,
        { quote: quote.id, organizationId: quote.organizationId, tenantId: quote.tenantId },
        { orderBy: { position: "asc" } },
      ),
      findOneWithDecryption(
        em,
        Organization,
        { id: quote.organizationId, tenant: quote.tenantId, deletedAt: null },
        {},
        { tenantId: quote.tenantId, organizationId: quote.organizationId },
      ),
    ]);

    const sellerName = organization?.name?.trim() ?? "";
    const [loadedViewTracking, logoUrl] = await Promise.all([
      loadPublicViewTracking({
        em,
        request: req,
        auth,
        quote: { id: quote.id, tenantId: quote.tenantId, organizationId: quote.organizationId },
        controllerName: sellerName,
        container,
      }),
      organization
        ? resolveDocumentLogoUrl(em, quote.organizationId, { tenantId: quote.tenantId, organization })
        : Promise.resolve(null),
    ]);
    const viewTracking = sellerName ? loadedViewTracking : { ...loadedViewTracking, mode: "off" as const };

    return NextResponse.json(
      {
        ...serializePublicQuote({ quote, lines, adjustments }),
        viewTracking,
        seller: {
          name: sellerName,
          logoUrl,
          logoPreserveAspectRatio: organization?.logoPreserveAspectRatio ?? false,
        },
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    const { translate } = await resolveTranslations();
    const unavailable = quoteViewEncryptionUnavailableResponse(err, translate, "sales.quotes_public_encryption_unavailable");
    if (unavailable) return unavailable;
    if (isCrudHttpError(err)) return quoteViewCrudErrorJson(err, translate);
    logger.error('sales.quotes.public failed', { err });
    return NextResponse.json(
      {
        error: translate("sales.quotes.public.failed", "Failed to load quote."),
      },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }
}

const publicQuoteResponseSchema = z.object({
  quote: z.object({
    quoteNumber: z.string(),
    currencyCode: z.string(),
    validFrom: z.string().nullable(),
    validUntil: z.string().nullable(),
    status: z.string().nullable(),
    subtotalNetAmount: z.string(),
    subtotalGrossAmount: z.string(),
    discountTotalAmount: z.string(),
    taxTotalAmount: z.string(),
    grandTotalNetAmount: z.string(),
    grandTotalGrossAmount: z.string(),
  }),
  lines: z.array(
    z.object({
      lineNumber: z.number().nullable(),
      kind: z.string(),
      name: z.string().nullable(),
      description: z.string().nullable(),
      quantity: z.string(),
      quantityUnit: z.string().nullable(),
      normalizedQuantity: z.string(),
      normalizedUnit: z.string().nullable(),
      uomSnapshot: z
        .object({
          baseUnitCode: z.string().nullable(),
          enteredUnitCode: z.string().nullable(),
        })
        .nullable()
        .optional(),
      currencyCode: z.string(),
      unitPriceNet: z.string(),
      unitPriceGross: z.string(),
      discountAmount: z.string(),
      discountPercent: z.string(),
      taxRate: z.string(),
      taxAmount: z.string(),
      totalNetAmount: z.string(),
      totalGrossAmount: z.string(),
      unitPriceReference: z
        .object({
          enabled: z.boolean().nullable().optional(),
          referenceUnitCode: z.string().nullable().optional(),
          baseQuantity: z.string().nullable().optional(),
          grossPerReference: z.string().nullable().optional(),
          netPerReference: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    }),
  ),
  adjustments: z.array(
    z.object({
      scope: z.string().nullable(),
      kind: z.string().nullable(),
      label: z.string().nullable(),
      rate: z.string().nullable(),
      amountNet: z.string().nullable(),
      amountGross: z.string().nullable(),
      currencyCode: z.string().nullable(),
      position: z.number().nullable(),
      quoteLineId: z.string().uuid().nullable(),
    }),
  ),
  isExpired: z.boolean(),
  viewTracking: z.object({
    mode: z.enum(["off", "notice", "consent"]),
    controllerName: z.string(),
    privacyPolicyUrl: z.string().nullable(),
    retentionDays: z.number().int(),
    objected: z.boolean(),
  }),
  seller: z.object({
    name: z.string(),
    logoUrl: z.string().nullable(),
    logoPreserveAspectRatio: z.boolean(),
  }),
});

export const openApi: OpenApiRouteDoc = {
  tag: "Sales",
  summary: "View a quote (public)",
  pathParams: z.object({ token: z.string().uuid() }),
  methods: {
    GET: {
      summary: "Get quote details by acceptance token",
      responses: [
        {
          status: 200,
          description: "Quote details",
          schema: publicQuoteResponseSchema,
        },
        {
          status: 404,
          description: "Quote not found",
          schema: z.object({ error: z.string() }),
        },
      ],
    },
  },
};
