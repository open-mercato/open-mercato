import { readReportAmount } from './reportAmount'

export const ACCOUNT_BALANCE_FEATURE = 'ledger.reports.view'

export type AccountBalanceProblem =
  | 'reporting_not_activated'
  | 'report_hierarchy_invalid'
  | 'report_future_date_unsupported'
  | 'accounting_policy_unavailable'
  | 'account_not_found'
  | 'invalid_input'

export type AccountBalancePanelState =
  | { kind: 'hidden' }
  | { kind: 'organization_required' }
  | { kind: 'other_organization' }
  | { kind: 'loading' }
  | { kind: 'available'; balance: string; asOf: string; currencyId: string }
  | { kind: 'problem'; problem: AccountBalanceProblem; message: string | null }
  | { kind: 'forbidden' }
  | { kind: 'failed' }

const KNOWN_PROBLEMS: readonly AccountBalanceProblem[] = [
  'reporting_not_activated',
  'report_hierarchy_invalid',
  'report_future_date_unsupported',
  'accounting_policy_unavailable',
  'account_not_found',
  'invalid_input',
]

export function accountBalancePrecondition(input: {
  canViewReports: boolean
  selectedOrganizationId: string | null | undefined
  accountOrganizationId: string
}): AccountBalancePanelState | null {
  if (!input.canViewReports) return { kind: 'hidden' }
  if (input.selectedOrganizationId === undefined) return { kind: 'loading' }
  if (input.selectedOrganizationId === null) return { kind: 'organization_required' }
  if (input.selectedOrganizationId !== input.accountOrganizationId) return { kind: 'other_organization' }
  return null
}

function readString(body: Record<string, unknown> | null, key: string): string | null {
  const value = body?.[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function accountBalanceFromResponse(status: number, body: Record<string, unknown> | null): AccountBalancePanelState {
  if (status === 200) {
    const balance = readReportAmount(body?.balance)
    const asOf = readString(body, 'asOf')
    const currencyId = readString(body, 'currencyId')
    return balance && asOf && currencyId ? { kind: 'available', balance, asOf, currencyId } : { kind: 'failed' }
  }
  if (status === 403) return { kind: 'forbidden' }
  const error = readString(body, 'error')
  if (error === 'organization_required') return { kind: 'organization_required' }
  if (error && (KNOWN_PROBLEMS as readonly string[]).includes(error)) {
    return { kind: 'problem', problem: error as AccountBalanceProblem, message: readString(body, 'message') }
  }
  return { kind: 'failed' }
}

export function toIsoDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function maxBalanceDay(now: Date): Date {
  return fromIsoDay(now.toISOString().slice(0, 10)) as Date
}

export function fromIsoDay(day: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!match) return null
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
}
