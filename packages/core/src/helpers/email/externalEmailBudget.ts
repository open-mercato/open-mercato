export const EXTERNAL_EMAIL_BUDGET_SERVICE = 'externalEmailBudget'

export type ExternalEmailBudgetScope = {
  tenantId: string
  userId: string
}

export type ExternalEmailBudgetReserveOptions = {
  /** Number of outbound emails to charge against the hourly user and tenant windows. Defaults to 1. */
  windowCost?: number
}

export type ExternalEmailBudgetService = {
  reserve(
    scope: ExternalEmailBudgetScope,
    recipients: string | readonly string[],
    options?: ExternalEmailBudgetReserveOptions,
  ): Promise<Response | null>
}
