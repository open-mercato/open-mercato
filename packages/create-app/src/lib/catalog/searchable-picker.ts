import { emitKeypressEvents, type Key } from 'node:readline'
import pc from 'picocolors'
import { describeModule } from './selection.js'
import type { CatalogModule } from './types.js'

const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/g
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g
const WIDE_GRAPHEME = /\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

export type IndexedCatalogModule = {
  entry: CatalogModule
  originalIndex: number
  shared: boolean
}

export type SearchablePickerState = {
  query: string
  /** -1 when focus is in the search input; 0..matches.length-1 when focused on a matching row. */
  focusIndex: number
  /** Selected module keys (`${from}#${id}`), preserved across query changes in pick order. */
  selectedKeys: string[]
}

export type PickerKeyInput = {
  name?: string
  ctrl?: boolean
  meta?: boolean
  sequence?: string
  str?: string
}

export type PickerAction =
  | { type: 'update'; state: SearchablePickerState }
  | { type: 'confirm'; selected: CatalogModule[] }
  | { type: 'cancel' }

export type SearchablePickerInput = NodeJS.ReadableStream & {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => unknown
}

export type SearchablePickerOutput = NodeJS.WritableStream & {
  isTTY?: boolean
  columns?: number
  rows?: number
}

export type SearchablePickerRenderOptions = {
  line: string
  alreadyInAppCount?: number
  warningFor?: (entry: CatalogModule) => string | null
  maxVisibleRows?: number
  viewport?: { columns: number; rows: number }
}

export type SearchablePickerPromptOptions = {
  selectable: readonly CatalogModule[]
  line: string
  log: (line: string) => void
  alreadyInAppCount?: number
  warningFor?: (entry: CatalogModule) => string | null
  stdin?: SearchablePickerInput
  stdout?: SearchablePickerOutput
  onCancel?: () => void
}

export class CatalogPickerCancelledError extends Error {
  constructor() {
    super('Module picker cancelled.')
    this.name = 'CatalogPickerCancelledError'
  }
}

export class SearchablePickerUnavailableError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'SearchablePickerUnavailableError'
  }
}

export const catalogModuleKey = (entry: Pick<CatalogModule, 'from' | 'id'>): string =>
  `${entry.from}#${entry.id}`

export function canUseSearchablePicker(
  stdin: Pick<SearchablePickerInput, 'isTTY' | 'setRawMode'> = process.stdin,
  stdout: Pick<SearchablePickerOutput, 'isTTY'> = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!stdin.isTTY || !stdout.isTTY) return false
  if (typeof stdin.setRawMode !== 'function') return false
  const term = (env.TERM ?? '').trim().toLowerCase()
  if (term === 'dumb') return false
  return true
}

export function createSearchablePickerState(): SearchablePickerState {
  return { query: '', focusIndex: -1, selectedKeys: [] }
}

export function indexCatalogModules(selectable: readonly CatalogModule[]): IndexedCatalogModule[] {
  const idCounts = new Map<string, number>()
  for (const entry of selectable) {
    idCounts.set(entry.id, (idCounts.get(entry.id) ?? 0) + 1)
  }
  return selectable.map((entry, originalIndex) => ({
    entry,
    originalIndex,
    shared: (idCounts.get(entry.id) ?? 0) > 1,
  }))
}

export function filterIndexedCatalogModules(
  indexed: readonly IndexedCatalogModule[],
  query: string,
): IndexedCatalogModule[] {
  const term = query.trim().toLowerCase()
  if (term === '') return [...indexed]
  return indexed.filter(({ entry }) =>
    [entry.id, entry.title, entry.from].some((field) => field.toLowerCase().includes(term)),
  )
}

export function formatCatalogModuleRow(
  item: IndexedCatalogModule,
  totalCount: number,
  idWidth: number,
  line: string,
): string {
  const number = String(item.originalIndex + 1).padStart(String(totalCount).length)
  const from = item.shared ? `${item.entry.from} · ` : ''
  return `${number}. ${item.entry.id.padEnd(idWidth)}  ${item.entry.title}  (${from}${describeModule(item.entry, line)})`
}

