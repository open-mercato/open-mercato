import type { ManualJournalEntryRequest } from '../../data/validators'

export const MAX_SERVER_DECIMAL_PLACES = 4
export const DEFAULT_DECIMAL_PLACES = 2
const MAX_WHOLE_DIGITS = 15
export const DESCRIPTION_MAX_LENGTH = 1000
export const DOCUMENT_TYPE_MAX_LENGTH = 100
export const DOCUMENT_NUMBER_MAX_LENGTH = 200

export type JournalEntryFormLine = {
  key: string
  accountId: string | null
  debit: string
  credit: string
}

export type JournalEntryFormHeader = {
  operationDate: string
  documentDate: string
  documentType: string
  documentNumber: string
  description: string
}

export type JournalEntryFormState = {
  header: JournalEntryFormHeader
  lines: JournalEntryFormLine[]
}

export type AmountProblem = 'format' | 'precision' | 'tooLarge'

export type ParsedAmount = { ok: true; units: bigint } | { ok: false; problem: AmountProblem }

export type LineProblem = 'accountMissing' | 'amountMissing' | 'bothSides' | 'debitInvalid' | 'creditInvalid'

export type FormProblem =
  | 'operationDateMissing'
  | 'operationDateInvalid'
  | 'documentDateInvalid'
  | 'descriptionMissing'
  | 'descriptionTooLong'
  | 'documentTypeTooLong'
  | 'documentNumberTooLong'
  | 'tooFewLines'
  | 'linesInvalid'
  | 'notBalanced'

