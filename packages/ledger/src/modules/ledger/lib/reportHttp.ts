// HTTP helpers shared by the ledger report routes (account balance, trial
// balance). Error bodies carry the spec's machine code in `error` and a
// localized `message`; validation errors add translated `details`.

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export type Translate = Awaited<ReturnType<typeof resolveTranslations>>['translate']

export type ReportFailureSpec = { status: number; key: string; fallback: string }

export function reportErrorResponse(status: number, error: string, message: string, details?: unknown) {
  return NextResponse.json({ error, message, ...(details ? { details } : {}) }, { status })
}

export function reportFailureResponse(code: string, spec: ReportFailureSpec, translate: Translate) {
  return reportErrorResponse(spec.status, code, translate(spec.key, spec.fallback))
}

/**
 * Translates zod issues that opted in through `params.i18nKey` (see
 * packages/shared/AGENTS.md, "Zod .refine()/superRefine messages"); other
 * issues keep zod's own message.
 */
export function translateReportIssues(issues: z.core.$ZodIssue[], translate: Translate) {
  return issues.map((issue) => {
    const params = (issue as { params?: Record<string, unknown> }).params
    const key = typeof params?.i18nKey === 'string' ? params.i18nKey : null
    const fallback = typeof params?.i18nFallback === 'string' ? params.i18nFallback : issue.message
    return { path: issue.path, message: key ? translate(key, fallback) : issue.message }
  })
}

export function invalidReportInputResponse(issues: z.core.$ZodIssue[], translate: Translate) {
  return reportErrorResponse(
    400,
    'invalid_input',
    translate('ledger.reports.errors.invalidInput', 'The request parameters are not valid.'),
    translateReportIssues(issues, translate),
  )
}

const reportDecimalStringSchema = z
  .string()
  .regex(/^-?(0|[1-9]\d*)\.\d{4}$/)
  .describe('Exact base-currency decimal with exactly four fractional digits; never a JSON number')

export const reportMoneySchema = z.object({
  amount: reportDecimalStringSchema,
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
})

export const reportErrorBodySchema = z.object({
  error: z.string().describe('Machine-readable error code'),
  message: z.string().describe('Localized explanation'),
  details: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() })).optional(),
})

export const SHARED_REPORT_FAILURES = {
  reporting_not_activated: {
    status: 503,
    key: 'ledger.reports.errors.notActivated',
    fallback: 'Ledger reports are not enabled for this organization yet. They become available once account creation requires an Idempotency-Key.',
  },
  report_future_date_unsupported: {
    status: 422,
    key: 'ledger.reports.errors.futureDateUnsupported',
    fallback: 'Balances cannot be reported for a future date.',
  },
  accounting_policy_unavailable: {
    status: 422,
    key: 'ledger.reports.errors.accountingPolicyUnavailable',
    fallback: 'The balance cannot be reported: the organization needs exactly one base currency, and once it has postings, the same one its postings use.',
  },
  report_hierarchy_invalid: {
    status: 503,
    key: 'ledger.reports.errors.hierarchyInvalid',
    fallback: 'The balance is unavailable because the chart of accounts is inconsistent. Contact an accounting administrator.',
  },
} satisfies Record<string, ReportFailureSpec>