export function resolvePickedModules(
  selectable: readonly CatalogModule[],
  selectedKeys: readonly string[],
): CatalogModule[] {
  const byKey = new Map(selectable.map((entry) => [catalogModuleKey(entry), entry]))
  const picked: CatalogModule[] = []
  for (const key of selectedKeys) {
    const entry = byKey.get(key)
    if (entry) picked.push(entry)
  }
  return picked
}

export function applySearchablePickerKey(
  state: SearchablePickerState,
  indexed: readonly IndexedCatalogModule[],
  input: PickerKeyInput,
): PickerAction {
  const name = input.name
  const str = input.str ?? ''
  const seq = input.sequence ?? str

  if ((input.ctrl && name === 'c') || seq === '\x03') {
    return { type: 'cancel' }
  }

  if (name === 'return' || name === 'enter' || seq === '\r' || seq === '\n') {
    return {
      type: 'confirm',
      selected: resolvePickedModules(
        indexed.map((item) => item.entry),
        state.selectedKeys,
      ),
    }
  }

  if (name === 'escape' || (input.ctrl && name === 'u')) {
    return { type: 'update', state: { ...state, query: '', focusIndex: -1 } }
  }

  const matches = filterIndexedCatalogModules(indexed, state.query)

  if (name === 'down') {
    if (matches.length === 0) {
      return { type: 'update', state: { ...state, focusIndex: -1 } }
    }
    const nextFocus = state.focusIndex < 0 ? 0 : Math.min(state.focusIndex + 1, matches.length - 1)
    return { type: 'update', state: { ...state, focusIndex: nextFocus } }
  }

  if (name === 'up') {
    if (matches.length === 0 || state.focusIndex <= 0) {
      return { type: 'update', state: { ...state, focusIndex: -1 } }
    }
    return { type: 'update', state: { ...state, focusIndex: state.focusIndex - 1 } }
  }

  if (name === 'tab') {
    if (state.focusIndex === -1 && matches.length > 0) {
      return { type: 'update', state: { ...state, focusIndex: 0 } }
    }
    return { type: 'update', state: { ...state, focusIndex: -1 } }
  }

  if (name === 'backspace') {
    const nextQuery = state.query.length > 0 ? state.query.slice(0, -1) : ''
    return { type: 'update', state: { ...state, query: nextQuery, focusIndex: -1 } }
  }

  if (name === 'space' || str === ' ' || seq === ' ') {
    if (state.focusIndex === -1) {
      return { type: 'update', state: { ...state, query: `${state.query} `, focusIndex: -1 } }
    }
    const focused = matches[state.focusIndex]
    if (!focused) {
      return { type: 'update', state: { ...state, focusIndex: -1 } }
    }
    const key = catalogModuleKey(focused.entry)
    const exists = state.selectedKeys.includes(key)
    const selectedKeys = exists
      ? state.selectedKeys.filter((candidate) => candidate !== key)
      : [...state.selectedKeys, key]
    return { type: 'update', state: { ...state, selectedKeys } }
  }

  if (!input.ctrl && !input.meta && str.length > 0) {
    const printable = str.replace(CONTROL_CHARS, '')
    if (printable.length > 0) {
      return {
        type: 'update',
        state: { ...state, query: `${state.query}${printable}`, focusIndex: -1 },
      }
    }
  }

  return { type: 'update', state }
}

function visibleWindow(total: number, focusIndex: number, maxVisible: number): { start: number; end: number } {
  if (total <= maxVisible) return { start: 0, end: total }
  const anchor = Math.max(0, Math.min(focusIndex, total - 1))
  const half = Math.floor(maxVisible / 2)
  let start = Math.max(0, anchor - half)
  let end = start + maxVisible
  if (end > total) {
    end = total
    start = Math.max(0, end - maxVisible)
  }
  return { start, end }
}

