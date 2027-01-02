import { NextResponse } from "next/server";
import { z } from "zod";
import { createRequestContainer } from "@open-mercato/shared/lib/di/container";
import { resolveTranslations } from "@open-mercato/shared/lib/i18n/server";
import { resolveDateLocaleSettingsForScope } from "@open-mercato/shared/lib/date-locale/registry";
import { isCrudHttpError, notFound } from "@open-mercato/shared/lib/crud/errors";
import type { OpenApiRouteDoc } from "@open-mercato/shared/lib/openapi";
import type { EntityManager } from "@mikro-orm/postgresql";
import { findOneWithDecryption, findWithDecryption } from "@open-mercato/shared/lib/encryption/find";
import { authTokenLookupFilter, hashAuthToken } from "../../../../../auth/lib/tokenHash";
import {
  SalesQuote,
  SalesQuoteLine,
  SalesQuoteAdjustment,
} from "../../../../data/entities";
import { canonicalizeUnitCode } from "@open-mercato/shared/lib/units/unitCodes";
import { getAuthFromRequest } from "@open-mercato/shared/lib/auth/server";
import { isForeignTenantActor } from "../../../../lib/publicQuoteTenantScope";
import { createLogger } from '@open-mercato/shared/lib/logger'
import { createRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { systemAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { E } from '#generated/entities.ids.generated'
import { loadQuoteRecurrenceSnapshot, toRecurrenceResponse } from "../../../../lib/recurrenceStore";
import { localToday, SALES_RECURRENCE_FREQUENCIES } from "../../../../lib/recurrence";
import { hasRecurringQuoteStarted } from "../../../../lib/recurringOrderGuard";

const logger = createLogger('sales')

const paramsSchema = z.object({
  token: z.string().uuid(),
});

export const metadata = {
  GET: { requireAuth: false },
};

export async function GET(req: Request, ctx: { params: { token: string } }) {
  try {
    const { token } = paramsSchema.parse(ctx.params ?? {});
    const container = await createRequestContainer();
    const em = container.resolve("em") as EntityManager;
    const primaryHash = hashAuthToken(token);
    const tokenFilter = authTokenLookupFilter(token);
    const quote = await findOneWithDecryption(em, SalesQuote, {
      acceptanceToken: tokenFilter,
      deletedAt: null,
    });
    const { translate } = await resolveTranslations();
    if (!quote) {
      throw notFound(translate("sales.quotes.public.notFound", "Quote not found."));
    }

    const auth = await getAuthFromRequest(req);
    if (isForeignTenantActor(auth, quote.tenantId)) {
      throw notFound(translate("sales.quotes.public.notFound", "Quote not found."));
    }
    const recordAccess = createRecordReadGuard(container, systemAccessSubject(quote.tenantId, "public-quote-token"));
    if (!(await recordAccess.canRead(E.sales.sales_quote, quote.id))) {
      throw notFound(translate("sales.quotes.public.notFound", "Quote not found."));
    }
    if (
      typeof quote.acceptanceToken === "string" &&
      quote.acceptanceToken !== primaryHash &&
      typeof em.nativeUpdate === "function"
    ) {
      await em.nativeUpdate(
        SalesQuote,
        { id: quote.id, acceptanceToken: quote.acceptanceToken },
        { acceptanceToken: primaryHash },
      );
      quote.acceptanceToken = primaryHash;
    }

    const now = new Date();
    const isExpired =
      !!quote.validUntil && quote.validUntil.getTime() < now.getTime();

    const [lines, adjustments, recurrenceSnapshot] = await Promise.all([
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
      loadQuoteRecurrenceSnapshot(em, quote),
    ]);

    // The page has no tenant context of its own (no org slug, no session), so it receives the zone
    // and formatting locale the quote email used, and both name the same validity day.
    const displaySettings = await resolveDateLocaleSettingsForScope(container, { tenantId: quote.tenantId });
    const quoteRecord = await recordAccess.projectRecord(E.sales.sales_quote, {
      quoteNumber: quote.quoteNumber,
      currencyCode: quote.currencyCode,
      validFrom: quote.validFrom?.toISOString() ?? null,
      validUntil: quote.validUntil?.toISOString() ?? null,
      status: quote.status ?? null,
      updatedAt: quote.updatedAt instanceof Date
        ? quote.updatedAt.toISOString()
        : typeof quote.updatedAt === "string"
          ? quote.updatedAt
          : null,
      subtotalNetAmount: quote.subtotalNetAmount,
      subtotalGrossAmount: quote.subtotalGrossAmount,
      discountTotalAmount: quote.discountTotalAmount,
      taxTotalAmount: quote.taxTotalAmount,
      grandTotalNetAmount: quote.grandTotalNetAmount,
      grandTotalGrossAmount: quote.grandTotalGrossAmount,
    });
    const recurrence = toRecurrenceResponse(recurrenceSnapshot);
    return NextResponse.json({
      quote: quoteRecord,
      recurrence: recurrence
        ? {
            frequency: recurrence.frequency,
            startsOn: recurrence.startsOn,
            periodCount: recurrence.periodCount,
            endsOn: recurrence.endsOn,
          }
        : null,
      lines: lines.map((line) => ({
        lineNumber: line.lineNumber ?? null,
        kind: line.kind,
        name: line.name ?? null,
        description: line.description ?? null,
        quantity: line.quantity,
        quantityUnit: canonicalizeUnitCode(line.quantityUnit) ?? null,
        normalizedQuantity: line.normalizedQuantity ?? line.quantity,
        normalizedUnit:
          canonicalizeUnitCode(line.normalizedUnit ?? line.quantityUnit) ??
          null,
        uomSnapshot: line.uomSnapshot
          ? {
              baseUnitCode: line.uomSnapshot.baseUnitCode ?? null,
              enteredUnitCode: line.uomSnapshot.enteredUnitCode ?? null,
            }
          : null,
        currencyCode: line.currencyCode,
        unitPriceNet: line.unitPriceNet,
        unitPriceGross: line.unitPriceGross,
        discountAmount: line.discountAmount,
        discountPercent: line.discountPercent,
        taxRate: line.taxRate,
        taxAmount: line.taxAmount,
        totalNetAmount: line.totalNetAmount,
        totalGrossAmount: line.totalGrossAmount,
        unitPriceReference: (() => {
          if (!line.uomSnapshot) return null;
          const ref = line.uomSnapshot.unitPriceReference;
          if (!ref) return null;
          return {
            enabled: ref.enabled ?? null,
            referenceUnitCode: ref.referenceUnitCode ?? null,
            baseQuantity: ref.baseQuantity ?? null,
            grossPerReference: ref.grossPerReference ?? null,
            netPerReference: ref.netPerReference ?? null,
          };
        })(),
      })),
      adjustments: adjustments.map((adj) => ({
        scope: adj.scope,
        kind: adj.kind,
        label: adj.label ?? adj.code ?? null,
        rate: adj.rate,
        amountNet: adj.amountNet,
        amountGross: adj.amountGross,
        currencyCode: adj.currencyCode ?? null,
        position: adj.position ?? null,
        quoteLineId: adj.quoteLine?.id ?? null,
      })),
      isExpired,
      display: { timeZone: displaySettings.timeZone, locale: displaySettings.locale },
      isRecurrenceStarted: hasRecurringQuoteStarted(recurrence, localToday(now)),
    });
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status });
    }
    const { translate } = await resolveTranslations();
    logger.error('sales.quotes.public failed', { err });
    return NextResponse.json(
      {
        error: translate("sales.quotes.public.failed", "Failed to load quote."),
      },
      { status: 400 },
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
    updatedAt: z.string().nullable().optional(),
    subtotalNetAmount: z.string(),
    subtotalGrossAmount: z.string(),
    discountTotalAmount: z.string(),
    taxTotalAmount: z.string(),
    grandTotalNetAmount: z.string(),
    grandTotalGrossAmount: z.string(),
  }),
  recurrence: z
    .object({
      frequency: z.enum(SALES_RECURRENCE_FREQUENCIES),
      startsOn: z.string(),
      periodCount: z.number().int().nullable(),
      endsOn: z.string().nullable(),
    })
    .nullable(),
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
  display: z
    .object({
      timeZone: z.string().nullable().describe("The tenant display time zone (IANA), or null for the viewer's own zone."),
      locale: z.string().nullable().describe("The tenant formatting locale, or null for the page language."),
    })
    .optional(),
  isRecurrenceStarted: z.boolean().optional(),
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
