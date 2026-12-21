export const EXTERNAL_EMAIL_BUDGET_SERVICE = 'externalEmailBudget'

export type ExternalEmailBudgetScope = {
  tenantId: string
  userId: string
}

export type ExternalEmailBudgetService = {
  reserve(scope: ExternalEmailBudgetScope, recipients: string | readonly string[]): Promise<Response | null>
}
