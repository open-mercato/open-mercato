import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { SalesCalculationService } from '../services/salesCalculationService'

type CalculationOptions = Parameters<SalesCalculationService['calculateDocumentTotals']>[0]

export async function calculateDocumentTotalsInCurrency(
  service: SalesCalculationService,
  options: CalculationOptions,
) {
  const currencyCode = options.context.currencyCode.trim().toUpperCase()
  const assertCurrencies = async (codes: Array<string | null | undefined>) => {
    if (!codes.some((code) => code && code.trim().toUpperCase() !== currencyCode)) return
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: translate('sales.documents.currencyMismatch', 'Item and adjustment currencies must match the document currency. Enter a price in the document currency.'),
    })
  }
  await assertCurrencies([
    ...options.lines.map((line) => line.currencyCode),
    ...(options.adjustments ?? []).map((adjustment) => adjustment.currencyCode),
  ])
  const result = await service.calculateDocumentTotals(options)
  await assertCurrencies([
    result.currencyCode,
    ...result.lines.map((line) => line.line.currencyCode),
    ...(result.adjustments ?? []).map((adjustment) => adjustment.currencyCode),
  ])
  return result
}