function wrapTerminalLine(line: string, columns: number): string[] {
  const rows: string[] = []
  let current = ''
  let width = 0
  for (const { segment } of graphemes.segment(line.replace(ANSI_ESCAPE, ''))) {
    const cells = /^\p{Mark}+$/u.test(segment) ? 0 : WIDE_GRAPHEME.test(segment) ? 2 : 1
    if (width + cells > columns && current) {
      rows.push(current)
      current = ''
      width = 0
    }
    current += segment
    width += cells
  }
  rows.push(current)
  return rows
}

function fitTerminalLines(lines: string[], rows: number, columns: number): string[] {
  const wrapped = lines.flatMap((line) => wrapTerminalLine(line, columns))
  if (wrapped.length <= rows) return lines
  if (rows <= 0) return []
  const last = wrapped[rows - 1]!
  const lastGrapheme = [...graphemes.segment(last)].at(-1)
  return [...wrapped.slice(0, rows - 1), `${last.slice(0, lastGrapheme?.index ?? 0)}…`]
}

export function renderSearchablePickerFrame(
  state: SearchablePickerState,
  indexed: readonly IndexedCatalogModule[],
  options: SearchablePickerRenderOptions,
): { lines: string[]; plainLines: string[] } {
  const { line, alreadyInAppCount = 0, warningFor = (entry) => entry.warning, viewport } = options
  const matches = filterIndexedCatalogModules(indexed, state.query)
  const idWidth = indexed.length > 0 ? Math.max(...indexed.map((item) => item.entry.id.length)) : 0
  const numWidth = String(indexed.length).length
  const selectedSet = new Set(state.selectedKeys)
  const maxVisibleRows = options.maxVisibleRows ?? indexed.length

  const searchFocused = state.focusIndex === -1
  const searchPointer = searchFocused ? pc.cyan('>') : ' '
  const heading = [`   ${searchPointer} Search modules: ${state.query}`]
  const footer = [
    `   ${pc.dim(`${matches.length} of ${indexed.length} modules · ${state.selectedKeys.length} selected`)}`,
    `   ${pc.dim('↑/↓ Move · Space Toggle · Esc Clear · Enter Continue')}`,
  ]
  if (alreadyInAppCount > 0) {
    footer.push(
      `   Not listed: ${alreadyInAppCount} catalog module${alreadyInAppCount === 1 ? '' : 's'} the app already registers in src/modules.ts.`,
    )
  }
  footer.push('', "   Third-party modules run with access to all tenants' data. Check the license before you pick.")

  const formatRow = (item: IndexedCatalogModule, matchIndex: number): string[] => {
    const focused = state.focusIndex === matchIndex
    const checked = selectedSet.has(catalogModuleKey(item.entry))
    const pointer = focused ? pc.cyan('>') : ' '
    const checkbox = checked ? pc.green('[x]') : '[ ]'
    const rowText = formatCatalogModuleRow(item, indexed.length, idWidth, line)
    const row = [`   ${pointer} ${checkbox} ${focused ? pc.bold(rowText) : rowText}`]
    const warning = warningFor(item.entry)
    if (warning) row.push(`   ${' '.repeat(numWidth + 6)}  ${pc.yellow(`Warning: ${warning}`)}`)
    return row
  }
  const formatWindow = ({ start, end }: { start: number; end: number }): string[] => {
    const body: string[] = []
    if (start > 0) {
      body.push(`     ${pc.dim(`↑ ${start} more above`)}`)
    }
    body.push(...matches.slice(start, end).flatMap((item, index) => formatRow(item, start + index)))
    if (end < matches.length) {
      body.push(`     ${pc.dim(`↓ ${matches.length - end} more below`)}`)
    }
    return body
  }

  let visibleCount = Math.max(1, Math.min(matches.length, maxVisibleRows, viewport?.rows ?? Infinity))
  let body = matches.length > 0
    ? formatWindow(visibleWindow(matches.length, state.focusIndex, visibleCount))
    : [`     ${pc.yellow('No matching modules. Press Esc or Backspace to clear search.')}`]
  let lines = [...heading, ...body, ...footer]
  if (viewport) {
    const { columns, rows } = viewport
    const fittedHeading = fitTerminalLines(heading, 1, columns)
    const fittedFooter = fitTerminalLines(footer, rows - 4, columns)
    const bodyRows = rows - countWrappedRows([...fittedHeading, ...fittedFooter], columns)
    while (visibleCount > 1 && countWrappedRows(body, columns) > bodyRows) {
      visibleCount -= 1
      body = formatWindow(visibleWindow(matches.length, state.focusIndex, visibleCount))
    }
    if (matches.length > 0 && countWrappedRows(body, columns) > bodyRows) {
      const focusedIndex = Math.max(0, state.focusIndex)
      body = formatRow(matches[focusedIndex]!, focusedIndex)
    }
    lines = [...fittedHeading, ...fitTerminalLines(body, bodyRows, columns), ...fittedFooter]
  }

  const plainLines = lines.map((entry) => entry.replace(ANSI_ESCAPE, ''))
  return { lines, plainLines }
}