export type JournalEntryFormSummary = {
  decimalPlaces: number
  totalDebitUnits: bigint
  totalCreditUnits: bigint
  differenceUnits: bigint
  filledLineCount: number
  balanced: boolean
  lineProblems: Record<string, LineProblem[]>
  problems: FormProblem[]
  canPost: boolean
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export function isCalendarDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function clampDecimalPlaces(decimalPlaces: number | null | undefined): number {
  if (typeof decimalPlaces !== 'number' || !Number.isInteger(decimalPlaces) || decimalPlaces < 0) return DEFAULT_DECIMAL_PLACES
  return Math.min(decimalPlaces, MAX_SERVER_DECIMAL_PLACES)
}

export function parseFormAmount(raw: string, decimalPlaces: number = DEFAULT_DECIMAL_PLACES): ParsedAmount {
  const places = clampDecimalPlaces(decimalPlaces)
  const compact = raw.replace(/[\s  ]/g, '')
  if (compact === '') return { ok: true, units: 0n }
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(compact)
  if (!match) return { ok: false, problem: 'format' }
  const [, whole, fraction = ''] = match
  if (fraction.length > places) return { ok: false, problem: 'precision' }
  if (whole.replace(/^0+(?=\d)/, '').length > MAX_WHOLE_DIGITS) return { ok: false, problem: 'tooLarge' }
  const scale = 10n ** BigInt(places)
  return { ok: true, units: BigInt(whole) * scale + BigInt(fraction.padEnd(places, '0') || '0') }
}

export function unitsToDecimalString(units: bigint, decimalPlaces: number = DEFAULT_DECIMAL_PLACES): string {
  const places = clampDecimalPlaces(decimalPlaces)
  const negative = units < 0n
  const absolute = negative ? -units : units
  if (places === 0) return `${negative ? '-' : ''}${absolute}`
  const scale = 10n ** BigInt(places)
  const fraction = (absolute % scale).toString().padStart(places, '0')
  return `${negative ? '-' : ''}${absolute / scale}.${fraction}`
}

export function isBlankLine(line: JournalEntryFormLine): boolean {
  return !line.accountId && line.debit.trim() === '' && line.credit.trim() === ''
}

let lineCounter = 0

export function createEmptyLine(key?: string): JournalEntryFormLine {
  lineCounter += 1
  return { key: key ?? `line-${lineCounter}`, accountId: null, debit: '', credit: '' }
}

export function createInitialFormState(operationDate: string): JournalEntryFormState {
  return {
    header: { operationDate, documentDate: '', documentType: '', documentNumber: '', description: '' },
    lines: [createEmptyLine(), createEmptyLine()],
  }
}

export function addLine(state: JournalEntryFormState, line: JournalEntryFormLine = createEmptyLine()): JournalEntryFormState {
  return { ...state, lines: [...state.lines, line] }
}

export function updateLine(
  state: JournalEntryFormState,
  key: string,
  patch: Partial<Omit<JournalEntryFormLine, 'key'>>,
): JournalEntryFormState {
  return { ...state, lines: state.lines.map((line) => (line.key === key ? { ...line, ...patch } : line)) }
}

export function removeLine(state: JournalEntryFormState, key: string): JournalEntryFormState {
  return { ...state, lines: state.lines.filter((line) => line.key !== key) }
}

export function updateHeader(state: JournalEntryFormState, patch: Partial<JournalEntryFormHeader>): JournalEntryFormState {
  return { ...state, header: { ...state.header, ...patch } }
}

export function todayIsoDate(now: Date = new Date(), timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

export function summarizeJournalEntryForm(
  state: JournalEntryFormState,
  options: { decimalPlaces?: number | null } = {},
): JournalEntryFormSummary {
  const decimalPlaces = clampDecimalPlaces(options.decimalPlaces)
  const lineProblems: Record<string, LineProblem[]> = {}
  let totalDebitUnits = 0n
  let totalCreditUnits = 0n
  let filledLineCount = 0

  for (const line of state.lines) {
    if (isBlankLine(line)) continue
    filledLineCount += 1
    const problems: LineProblem[] = []
    const debit = parseFormAmount(line.debit, decimalPlaces)
    const credit = parseFormAmount(line.credit, decimalPlaces)
    if (!line.accountId) problems.push('accountMissing')
    if (!debit.ok) problems.push('debitInvalid')
    if (!credit.ok) problems.push('creditInvalid')
    if (debit.ok && credit.ok) {
      if (debit.units > 0n && credit.units > 0n) problems.push('bothSides')
      else if (debit.units === 0n && credit.units === 0n) problems.push('amountMissing')
      totalDebitUnits += debit.units
      totalCreditUnits += credit.units
    }
    if (problems.length > 0) lineProblems[line.key] = problems
  }

  const problems: FormProblem[] = []
  const operationDate = state.header.operationDate.trim()
  if (!operationDate) problems.push('operationDateMissing')
  else if (!isCalendarDate(operationDate)) problems.push('operationDateInvalid')
  const documentDate = state.header.documentDate.trim()
  if (documentDate && !isCalendarDate(documentDate)) problems.push('documentDateInvalid')
  if (!state.header.description.trim()) problems.push('descriptionMissing')
  else if (state.header.description.trim().length > DESCRIPTION_MAX_LENGTH) problems.push('descriptionTooLong')
  if (state.header.documentType.trim().length > DOCUMENT_TYPE_MAX_LENGTH) problems.push('documentTypeTooLong')
  if (state.header.documentNumber.trim().length > DOCUMENT_NUMBER_MAX_LENGTH) problems.push('documentNumberTooLong')
  if (filledLineCount < 2) problems.push('tooFewLines')
  if (Object.keys(lineProblems).length > 0) problems.push('linesInvalid')
  const balanced = totalDebitUnits === totalCreditUnits && totalDebitUnits > 0n
  if (!balanced) problems.push('notBalanced')

  return {
    decimalPlaces,
    totalDebitUnits,
    totalCreditUnits,
    differenceUnits: totalDebitUnits - totalCreditUnits,
    filledLineCount,
    balanced,
    lineProblems,
    problems,
    canPost: problems.length === 0,
  }
}

export function buildManualJournalEntryPayload(
  state: JournalEntryFormState,
  options: { decimalPlaces?: number | null } = {},
): ManualJournalEntryRequest | null {
  const summary = summarizeJournalEntryForm(state, options)
  if (!summary.canPost) return null
  const lines = state.lines
    .filter((line) => !isBlankLine(line))
    .map((line) => {
      const debit = parseFormAmount(line.debit, summary.decimalPlaces)
      const credit = parseFormAmount(line.credit, summary.decimalPlaces)
      const debitUnits = debit.ok ? debit.units : 0n
      const creditUnits = credit.ok ? credit.units : 0n
      return debitUnits > 0n
        ? { accountId: line.accountId as string, debit: unitsToDecimalString(debitUnits, summary.decimalPlaces) }
        : { accountId: line.accountId as string, credit: unitsToDecimalString(creditUnits, summary.decimalPlaces) }
    })
  const header = state.header
  return {
    operationDate: header.operationDate.trim(),
    ...(header.documentDate.trim() ? { documentDate: header.documentDate.trim() } : {}),
    ...(header.documentType.trim() ? { documentType: header.documentType.trim() } : {}),
    ...(header.documentNumber.trim() ? { documentNumber: header.documentNumber.trim() } : {}),
    description: header.description.trim(),
    lines,
  }
}