function countWrappedRows(lines: readonly string[], columns: number): number {
  return lines.reduce((rows, line) => rows + wrapTerminalLine(line, columns).length, 0)
}

export async function promptSearchableCatalogModules(
  options: SearchablePickerPromptOptions,
): Promise<CatalogModule[]> {
  const stdin: SearchablePickerInput = options.stdin ?? process.stdin
  const stdout: SearchablePickerOutput = options.stdout ?? process.stdout
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new SearchablePickerUnavailableError('Terminal does not support interactive raw mode.')
  }

  const wasRaw = Boolean(stdin.isRaw)
  try {
    stdin.setRawMode(true)
  } catch (error: unknown) {
    throw new SearchablePickerUnavailableError(
      error instanceof Error ? error.message : 'Unable to enable terminal raw mode.',
    )
  }

  const indexed = indexCatalogModules(options.selectable)
  let state = createSearchablePickerState()
  let previousRows = 0

  options.log('')
  options.log(`🧩  Modules from the Open Mercato Modules catalog (verified on ${options.line})`)
  options.log('')

  const render = () => {
    const columns = stdout.columns || 80
    const terminalRows = stdout.rows || 24
    const { lines } = renderSearchablePickerFrame(state, indexed, {
      line: options.line,
      alreadyInAppCount: options.alreadyInAppCount,
      warningFor: options.warningFor,
      viewport: { columns, rows: Math.max(1, terminalRows - 1) },
    })
    if (previousRows > 0) {
      stdout.write(`\x1b[${previousRows}A\r\x1b[J`)
    }
    stdout.write(`${lines.join('\n')}\n`)
    previousRows = countWrappedRows(lines, columns)
  }

  emitKeypressEvents(stdin)
  stdin.resume()
  render()

  return await new Promise<CatalogModule[]>((resolve, reject) => {
    const cleanup = () => {
      stdin.off('keypress', onKeypress)
      stdin.off('end', onEnd)
      try {
        stdin.setRawMode?.(wasRaw)
      } catch {
        // Best-effort restore if stream already closed.
      }
      stdin.pause()
    }

    const onEnd = () => {
      cleanup()
      stdout.write('\n')
      reject(new CatalogPickerCancelledError())
    }

    const onKeypress = (str: string | undefined, key: Key | undefined) => {
      const action = applySearchablePickerKey(state, indexed, {
        name: key?.name,
        ctrl: key?.ctrl,
        meta: key?.meta,
        sequence: key?.sequence,
        str,
      })

      if (action.type === 'cancel') {
        cleanup()
        stdout.write('\n')
        if (options.onCancel) {
          options.onCancel()
        }
        reject(new CatalogPickerCancelledError())
        return
      }

      if (action.type === 'confirm') {
        cleanup()
        stdout.write('\n')
        resolve(action.selected)
        return
      }

      state = action.state
      render()
    }

    stdin.on('keypress', onKeypress)
    stdin.once('end', onEnd)
  })
}
