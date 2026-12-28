/* Ledger family: chart of accounts, journal entry editor and read view, account balance, audit log.
   All views render inside a .v-ledger root; dialog and popover bodies carry the same class so ledger.css applies. */
import { audit, closePopover, defineView, dialogFooter, escapeHtml, fmt, icon, navigate, openDialog, openPopover, pill, selectHtml, store, toast } from '../core.js'
import { genitive, heroWave, monthLocative, openPeriodPicker, periodButton } from './dashboard.js'

/* ── Shared helpers ─────────────────────────────────────────────── */
const ACCOUNT_TYPES = ['Aktywa', 'Pasywa', 'Przychody', 'Koszty']
const TYPE_DEFAULTS = {
  Aktywa: { side: 'Winien', group: 'Aktywa' },
  Pasywa: { side: 'Ma', group: 'Pasywa i kapitał' },
  Przychody: { side: 'Ma', group: 'Przychody' },
  Koszty: { side: 'Winien', group: 'Koszty' },
}
const GROUP_ORDER = ['Aktywa', 'Pasywa i kapitał', 'Przychody', 'Koszty']
const ENTRY_TYPES = ['Korygujący', 'Standardowy', 'Przeksięgowanie']
const ENTRY_KIND = { Korygujący: 'Korekta ręczna', Standardowy: 'Zapis ręczny', Przeksięgowanie: 'Przeksięgowanie' }
const CENTER_LABELS = { IT: 'Dział IT', LOG: 'Logistyka', ADM: 'Administracja', 'Bez centrum': 'Bez centrum' }
const FIXTURE_LAST_INDEX = 8
const SERIES_SHAPE = [80, 160, 250, 340, 430, 520, 600, 700, 824]
const MONTH_END_OVERRIDE = { '131-01': { 7: 701900 } }
const TURNOVER_RATIO = 1204500 / 824180
const OUTFLOW_RATIO = 63320 / 122280
const IMPORT_SAMPLE = {
  name: 'plan-kont.csv',
  text: 'Numer konta;Nazwa;Typ konta\n101-01;Kasa PLN;Aktywa\n149-01;Środki pieniężne w drodze;Aktywa\n404-01;Wynagrodzenia;Koszty',
}

let pendingDialog = null

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100
}

function plural(count, one, few, many) {
  const mod10 = count % 10
  const mod100 = count % 100
  if (count === 1) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
  return many
}

function countLabel(count, one, few, many) {
  return `${count} ${plural(count, one, few, many)}`
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function keepScroll(ctx) {
  if (ctx.state.lastPath === ctx.path) ctx.keepScroll = true
  ctx.state.lastPath = ctx.path
}

function accountByNumber(d, number) {
  return d.accounts.find((account) => account.number === number)
}

function accountLabel(d, number) {
  const account = accountByNumber(d, number)
  return account ? `${account.number} ${account.name}` : number || ''
}

function centerLabel(center) {
  return CENTER_LABELS[center] || center
}

function amountText(value, currency) {
  return currency === 'PLN' ? fmt.zl(value, { decimals: 2 }) : fmt.money(value, currency)
}

function blankLine() {
  return { account: '', description: '', center: 'Bez centrum', debit: 0, credit: 0 }
}

function blankDraft(d) {
  return {
    id: 'new', number: null, status: 'draft', type: 'Korygujący', eventDate: d.today, postingDate: d.today, period: d.today.slice(0, 7),
    description: '', reference: '', currency: 'PLN', attachments: [], lines: [blankLine(), blankLine()],
  }
}

function demoDraft(d) {
  return {
    ...blankDraft(d),
    description: 'Korekta kosztu usług IT za wrzesień', reference: 'FV/09/2026/118',
    lines: [
      { account: '402-10', description: 'Usługi IT', center: 'IT', debit: 12300, credit: 0 },
      { account: '202-04', description: 'TechNova sp. z o.o.', center: 'Bez centrum', debit: 0, credit: 12300 },
    ],
  }
}

/* Seeds the working draft once; after "reset data" the next render seeds it again. */
function ensureLedger() {
  const current = store.get()
  if (!current.ledger || !current.ledger.draft) {
    store.update((d) => {
      d.ledger ??= {}
      d.ledger.draft ??= demoDraft(d)
    })
  }
  return store.get().ledger
}

function csvCell(value) {
  const text = String(value ?? '')
  return /[";\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function downloadCsv(filename, rows) {
  const blob = new Blob(['﻿' + rows.map((row) => row.map(csvCell).join(';')).join('\n')], { type: 'text/csv;charset=utf-8' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function dialogBody(html, cls = '') {
  return `<div class="v-ledger vl-dialog ${cls}">${html}</div>`
}

function readForm(root) {
  const values = {}
  root.querySelectorAll('[name]').forEach((element) => { values[element.name] = element.value })
  return values
}

function markInvalid(root, name, invalid) {
  const element = root.querySelector(`[name="${name}"]`)
  if (element) element.classList.toggle('invalid', invalid)
}

function sortButton(label, key, sort) {
  const active = sort && sort.key === key
  const aria = active ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'
  return `<button class="sort" type="button" data-action="sort" data-key="${key}" aria-sort="${aria}">${escapeHtml(label)} ${active ? icon('caret-up', 'caret') : icon('chevrons-up-down')}</button>`
}

function compareBy(key, dir) {
  return (a, b) => {
    const left = a[key]
    const right = b[key]
    const result = typeof left === 'number' && typeof right === 'number' ? left - right : String(left ?? '').localeCompare(String(right ?? ''), 'pl', { numeric: true })
    return result * dir
  }
}

function cycleSort(state, key, fallback) {
  const sort = state.sort
  if (!sort || sort.key !== key) state.sort = { key, dir: 1 }
  else if (sort.dir === 1) state.sort = { key, dir: -1 }
  else state.sort = fallback ? { ...fallback } : null
}

/* Popovers open below their anchor; near the bottom edge they move above it instead. */
function flipAbove(box, anchor) {
  const app = document.getElementById('app').getBoundingClientRect()
  const rect = anchor.getBoundingClientRect()
  if (rect.bottom + 8 + box.offsetHeight > app.bottom - 8 && rect.top - box.offsetHeight - 8 > app.top) {
    box.style.top = `${rect.top - app.top - box.offsetHeight - 8}px`
  }
}

function menuPopover(anchor, items, actions, align = 'right') {
  openPopover({
    anchor, align, width: '15rem',
    body: `<div class="v-ledger vl-pop vl-menu">${items.map((item) => `<button type="button" class="${item.danger ? 'danger' : ''}" data-action="${item.action}">${item.icon ? icon(item.icon) : ''}<span>${escapeHtml(item.label)}</span></button>`).join('')}</div>`,
    actions,
    mount: (box) => flipAbove(box, anchor),
  })
}

/* Export flow shared by the audit log and the account history: options dialog, then confirmation. */
function openExportDialog({ title, subtitle, scopes, header, fileBase, noun, auditObject, auditEvent, route }) {
  openDialog({
    title, subtitle, width: 600,
    body: dialogBody(`
      <div class="fin-field"><label>Format <span class="req">*</span></label>${selectHtml({ name: 'format', options: ['CSV', 'XLSX', 'PDF'], value: 'CSV' })}</div>
      <div class="fin-field"><label>Zakres <span class="req">*</span></label>${selectHtml({ name: 'scope', options: scopes.map((scope) => [scope.value, scope.label]), value: scopes[0].value })}</div>`),
    footer: dialogFooter({ primary: 'Eksportuj', primaryAction: 'export:run' }),
    actions: {
      'export:run'(ctx) {
        const form = readForm(ctx.dialog)
        const scope = scopes.find((item) => item.value === form.scope) || scopes[0]
        const rows = scope.rows()
        if (!rows.length) { toast('Wybrany zakres nie zawiera rekordów.', 'error'); return }
        const filename = `${fileBase}-${store.get().today}.${form.format.toLowerCase()}`
        const isCsv = form.format === 'CSV'
        if (isCsv) downloadCsv(filename, [header, ...rows])
        audit(auditEvent, auditObject, 'Zapisano', { route })
        const count = countLabel(rows.length, noun[0], noun[1], noun[2])
        ctx.refresh()
        openDialog({
          title: 'Eksport gotowy', subtitle: auditObject, width: 600,
          body: dialogBody(`<div class="reg-summary"><b>${escapeHtml(filename)}</b><span>${escapeHtml(isCsv ? `${count}, kodowanie UTF-8` : count)}</span></div>`),
          footer: `${isCsv ? '<button class="btn btn-outline" type="button" data-action="export:again">Pobierz ponownie</button>' : ''}<button class="btn btn-primary" type="button" data-primary data-action="dialog:close">Zamknij</button>`,
          actions: { 'export:again': () => downloadCsv(filename, [header, ...rows]) },
        })
      },
    },
  })
}

function openDatePicker(anchor, iso, onPick) {
  let [year, month] = iso.split('-').map(Number)
  const today = store.get().today
  const pad = (value) => String(value).padStart(2, '0')
  const render = () => {
    const offset = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const cells = Array.from({ length: days }, (_, index) => {
      const id = `${year}-${pad(month)}-${pad(index + 1)}`
      return `<button type="button" data-day="${id}" ${id === iso ? 'aria-selected="true"' : ''} ${id === today ? 'data-today' : ''}>${index + 1}</button>`
    }).join('')
    return `
      <div class="fin-month-nav"><button type="button" aria-label="Poprzedni miesiąc" data-step="-1">${icon('chevron-left')}</button><span>${fmt.period(`${year}-${pad(month)}`)}</span><button type="button" aria-label="Następny miesiąc" data-step="1">${icon('chevron-right')}</button></div>
      <div class="vl-days">${['pn', 'wt', 'śr', 'cz', 'pt', 'so', 'nd'].map((name) => `<span>${name}</span>`).join('')}${'<i></i>'.repeat(offset)}${cells}</div>`
  }
  openPopover({
    anchor, width: '19rem',
    body: `<div class="v-ledger vl-cal">${render()}</div>`,
    mount(box, popoverCtx) {
      const host = box.querySelector('.vl-cal')
      flipAbove(box, anchor)
      host.addEventListener('click', (event) => {
        const step = event.target.closest('[data-step]')
        if (step) {
          month += Number(step.getAttribute('data-step'))
          if (month < 1) { month = 12; year -= 1 }
          if (month > 12) { month = 1; year += 1 }
          host.innerHTML = render()
          return
        }
        const day = event.target.closest('[data-day]')
        if (day) { popoverCtx.close(); onPick(day.getAttribute('data-day')) }
      })
    },
  })
}

/* ── Chart of accounts ──────────────────────────────────────────── */
function accountsState(ctx) {
  const state = ctx.state
  state.tab ??= 'all'
  state.q ??= ''
  state.sort ??= { key: 'number', dir: 1 }
  state.collapsed ??= {}
  state.selected ??= {}
  state.filters ??= { status: '', side: '' }
  return state
}

function visibleAccounts(ctx) {
  const state = accountsState(ctx)
  const query = state.q.trim().toLowerCase()
  return store.get().accounts.filter((account) => {
    if (state.tab !== 'all' && account.type !== state.tab) return false
    if (state.filters.status && account.status !== state.filters.status) return false
    if (state.filters.side && account.side !== state.filters.side) return false
    if (query && !`${account.number} ${account.name}`.toLowerCase().includes(query)) return false
    return true
  })
}

function accountsTableHtml(ctx) {
  const state = accountsState(ctx)
  const rows = visibleAccounts(ctx)
  const groups = [...GROUP_ORDER, ...new Set(rows.map((row) => row.group).filter((group) => !GROUP_ORDER.includes(group)))]
  const sorter = compareBy(state.sort.key, state.sort.dir)
  const allSelected = rows.length > 0 && rows.every((row) => state.selected[row.number])
  const filtered = state.tab !== 'all' || state.q.trim() || state.filters.status || state.filters.side
  const body = groups.map((group) => {
    const members = rows.filter((row) => row.group === group).sort(sorter)
    if (!members.length) return ''
    const collapsed = Boolean(state.collapsed[group])
    const sum = members.reduce((total, row) => total + row.balance, 0)
    const head = `
      <tr class="group">
        <td class="cb" colspan="2"><button class="caret ${collapsed ? 'is-collapsed' : ''}" type="button" data-action="group:toggle" data-group="${escapeHtml(group)}" aria-expanded="${!collapsed}">${icon('caret-down')}${escapeHtml(group)}</button></td>
        <td class="val num">${fmt.zl(sum)}</td>
        <td class="count" colspan="4">${countLabel(members.length, 'konto', 'konta', 'kont')}</td>
      </tr>`
    if (collapsed) return head
    return head + members.map((row) => `
      <tr>
        <td class="cb"><input type="checkbox" class="fin-check native" aria-label="Zaznacz ${escapeHtml(row.number)}" data-change="select:row" data-id="${escapeHtml(row.number)}" ${state.selected[row.number] ? 'checked' : ''}></td>
        <td class="name"><a href="#/ksiega/saldo/${encodeURIComponent(row.number)}">${escapeHtml(row.number)} ${escapeHtml(row.name)}</a></td>
        <td class="val num">${fmt.zl(row.balance)}</td>
        <td class="c3">${escapeHtml(row.type)}</td>
        <td class="c4">${escapeHtml(row.side)}</td>
        <td class="c5">${row.status === 'Aktywne' ? pill('Aktywne', 'ok', 'circle-check-solid') : pill(row.status, 'neutral')}</td>
        <td class="act"><button class="btn btn-outline btn-icon-only" type="button" aria-label="Edytuj konto ${escapeHtml(row.number)}" data-action="account:edit" data-number="${escapeHtml(row.number)}">${icon('pencil')}</button></td>
      </tr>`).join('')
  }).join('')
  return `
    <table class="fin-table">
      <thead><tr>
        <th class="cb"><input type="checkbox" class="fin-check native" aria-label="Zaznacz wszystkie" data-change="select:all" ${allSelected ? 'checked' : ''}></th>
        <th>${sortButton('Konto', 'number', state.sort)}</th>
        <th class="val">${sortButton('Saldo PLN', 'balance', state.sort)}</th>
        <th class="c3">${sortButton('Typ konta', 'type', state.sort)}</th>
        <th class="c4">${sortButton('Strona salda', 'side', state.sort)}</th>
        <th class="c5">${sortButton('Status', 'status', state.sort)}</th>
        <th class="act"></th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
    ${rows.length ? '' : '<div class="fin-empty">Brak kont dla wybranych kryteriów</div>'}
    <div class="fin-table-foot">
      <span>Wyświetlono ${countLabel(rows.length, 'konto', 'konta', 'kont')}</span>
      ${filtered ? '<button class="vl-link" type="button" data-action="filters:clear">Wyczyść filtry</button>' : '<span>Wszystkie wyniki</span>'}
      <button class="btn btn-outline" type="button" data-action="selection:menu">Zaznaczone rekordy${selectedCount(state) ? ` <span class="fin-count">${selectedCount(state)}</span>` : ''}</button>
    </div>`
}

function selectedCount(state) {
  return Object.values(state.selected).filter(Boolean).length
}

function activeFilterCount(filters) {
  return Object.values(filters).filter(Boolean).length
}

function renderAccounts(ctx) {
  ensureLedger()
  keepScroll(ctx)
  const state = accountsState(ctx)
  const tabs = [['all', 'Wszystkie'], ['Aktywa', 'Aktywa'], ['Pasywa', 'Pasywa']]
  const filterCount = activeFilterCount(state.filters)
  return `
    <div class="v-ledger vl-registry fin-stack">
      <div class="fin-head">
        <div class="fin-head-text"><span class="fin-head-icon" aria-hidden="true">${icon('notebook-text')}</span><div><h1>Plan kont</h1></div></div>
        <div class="fin-head-actions">
          <button class="btn btn-outline" type="button" data-action="accounts:import">${icon('upload')} Importuj plan</button>
          <button class="btn btn-primary" type="button" data-action="account:add">${icon('plus')} Dodaj konto</button>
        </div>
      </div>
      <div class="fin-toolbar">
        <div class="fin-tabs" role="tablist">
          ${tabs.map(([value, label]) => `<button type="button" role="tab" aria-selected="${state.tab === value}" data-action="tab" data-tab="${value}">${label}</button>`).join('')}
        </div>
        <div class="fin-toolbar-right">
          <label class="fin-search w"><span>${icon('search')}</span><input class="plain-input" type="search" placeholder="Szukaj konta" aria-label="Szukaj konta" data-search data-change="search" data-live value="${escapeHtml(state.q)}"><kbd>⌘1</kbd></label>
          <button class="btn btn-outline" type="button" data-action="filters:open">${icon('list-filter')} Filtry${filterCount ? ` <span class="fin-count">${filterCount}</span>` : ''}</button>
        </div>
      </div>
      <div class="reg-table" data-slot="table">${accountsTableHtml(ctx)}</div>
    </div>`
}

function accountFormHtml(d, account) {
  const editing = Boolean(account)
  const type = account?.type || 'Koszty'
  const side = account?.side || TYPE_DEFAULTS[type].side
  return dialogBody(`
    ${editing ? '' : '<div class="fin-field"><label>Numer konta <span class="req">*</span></label><input class="fin-input native" name="number" placeholder="401-20" autocomplete="off"><span class="hint" data-error="number"></span></div>'}
    <div class="fin-field"><label>Nazwa <span class="req">*</span></label><input class="fin-input native" name="name" value="${escapeHtml(account?.name || '')}" autocomplete="off"><span class="hint" data-error="name"></span></div>
    ${editing ? `<div class="fin-field"><label>Saldo PLN, tylko odczyt</label><input class="fin-input native num" readonly value="${fmt.zl(account.balance)}"></div>` : ''}
    <div class="fin-field"><label>Typ konta <span class="req">*</span></label>${selectHtml({ name: 'type', options: ACCOUNT_TYPES, value: type })}</div>
    <div class="fin-field"><label>Strona salda${editing ? ' <span class="req">*</span>' : ''}</label>${selectHtml({ name: 'side', options: ['Winien', 'Ma'], value: side })}</div>
    ${editing ? `<div class="fin-field"><label>Status</label>${selectHtml({ name: 'status', options: ['Aktywne', 'Nieaktywne'], value: account.status })}</div>` : ''}`)
}

function bindTypeToSide(root) {
  const type = root.querySelector('[name="type"]')
  const side = root.querySelector('[name="side"]')
  type.addEventListener('change', () => { side.value = TYPE_DEFAULTS[type.value].side })
}

function setFieldError(root, name, message) {
  const hint = root.querySelector(`[data-error="${name}"]`)
  if (hint) hint.textContent = message
  markInvalid(root, name, Boolean(message))
}

function openAccountAdd() {
  openDialog({
    title: 'Dodaj konto', width: 600,
    body: accountFormHtml(store.get(), null),
    footer: dialogFooter({ primary: 'Dodaj', primaryAction: 'account:create' }),
    mount: (root) => bindTypeToSide(root),
    actions: {
      'account:create'(ctx) {
        const form = readForm(ctx.dialog)
        const number = form.number.trim()
        const name = form.name.trim()
        const numberError = !number ? 'Podaj numer konta' : accountByNumber(store.get(), number) ? 'Konto o tym numerze już istnieje' : ''
        setFieldError(ctx.dialog, 'number', numberError)
        setFieldError(ctx.dialog, 'name', name ? '' : 'Podaj nazwę konta')
        if (numberError || !name) return
        store.update((d) => {
          d.accounts.push({ number, name, type: form.type, side: form.side, group: TYPE_DEFAULTS[form.type].group, balance: 0, status: 'Aktywne' })
        })
        audit(`Dodano konto ${number}`, 'Plan kont', 'Zapisano', { route: `/ksiega/saldo/${number}` })
        toast(`Konto ${number} dodane do planu kont.`, 'success')
        ctx.close()
        ctx.refresh()
      },
    },
  })
}

function openAccountEdit(number) {
  const account = accountByNumber(store.get(), number)
  if (!account) return
  openDialog({
    title: 'Edytuj konto', subtitle: `${account.number} ${account.name}`, width: 600,
    body: accountFormHtml(store.get(), account),
    footer: dialogFooter({ primary: 'Zapisz zmiany', primaryAction: 'account:save' }),
    mount: (root) => bindTypeToSide(root),
    actions: {
      'account:save'(ctx) {
        const form = readForm(ctx.dialog)
        const name = form.name.trim()
        setFieldError(ctx.dialog, 'name', name ? '' : 'Podaj nazwę konta')
        if (!name) return
        store.update((d) => {
          const target = accountByNumber(d, number)
          Object.assign(target, { name, type: form.type, side: form.side, status: form.status, group: TYPE_DEFAULTS[form.type].group })
        })
        audit(`Zmieniono konto ${number}`, 'Plan kont', 'Zapisano', { route: `/ksiega/saldo/${number}` })
        toast(`Zapisano zmiany konta ${number}.`, 'success')
        ctx.close()
        ctx.refresh()
      },
    },
  })
}

function parseDelimited(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim())
  if (!lines.length) return { headers: [], rows: [] }
  const delimiter = [';', '\t', ','].find((candidate) => lines[0].includes(candidate)) || ';'
  const split = (line) => line.split(delimiter).map((cell) => cell.trim().replace(/^"|"$/g, ''))
  return { headers: split(lines[0]), rows: lines.slice(1).map(split) }
}

function guessColumn(headers, pattern, fallback) {
  const index = headers.findIndex((header) => pattern.test(header.toLowerCase()))
  return index === -1 ? Math.min(fallback, headers.length - 1) : index
}

function openAccountsImport() {
  const source = { name: IMPORT_SAMPLE.name, ...parseDelimited(IMPORT_SAMPLE.text) }
  const mappingHtml = () => {
    const options = source.headers.map((header, index) => [index, header])
    const field = (label, name, pattern, fallback) => `<div class="fin-field"><label>${label} <span class="req">*</span></label>${selectHtml({ name, options, value: guessColumn(source.headers, pattern, fallback) })}</div>`
    return field('Numer konta', 'mapNumber', /numer|number|konto/, 0) + field('Nazwa', 'mapName', /nazwa|name/, 1) + field('Typ konta', 'mapType', /typ|type/, 2)
  }
  openDialog({
    title: 'Importuj plan kont', subtitle: 'Plik CSV', width: 600,
    body: dialogBody(`
      <div class="fin-field"><label>Plik <span class="req">*</span></label>
        <button class="fin-select" type="button" data-action="import:pick"><span data-file-name>${escapeHtml(source.name)}</span>${icon('folder-open')}</button>
        <input type="file" accept=".csv,.txt" hidden data-file>
      </div>
      <div class="reg-section-title">Mapowanie kolumn</div>
      <div class="vl-mapping" data-mapping>${mappingHtml()}</div>`),
    footer: dialogFooter({ primary: 'Sprawdź dane', primaryAction: 'import:check' }),
    mount(root) {
      const input = root.querySelector('[data-file]')
      input.addEventListener('change', () => {
        const file = input.files && input.files[0]
        if (!file) return
        const reader = new FileReader()
        reader.onload = () => {
          const parsed = parseDelimited(String(reader.result || ''))
          if (parsed.headers.length < 3) { toast('Plik musi mieć co najmniej trzy kolumny z nagłówkami.', 'error'); return }
          Object.assign(source, parsed, { name: file.name })
          root.querySelector('[data-file-name]').textContent = file.name
          root.querySelector('[data-mapping]').innerHTML = mappingHtml()
        }
        reader.readAsText(file)
      })
    },
    actions: {
      'import:pick': (ctx) => ctx.dialog.querySelector('[data-file]').click(),
      'import:check'(ctx) {
        const form = readForm(ctx.dialog)
        const d = store.get()
        const fresh = []
        const existing = []
        const errors = []
        source.rows.forEach((row, index) => {
          const number = row[Number(form.mapNumber)] || ''
          const name = row[Number(form.mapName)] || ''
          const type = ACCOUNT_TYPES.find((candidate) => candidate.toLowerCase() === String(row[Number(form.mapType)] || '').toLowerCase())
          if (!number || !name || !type) errors.push(index + 2)
          else if (accountByNumber(d, number) || fresh.some((item) => item.number === number)) existing.push(number)
          else fresh.push({ number, name, type })
        })
        openImportPreview(source.name, fresh, existing, errors)
      },
    },
  })
}

function openImportPreview(fileName, fresh, existing, errors) {
  const validLabel = `${fresh.length} ${plural(fresh.length, 'rekord poprawny', 'rekordy poprawne', 'rekordów poprawnych')}`
  const errorLabel = `${errors.length} ${plural(errors.length, 'błąd', 'błędy', 'błędów')}`
  openDialog({
    title: 'Podgląd importu', subtitle: `${validLabel}, ${errorLabel}`, width: 600,
    body: dialogBody(`
      <div class="reg-summary">
        ${fresh.map((item) => `<b>${escapeHtml(item.number)} ${escapeHtml(item.name)}</b>`).join('') || '<b>Brak nowych kont w pliku</b>'}
        ${existing.length ? `<span>Istniejące rekordy zostaną zachowane: ${escapeHtml(existing.join(', '))}</span>` : ''}
        ${errors.length ? `<span>Wiersze z błędami: ${escapeHtml(errors.join(', '))}</span>` : ''}
      </div>`),
    footer: `<button class="btn btn-outline" type="button" data-action="dialog:close">Anuluj</button><button class="btn btn-primary" type="button" data-primary data-action="import:run" ${fresh.length ? '' : 'disabled'}>Importuj ${countLabel(fresh.length, 'rekord', 'rekordy', 'rekordów')}</button>`,
    actions: {
      'import:run'(ctx) {
        store.update((d) => {
          fresh.forEach((item) => {
            d.accounts.push({ number: item.number, name: item.name, type: item.type, side: TYPE_DEFAULTS[item.type].side, group: TYPE_DEFAULTS[item.type].group, balance: 0, status: 'Aktywne' })
          })
        })
        audit(`Zaimportowano plan kont z pliku ${fileName}`, 'Plan kont', 'Zapisano', { route: '/ksiega' })
        toast(`Zaimportowano ${countLabel(fresh.length, 'konto', 'konta', 'kont')}.`, 'success')
        ctx.close()
        ctx.refresh()
      },
    },
  })
}

function refreshTable(ctx, tableHtml) {
  const slot = ctx.root && ctx.root.querySelector('[data-slot="table"]')
  if (slot) slot.innerHTML = tableHtml(ctx)
}

const accountsView = {
  route: '/ksiega',
  nav: 'ledger',
  title: 'Plan kont',
  crumb: 'Plan kont',
  render: renderAccounts,
  actions: {
    tab(ctx, event, element) { ctx.state.tab = element.getAttribute('data-tab'); ctx.refresh() },
    sort(ctx, event, element) { cycleSort(ctx.state, element.getAttribute('data-key'), { key: 'number', dir: 1 }); refreshTable(ctx, accountsTableHtml) },
    search(ctx, event, element) { ctx.state.q = element.value; refreshTable(ctx, accountsTableHtml) },
    'group:toggle'(ctx, event, element) {
      const group = element.getAttribute('data-group')
      ctx.state.collapsed[group] = !ctx.state.collapsed[group]
      refreshTable(ctx, accountsTableHtml)
    },
    'select:row'(ctx, event, element) { ctx.state.selected[element.getAttribute('data-id')] = element.checked; refreshTable(ctx, accountsTableHtml) },
    'select:all'(ctx, event, element) {
      visibleAccounts(ctx).forEach((row) => { ctx.state.selected[row.number] = element.checked })
      refreshTable(ctx, accountsTableHtml)
    },
    'filters:clear'(ctx) { Object.assign(ctx.state, { tab: 'all', q: '', filters: { status: '', side: '' } }); ctx.refresh() },
    'filters:open'(ctx, event, element) {
      const filters = ctx.state.filters
      openPopover({
        anchor: element, align: 'right', width: '18rem',
        body: `<div class="v-ledger vl-filters">
          <div class="fin-field"><label>Status</label>${selectHtml({ name: 'status', options: [['', 'Wszystkie'], 'Aktywne', 'Nieaktywne'], value: filters.status })}</div>
          <div class="fin-field"><label>Strona salda</label>${selectHtml({ name: 'side', options: [['', 'Obie'], 'Winien', 'Ma'], value: filters.side })}</div>
          <div class="fin-row"><button class="btn btn-outline" type="button" data-action="filters:reset">Wyczyść</button><button class="btn btn-primary" type="button" data-action="filters:apply">Zastosuj</button></div>
        </div>`,
        actions: {
          'filters:apply'(viewCtx, applyEvent, button) { viewCtx.state.filters = readForm(button.closest('.vl-filters')); viewCtx.refresh() },
          'filters:reset'(viewCtx) { viewCtx.state.filters = { status: '', side: '' }; viewCtx.refresh() },
        },
      })
    },
    'selection:menu'(ctx, event, element) {
      const numbers = Object.keys(ctx.state.selected).filter((number) => ctx.state.selected[number] && accountByNumber(store.get(), number))
      if (!numbers.length) { toast('Zaznacz co najmniej jedno konto.'); return }
      const setStatus = (status, verb) => (viewCtx) => {
        store.update((d) => { numbers.forEach((number) => { accountByNumber(d, number).status = status }) })
        audit(`${verb} ${countLabel(numbers.length, 'konto', 'konta', 'kont')}`, 'Plan kont', 'Zapisano', { route: '/ksiega' })
        toast(`${verb} ${countLabel(numbers.length, 'konto', 'konta', 'kont')}.`, 'success')
        viewCtx.state.selected = {}
        viewCtx.refresh()
      }
      menuPopover(element, [
        { label: 'Eksportuj do CSV', icon: 'download', action: 'selection:export' },
        { label: 'Oznacz jako nieaktywne', icon: 'lock', action: 'selection:deactivate' },
        { label: 'Oznacz jako aktywne', icon: 'circle-check', action: 'selection:activate' },
        { label: 'Odznacz wszystkie', icon: 'x', action: 'selection:clear' },
      ], {
        'selection:export'() {
          const d = store.get()
          downloadCsv(`plan-kont-${d.today}.csv`, [['Numer konta', 'Nazwa', 'Saldo PLN', 'Typ konta', 'Strona salda', 'Status'], ...numbers.map((number) => { const a = accountByNumber(d, number); return [a.number, a.name, a.balance, a.type, a.side, a.status] })])
          closePopover()
          toast(`Wyeksportowano ${countLabel(numbers.length, 'konto', 'konta', 'kont')}.`, 'success')
        },
        'selection:deactivate': setStatus('Nieaktywne', 'Dezaktywowano'),
        'selection:activate': setStatus('Aktywne', 'Aktywowano'),
        'selection:clear'(viewCtx) { viewCtx.state.selected = {}; viewCtx.refresh() },
      })
    },
    'account:add': () => openAccountAdd(),
    'account:edit': (ctx, event, element) => openAccountEdit(element.getAttribute('data-number')),
    'accounts:import': () => openAccountsImport(),
  },
}
defineView(accountsView)
defineView({ ...accountsView, route: '/ksiega/plan-kont', hidden: true })

/* ── Journal entry: editor and read view ────────────────────────── */
function entryFor(ctx) {
  if (ctx.view.route === '/ksiega/nowy-zapis') return ensureLedger().draft
  return store.get().journalEntries.find((entry) => entry.id === ctx.params.id)
}

function entryRoute(entry) {
  return entry.id === 'new' ? '/ksiega/nowy-zapis' : `/ksiega/zapis/${entry.id}`
}

function entryStatus(d, entry) {
  const debit = round2(entry.lines.reduce((sum, line) => sum + (Number(line.debit) || 0), 0))
  const credit = round2(entry.lines.reduce((sum, line) => sum + (Number(line.credit) || 0), 0))
  const diff = round2(debit - credit)
  const period = d.periods.find((item) => item.id === entry.period)
  const closed = !period || period.status === 'closed'
  const balanced = Math.abs(diff) < 0.005
  const empty = debit === 0 && credit === 0
  return { debit, credit, diff, closed, balanced, empty, canPost: !closed && balanced && !empty }
}

/* The line to fix when the document does not balance: the last line on the lighter side. */
function imbalanceTarget(entry, status) {
  const side = status.diff > 0 ? 'credit' : 'debit'
  const other = side === 'credit' ? 'debit' : 'credit'
  let index = -1
  entry.lines.forEach((line, lineIndex) => { if (!(Number(line[other]) > 0)) index = lineIndex })
  if (index === -1) index = entry.lines.length - 1
  return { index, side, missing: Math.abs(status.diff) }
}

function kindLabel(entry) {
  return ENTRY_KIND[entry.type] || entry.type
}

function subtitleHtml(entry) {
  return escapeHtml(`${kindLabel(entry)}, ${entry.status === 'posted' ? 'zaksięgowany' : 'szkic'}`)
}

function postButtonHtml(status) {
  return `<button class="btn btn-primary" type="button" data-action="entry:post" ${status.closed || !status.balanced || status.empty ? 'disabled' : ''}>Zaksięguj</button>`
}

function bannerHtml(entry, status) {
  if (!status.closed) return ''
  return `
    <section class="fin-banner vl-banner">
      <span class="glyph warn">${icon('triangle-alert')}</span>
      <div class="tx"><b>${escapeHtml(fmt.period(entry.period))} jest zamknięty</b></div>
      <button class="btn btn-primary" type="button" data-action="entry:change-period">Zmień okres</button>
    </section>`
}

function periodPillHtml(status) {
  return status.closed ? pill('Okres zamknięty', 'err', 'circle-alert-filled') : pill('Okres otwarty', 'ok')
}

function totalsHtml(entry, status) {
  const balancePill = entry.status === 'posted' || (status.balanced && !status.empty)
    ? pill('Bilans poprawny', 'ok')
    : status.empty ? pill('Brak kwot', 'neutral') : pill('Brak bilansu', 'err')
  return `
    <div class="fin-stat"><span class="l">Winien</span><span class="v num">${amountText(status.debit, entry.currency)}</span></div>
    <div class="fin-stat"><span class="l">Ma</span><span class="v num">${amountText(status.credit, entry.currency)}</span></div>
    <div class="fin-stat"><span class="l">Różnica</span><span class="v num accent">${amountText(Math.abs(status.diff), entry.currency)}</span></div>
    <span class="tail">${balancePill}</span>`
}

function issueHtml(entry, status) {
  if (status.balanced || !entry.lines.length) return ''
  const target = imbalanceTarget(entry, status)
  return `
    <section class="vl-issue">
      <div class="tx">Nie można zaksięgować</div>
      <div class="detail">Pozycja ${target.index + 1}: brakuje <span class="num">${amountText(target.missing, entry.currency)}</span> po stronie ${target.side === 'credit' ? 'Ma' : 'Winien'}</div>
      <button class="btn btn-outline" type="button" data-action="line:fix">Popraw pozycję ${target.index + 1}</button>
    </section>`
}

function syncEntry(ctx) {
  const entry = entryFor(ctx)
  if (!entry || !ctx.root) return
  const status = entryStatus(store.get(), entry)
  const slots = { subtitle: subtitleHtml(entry), post: postButtonHtml(status), banner: bannerHtml(entry, status), 'period-pill': periodPillHtml(status), totals: totalsHtml(entry, status), issue: issueHtml(entry, status) }
  Object.entries(slots).forEach(([name, html]) => {
    const slot = ctx.root.querySelector(`[data-slot="${name}"]`)
    if (slot) slot.innerHTML = html
  })
}

function lineOrder(entry, sort) {
  const order = entry.lines.map((line, index) => index)
  if (!sort) return order
  const sorter = compareBy(sort.key, sort.dir)
  return order.sort((a, b) => sorter(entry.lines[a], entry.lines[b]) || a - b)
}

function amountValue(value) {
  return Number(value) > 0 ? fmt.number(value) : ''
}

function entryLinesHtml(d, entry, ctx, editable) {
  const state = ctx.state
  const showErrors = Boolean(state.showErrors)
  const rows = lineOrder(entry, state.sort).map((index) => {
    const line = entry.lines[index]
    if (!editable) {
      return `
        <tr>
          <td class="c-n">${index + 1}</td>
          <td>${line.account ? `<a class="link" href="#/ksiega/saldo/${encodeURIComponent(line.account)}">${escapeHtml(accountLabel(d, line.account))}</a>` : pill('Brak konta', 'warn')}</td>
          <td>${escapeHtml(line.description)}</td>
          <td>${escapeHtml(centerLabel(line.center))}</td>
          <td class="right num">${amountValue(line.debit)}</td>
          <td class="right num">${amountValue(line.credit)}</td>
          <td class="c-act"></td>
        </tr>`
    }
    const missingAccount = showErrors && !line.account
    const missingAmount = showErrors && !(line.debit > 0) && !(line.credit > 0)
    return `
      <tr>
        <td class="c-n">${index + 1}</td>
        <td><button class="fin-select ${missingAccount ? 'invalid' : ''}" type="button" data-action="line:account" data-index="${index}"><span class="${line.account ? '' : 'ph'}">${escapeHtml(line.account ? accountLabel(d, line.account) : 'Wybierz konto')}</span>${icon('chevron-down')}</button></td>
        <td><input class="fin-input native" aria-label="Opis pozycji ${index + 1}" data-change="line:set" data-index="${index}" name="description" value="${escapeHtml(line.description)}"></td>
        <td><select class="fin-select native" aria-label="Centrum kosztów pozycji ${index + 1}" data-change="line:set" data-index="${index}" name="center">${d.costCenters.map((center) => `<option value="${escapeHtml(center)}"${center === line.center ? ' selected' : ''}>${escapeHtml(centerLabel(center))}</option>`).join('')}</select></td>
        <td><input class="fin-input native right num ${missingAmount ? 'invalid' : ''}" inputmode="decimal" aria-label="Winien pozycji ${index + 1}" data-change="line:amount" data-live data-index="${index}" name="debit" value="${amountValue(line.debit)}"></td>
        <td><input class="fin-input native right num ${missingAmount ? 'invalid' : ''}" inputmode="decimal" aria-label="Ma pozycji ${index + 1}" data-change="line:amount" data-live data-index="${index}" name="credit" value="${amountValue(line.credit)}"></td>
        <td class="c-act"><button class="btn btn-icon-only btn-ghost" type="button" aria-label="Więcej" data-action="line:menu" data-index="${index}">${icon('ellipsis')}</button></td>
      </tr>`
  }).join('')
  return `
    <table class="fin-table edit vl-lines">
      <thead><tr>
        <th class="c-n">#</th>
        <th class="c-acc">${sortButton(editable ? 'Konto *' : 'Konto', 'account', state.sort)}</th>
        <th class="c-desc">${sortButton('Opis pozycji', 'description', state.sort)}</th>
        <th class="c-cc">${sortButton('Centrum kosztów', 'center', state.sort)}</th>
        <th class="c-amt">${sortButton(`Winien (${entry.currency})`, 'debit', state.sort)}</th>
        <th class="c-amt">${sortButton(`Ma (${entry.currency})`, 'credit', state.sort)}</th>
        <th class="c-act"></th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${entry.lines.length ? '' : '<div class="fin-empty">Dokument nie ma jeszcze pozycji</div>'}`
}

function attachmentsHtml(entry, editable) {
  return entry.attachments.map((file, index) => `
    <span class="vl-file">${icon('paperclip')}<span>${escapeHtml(file.name)}</span>${editable ? `<button type="button" aria-label="Usuń załącznik ${escapeHtml(file.name)}" data-action="entry:attach-remove" data-index="${index}">${icon('x')}</button>` : ''}</span>`).join('')
}

function renderEntry(ctx) {
  ensureLedger()
  keepScroll(ctx)
  const d = store.get()
  const entry = entryFor(ctx)
  if (!entry) {
    return `
      <div class="v-ledger vl-entry">
        <div class="fin-head"><div class="fin-head-text"><div><h1>Zapis księgowy</h1></div></div><div class="fin-head-actions"><a class="btn btn-primary" href="#/ksiega/nowy-zapis">Nowy zapis</a></div></div>
        <div class="fin-empty">Nie znaleziono zapisu ${escapeHtml(ctx.params.id || '')}</div>
      </div>`
  }
  const editable = entry.status !== 'posted'
  const status = entryStatus(d, entry)
  const showErrors = Boolean(ctx.state.showErrors) && editable
  const readonly = editable ? '' : 'readonly'
  const dateField = (label, field) => editable
    ? `<div class="fin-field"><label>${label} *</label><button class="fin-select" type="button" data-action="entry:date" data-field="${field}"><span>${fmt.date(entry[field])}</span>${icon('calendar')}</button></div>`
    : `<div class="fin-field"><label>${label}</label><input class="fin-input native" readonly value="${fmt.date(entry[field])}"></div>`
  const mark = editable ? ' *' : ''
  const headActions = editable
    ? `${entry.id === 'new' ? '' : `<button class="btn btn-ghost" type="button" data-action="entry:delete">${icon('trash')} Usuń szkic</button>`}
       <button class="btn btn-outline" type="button" data-action="entry:save-draft">Zapisz szkic</button>
       <span data-slot="post">${postButtonHtml(status)}</span>`
    : `<button class="btn btn-outline" type="button" data-action="entry:reverse">Stornuj</button>
       <a class="btn btn-primary" href="#/ksiega/nowy-zapis">${icon('file-plus')} Nowy zapis</a>`
  return `
    <div class="v-ledger vl-entry">
      <div class="fin-head">
        <div class="fin-head-text"><div><h1>${entry.id === 'new' ? 'Nowy zapis księgowy' : 'Zapis księgowy'}</h1><p data-slot="subtitle">${subtitleHtml(entry)}</p></div></div>
        <div class="fin-head-actions">${headActions}</div>
      </div>
      <div class="vl-slot" data-slot="banner">${editable ? bannerHtml(entry, status) : ''}</div>
      <section class="fin-section">
        <div class="fin-section-head"><h2 class="fin-section-title">${icon('journal')} Dane dokumentu</h2></div>
        <div class="fin-form-grid c4">
          <div class="fin-field"><label>Typ zapisu${mark}</label>${editable ? selectHtml({ change: 'entry:set', name: 'type', options: ENTRY_TYPES.includes(entry.type) ? ENTRY_TYPES : [entry.type, ...ENTRY_TYPES], value: entry.type }) : `<input class="fin-input native" readonly value="${escapeHtml(entry.type)}">`}</div>
          ${dateField('Data zdarzenia', 'eventDate')}
          ${dateField('Data księgowania', 'postingDate')}
          <div class="fin-field"><label>Okres${mark}</label>${editable ? `<button class="fin-select" type="button" data-action="entry:period"><span>${fmt.period(entry.period)}</span>${icon('chevron-down')}</button>` : `<input class="fin-input native" readonly value="${fmt.period(entry.period)}">`}</div>
        </div>
        <div class="fin-form-grid vl-row2">
          <div class="fin-field"><label>Opis zapisu${mark}</label><input class="fin-input native ${showErrors && !entry.description.trim() ? 'invalid' : ''}" ${readonly} data-change="entry:set" name="description" value="${escapeHtml(entry.description)}"></div>
          <div class="fin-field"><label>Referencja</label><input class="fin-input native" ${readonly} data-change="entry:set" name="reference" value="${escapeHtml(entry.reference)}"></div>
          <div class="fin-field"><label>Waluta${mark}</label>${editable ? selectHtml({ change: 'entry:set', name: 'currency', options: d.currencies.filter((currency) => currency.status === 'Aktywna').map((currency) => currency.code), value: entry.currency }) : `<input class="fin-input native" readonly value="${escapeHtml(entry.currency)}">`}</div>
          <div class="fin-field"><label>Numer</label><input class="fin-input native" readonly placeholder="Po zaksięgowaniu" value="${escapeHtml(entry.number || '')}"></div>
        </div>
        ${editable || entry.attachments.length ? `<div class="vl-form-foot">
          <div class="fin-row">${editable ? `<span data-slot="period-pill">${periodPillHtml(status)}</span>` : ''}</div>
          <div class="fin-row vl-files">
            ${attachmentsHtml(entry, editable)}
            ${editable ? `<button class="btn btn-outline w-200" type="button" data-action="entry:attach-open">${icon('plus')} Dodaj załącznik</button><input type="file" multiple hidden data-attach data-change="entry:attach">` : ''}
          </div>
        </div>` : ''}
      </section>
      <section class="fin-section">
        <div class="fin-section-head">
          <h2 class="fin-section-title">${icon('journal')} Pozycje zapisu</h2>
          ${editable ? `<div class="fin-section-actions">
            <button class="btn btn-outline w-190" type="button" data-action="lines:template">Z szablonu</button>
            <button class="btn btn-outline w-230" type="button" data-action="lines:add">${icon('plus')} Dodaj pozycję</button>
          </div>` : ''}
        </div>
        ${entryLinesHtml(d, entry, ctx, editable)}
        <div class="fin-totals" data-slot="totals">${totalsHtml(entry, status)}</div>
      </section>
      <div class="vl-slot" data-slot="issue">${editable ? issueHtml(entry, status) : ''}</div>
      <div class="fin-row">
        <a class="btn btn-outline" href="#/ksiega">Otwórz plan kont</a>
        <a class="btn btn-outline" href="#/ksiega/dziennik">Dziennik audytu</a>
      </div>
    </div>`
}

function openAccountCombo(anchor, selected, onPick) {
  const d = store.get()
  const active = d.accounts.filter((account) => account.status === 'Aktywne')
  const option = (account, isSelected) => `<button type="button" role="option" data-number="${escapeHtml(account.number)}" ${isSelected ? 'aria-selected="true"' : ''}>${escapeHtml(account.number)} ${escapeHtml(account.name)}</button>`
  const listHtml = (query) => {
    const needle = query.trim().toLowerCase()
    if (needle) {
      const matches = active.filter((account) => `${account.number} ${account.name}`.toLowerCase().includes(needle))
      return matches.length ? matches.map((account, index) => option(account, index === 0)).join('') : '<div class="label">Brak pasujących kont</div>'
    }
    const recent = d.accountRecent.map((number) => active.find((account) => account.number === number)).filter(Boolean)
    const rest = active.filter((account) => !recent.includes(account))
    const preselect = selected || (recent[0] && recent[0].number)
    return `${recent.length ? `<div class="label">Ostatnio używane</div>${recent.map((account) => option(account, account.number === preselect)).join('')}` : ''}
      <div class="label">Plan kont</div>${rest.map((account) => option(account, account.number === preselect)).join('')}`
  }
  openPopover({
    anchor, width: '18.75rem',
    body: `<div class="v-ledger vl-pop vl-combo"><input class="fin-input native sm" placeholder="Szukaj numeru lub nazwy" aria-label="Szukaj numeru lub nazwy"><div class="vl-combo-list" role="listbox">${listHtml('')}</div></div>`,
    mount(box, popoverCtx) {
      const input = box.querySelector('input')
      const list = box.querySelector('.vl-combo-list')
      flipAbove(box, anchor)
      const pick = (number) => { popoverCtx.close(); onPick(number) }
      const move = (step) => {
        const options = [...list.querySelectorAll('[data-number]')]
        if (!options.length) return
        const current = options.findIndex((item) => item.getAttribute('aria-selected') === 'true')
        const next = Math.max(0, Math.min(options.length - 1, current + step))
        options.forEach((item, index) => { if (index === next) item.setAttribute('aria-selected', 'true'); else item.removeAttribute('aria-selected') })
        options[next].scrollIntoView({ block: 'nearest' })
      }
      input.addEventListener('input', () => { list.innerHTML = listHtml(input.value) })
      input.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowDown') { event.preventDefault(); move(1) }
        if (event.key === 'ArrowUp') { event.preventDefault(); move(-1) }
        if (event.key === 'Enter') {
          const chosen = list.querySelector('[aria-selected="true"]') || list.querySelector('[data-number]')
          if (chosen) pick(chosen.getAttribute('data-number'))
        }
      })
      list.addEventListener('click', (event) => {
        const item = event.target.closest('[data-number]')
        if (item) pick(item.getAttribute('data-number'))
      })
      input.focus()
    },
  })
}

function rememberAccount(d, number) {
  d.accountRecent = [number, ...d.accountRecent.filter((item) => item !== number)].slice(0, 4)
}

function openLineDialog(ctx, index, preset = {}) {
  const d = store.get()
  const entry = entryFor(ctx)
  const editing = index !== null
  const line = { ...(editing ? entry.lines[index] : { ...blankLine(), account: d.accountRecent[0] || '' }), ...preset }
  const active = d.accounts.filter((account) => account.status === 'Aktywne' || account.number === line.account)
  const requiredSide = preset.requiredSide
  openDialog({
    title: editing ? 'Edytuj pozycję zapisu' : 'Dodaj pozycję',
    subtitle: editing ? `Pozycja ${index + 1}` : 'Nowa pozycja zapisu',
    body: dialogBody(`
      <div class="fin-field"><label>Konto *</label>${selectHtml({ name: 'account', options: [['', 'Wybierz konto'], ...active.map((account) => [account.number, `${account.number} ${account.name}`])], value: line.account })}</div>
      <div class="fin-field"><label>Opis pozycji</label><input class="fin-input native" name="description" value="${escapeHtml(line.description)}"></div>
      <div class="fin-field"><label>Centrum kosztów</label>${selectHtml({ name: 'center', options: d.costCenters.map((center) => [center, centerLabel(center)]), value: line.center })}</div>
      <div class="fin-field"><label>Winien (${escapeHtml(entry.currency)})${requiredSide === 'debit' ? ' *' : ''}</label><input class="fin-input native num" inputmode="decimal" name="debit" value="${fmt.number(line.debit)}"></div>
      <div class="fin-field"><label>Ma (${escapeHtml(entry.currency)})${requiredSide === 'credit' ? ' *' : ''}</label><input class="fin-input native num" inputmode="decimal" name="credit" value="${fmt.number(line.credit)}"></div>`, 'vl-line-dialog'),
    footer: dialogFooter({ primary: editing ? 'Zapisz pozycję' : 'Dodaj pozycję', primaryAction: 'line:save' }),
    actions: {
      'line:save'(dialogCtx) {
        const form = readForm(dialogCtx.dialog)
        const debit = Math.abs(round2(fmt.parseNumber(form.debit)))
        const credit = Math.abs(round2(fmt.parseNumber(form.credit)))
        markInvalid(dialogCtx.dialog, 'account', !form.account)
        markInvalid(dialogCtx.dialog, 'debit', debit > 0 && credit > 0)
        markInvalid(dialogCtx.dialog, 'credit', debit > 0 && credit > 0)
        if (!form.account) { toast('Wybierz konto pozycji.', 'error'); return }
        if (debit > 0 && credit > 0) { toast('Pozycja może mieć kwotę tylko po jednej stronie.', 'error'); return }
        store.update((data) => {
          const target = entryFor(dialogCtx)
          const next = { account: form.account, description: form.description.trim(), center: form.center, debit, credit }
          if (editing) target.lines[index] = next
          else target.lines.push(next)
          rememberAccount(data, form.account)
        })
        toast(editing ? `Zapisano pozycję ${index + 1}.` : 'Dodano pozycję.', 'success')
        dialogCtx.close()
        dialogCtx.refresh()
      },
    },
  })
}

function openChangePeriod(ctx) {
  const d = store.get()
  const entry = entryFor(ctx)
  const open = d.periods.filter((period) => period.status === 'open')
  if (!open.length) { toast('Brak otwartych okresów księgowych.', 'error'); return }
  const todayPeriod = d.today.slice(0, 7)
  const initial = open.some((period) => period.id === todayPeriod) ? todayPeriod : open[0].id
  const dayOptions = (period) => {
    const [year, month] = period.split('-').map(Number)
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const preferred = d.today.startsWith(period) ? d.today : `${period}-${String(days).padStart(2, '0')}`
    return Array.from({ length: days }, (_, index) => {
      const id = `${period}-${String(index + 1).padStart(2, '0')}`
      return `<option value="${id}"${id === preferred ? ' selected' : ''}>${fmt.date(id)}</option>`
    }).join('')
  }
  openDialog({
    title: 'Zmień okres księgowania', subtitle: `${fmt.period(entry.period)} jest zamknięty`,
    body: dialogBody(`
      <div class="fin-field"><label>Okres *</label>${selectHtml({ name: 'period', options: open.map((period) => [period.id, fmt.period(period.id)]), value: initial })}</div>
      <div class="fin-field"><label>Data księgowania *</label><select class="fin-select native" name="postingDate">${dayOptions(initial)}</select></div>
      <div class="fin-field"><label>Data zdarzenia</label><input class="fin-input native" readonly value="${fmt.date(entry.eventDate)}"></div>`, 'vl-line-dialog'),
    footer: dialogFooter({ primary: 'Zastosuj', primaryAction: 'period:apply' }),
    mount(root) {
      const period = root.querySelector('[name="period"]')
      period.addEventListener('change', () => { root.querySelector('[name="postingDate"]').innerHTML = dayOptions(period.value) })
    },
    actions: {
      'period:apply'(dialogCtx) {
        const form = readForm(dialogCtx.dialog)
        store.update(() => { Object.assign(entryFor(dialogCtx), { period: form.period, postingDate: form.postingDate }) })
        audit(`Zmieniono okres księgowania na ${fmt.periodLower(form.period)}`, 'Zapis księgowy', 'Zapisano', { route: entryRoute(entry) })
        toast(`Dokument przeniesiony do okresu ${fmt.periodLower(form.period)}.`, 'success')
        dialogCtx.close()
        dialogCtx.refresh()
      },
    },
  })
}

function newEntryId(d) {
  const max = d.journalEntries.reduce((highest, entry) => Math.max(highest, Number(String(entry.id).split('-')[1]) || 0), 0)
  return `JE-${max + 1}`
}

function nextNumber(d, period) {
  const max = d.journalEntries.reduce((highest, entry) => Math.max(highest, entry.number ? Number(entry.number.split('/').pop()) || 0 : 0), 0)
  const [year, month] = period.split('-')
  return `PK/${month}/${year}/${String(max + 1).padStart(3, '0')}`
}

function validateEntry(entry) {
  if (!entry.description.trim()) return 'Uzupełnij opis zapisu.'
  if (entry.lines.length < 2) return 'Zapis wymaga co najmniej dwóch pozycji.'
  const noAccount = entry.lines.findIndex((line) => !line.account)
  if (noAccount !== -1) return `Wybierz konto w pozycji ${noAccount + 1}.`
  const noAmount = entry.lines.findIndex((line) => !(line.debit > 0) && !(line.credit > 0))
  if (noAmount !== -1) return `Pozycja ${noAmount + 1} nie ma kwoty.`
  return ''
}

function saveDraft(ctx) {
  const entry = entryFor(ctx)
  let id = entry.id
  if (entry.id === 'new') {
    store.update((d) => {
      id = newEntryId(d)
      d.journalEntries.push({ ...clone(entry), id })
      d.ledger.draft = blankDraft(d)
    })
  }
  audit('Zapisano szkic zapisu księgowego', 'Zapis księgowy', 'Zapisano', { route: `/ksiega/zapis/${id}` })
  ctx.state.showErrors = false
  pendingDialog = { kind: 'draft', id }
  navigate(`/ksiega/zapis/${id}`)
}

function postEntry(ctx) {
  const source = entryFor(ctx)
  let id = source.id
  let number = ''
  store.update((d) => {
    const isNew = source.id === 'new'
    const posted = isNew ? clone(source) : source
    if (isNew) { id = newEntryId(d); posted.id = id }
    number = nextNumber(d, posted.period)
    const currency = d.currencies.find((item) => item.code === posted.currency)
    const rate = currency ? currency.rate : 1
    Object.assign(posted, { status: 'posted', number, postedInApp: true, postingRate: rate })
    posted.lines.forEach((line) => {
      const account = accountByNumber(d, line.account)
      if (!account) return
      const delta = (line.debit - line.credit) * rate
      account.balance = round2(account.balance + (account.side === 'Winien' ? delta : -delta))
    })
    if (isNew) {
      d.journalEntries.push(posted)
      d.ledger.draft = blankDraft(d)
    }
  })
  audit(`Zaksięgowano ${number}`, 'Zapis księgowy', 'Zapisano', { route: `/ksiega/zapis/${id}` })
  toast('Zapis zaksięgowany.', 'success')
  ctx.state.showErrors = false
  pendingDialog = { kind: 'posted', id }
  navigate(`/ksiega/zapis/${id}`)
}

function showPendingDialog(ctx) {
  const entry = entryFor(ctx)
  if (!pendingDialog || !entry || pendingDialog.id !== entry.id) { pendingDialog = null; return }
  const kind = pendingDialog.kind
  pendingDialog = null
  const status = entryStatus(store.get(), entry)
  if (kind === 'posted') {
    openDialog({
      title: 'Zapis zaksięgowany', subtitle: entry.number,
      body: dialogBody(`<div class="fin-info-tile"><b class="num">${fmt.money(status.debit, entry.currency)}</b><small>Winien = Ma, ${fmt.date(entry.postingDate)}</small></div>`),
      footer: '<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button><a class="btn btn-primary" data-primary href="#/ksiega/dziennik">Otwórz dziennik</a>',
    })
    return
  }
  openDialog({
    title: 'Szkic zapisany', subtitle: 'Dokument pozostaje edytowalny',
    body: dialogBody(`<div class="fin-info-tile"><b>Dokument roboczy</b><small>${escapeHtml(kindLabel(entry))}, ${countLabel(entry.lines.length, 'pozycja', 'pozycje', 'pozycji')}</small></div>`),
    footer: '<a class="btn btn-outline" href="#/">Zamknij</a><button class="btn btn-primary" type="button" data-primary data-action="dialog:close">Wróć do zapisu</button>',
  })
}

const entryActions = {
  sort(ctx, event, element) { cycleSort(ctx.state, element.getAttribute('data-key'), null); ctx.refresh() },
  'entry:set'(ctx, event, element) {
    const entry = entryFor(ctx)
    store.update(() => { entry[element.name] = element.value })
    if (element.name === 'description') element.classList.toggle('invalid', Boolean(ctx.state.showErrors) && !element.value.trim())
    if (element.name === 'currency') ctx.refresh()
    else syncEntry(ctx)
  },
  'entry:date'(ctx, event, element) {
    const field = element.getAttribute('data-field')
    const entry = entryFor(ctx)
    openDatePicker(element, entry[field], (date) => {
      const d = store.get()
      if (field === 'postingDate' && !d.periods.some((period) => period.id === date.slice(0, 7))) { toast('Dla tej daty nie ma okresu księgowego.', 'error'); return }
      store.update(() => {
        entry[field] = date
        if (field === 'postingDate') entry.period = date.slice(0, 7)
      })
      ctx.refresh()
    })
  },
  'entry:period'(ctx, event, element) {
    const d = store.get()
    const entry = entryFor(ctx)
    openPeriodPicker(element, entry.period, (period) => {
      store.update((data) => {
        entry.period = period
        if (!entry.postingDate.startsWith(period)) {
          const [year, month] = period.split('-').map(Number)
          const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
          const day = Math.min(Number(entry.postingDate.split('-')[2]), lastDay)
          entry.postingDate = data.today.startsWith(period) ? data.today : `${period}-${String(day).padStart(2, '0')}`
        }
      })
      ctx.refresh()
    }, { allowed: d.periods.map((period) => period.id) })
  },
  'entry:change-period': (ctx) => openChangePeriod(ctx),
  'entry:attach-open': (ctx) => ctx.root.querySelector('[data-attach]').click(),
  'entry:attach'(ctx, event, element) {
    const files = [...(element.files || [])]
    if (!files.length) return
    store.update(() => { files.forEach((file) => entryFor(ctx).attachments.push({ name: file.name, size: file.size })) })
    toast(`Dodano ${countLabel(files.length, 'załącznik', 'załączniki', 'załączników')}.`, 'success')
    ctx.refresh()
  },
  'entry:attach-remove'(ctx, event, element) {
    store.update(() => { entryFor(ctx).attachments.splice(Number(element.getAttribute('data-index')), 1) })
    ctx.refresh()
  },
  'entry:save-draft': (ctx) => saveDraft(ctx),
  'entry:post'(ctx) {
    const d = store.get()
    const entry = entryFor(ctx)
    const status = entryStatus(d, entry)
    const problem = validateEntry(entry)
    if (problem) {
      ctx.state.showErrors = true
      ctx.refresh()
      toast(problem, 'error')
      return
    }
    if (!status.canPost) return
    openDialog({
      title: 'Zaksięguj dokument', subtitle: 'Sprawdź sumy przed zatwierdzeniem',
      body: dialogBody(`
        <div class="fin-info-tile"><b>Winien = Ma</b><small><span class="num">${fmt.money(status.debit, entry.currency)}</span>, ${countLabel(entry.lines.length, 'pozycja', 'pozycje', 'pozycji')}</small></div>
        <div class="fin-info-tile"><b>Okres: ${fmt.periodLower(entry.period)}</b><small>Otwarty okres księgowania</small></div>`),
      footer: dialogFooter({ primary: 'Zaksięguj', primaryAction: 'entry:post-confirm' }),
      actions: { 'entry:post-confirm': (dialogCtx) => { dialogCtx.close(); postEntry(ctx) } },
    })
  },
  'entry:delete'(ctx) {
    const entry = entryFor(ctx)
    openDialog({
      title: 'Usuń szkic', subtitle: entry.description || kindLabel(entry), width: 440,
      body: dialogBody(`<div class="fin-info-tile"><b>Dokument roboczy</b><small>${escapeHtml(kindLabel(entry))}, ${countLabel(entry.lines.length, 'pozycja', 'pozycje', 'pozycji')}</small></div>`),
      footer: dialogFooter({ primary: 'Usuń szkic', primaryAction: 'entry:delete-confirm', destructive: true }),
      actions: {
        'entry:delete-confirm'(dialogCtx) {
          store.update((d) => { d.journalEntries = d.journalEntries.filter((item) => item.id !== entry.id) })
          audit('Usunięto szkic zapisu księgowego', 'Zapis księgowy', 'Zapisano', { route: '/ksiega/dziennik' })
          toast('Szkic usunięty.', 'success')
          dialogCtx.close()
          navigate('/ksiega/nowy-zapis')
        },
      },
    })
  },
  'entry:reverse'(ctx) {
    const source = entryFor(ctx)
    let id = ''
    store.update((d) => {
      id = newEntryId(d)
      const todayPeriod = d.today.slice(0, 7)
      d.journalEntries.push({
        ...blankDraft(d), id, type: 'Korygujący', period: d.periods.some((period) => period.id === todayPeriod) ? todayPeriod : d.selectedPeriod,
        description: `Storno ${source.number}`, reference: source.number, currency: source.currency,
        lines: source.lines.map((line) => ({ ...line, debit: line.credit, credit: line.debit })),
      })
    })
    audit(`Utworzono storno ${source.number}`, 'Zapis księgowy', 'Zapisano', { route: `/ksiega/zapis/${id}` })
    toast(`Utworzono szkic storna ${source.number}.`, 'success')
    navigate(`/ksiega/zapis/${id}`)
  },
  'lines:add'(ctx) {
    const entry = entryFor(ctx)
    const status = entryStatus(store.get(), entry)
    const preset = status.diff > 0 ? { credit: status.diff } : status.diff < 0 ? { debit: -status.diff } : {}
    openLineDialog(ctx, null, preset)
  },
  'lines:template'(ctx, event, element) {
    const d = store.get()
    openPopover({
      anchor: element, align: 'right', width: '18rem',
      body: `<div class="v-ledger vl-pop vl-menu">
        ${d.journalTemplates.map((template) => `<button type="button" data-action="template:apply" data-id="${escapeHtml(template.id)}">${icon('copy')}<span>${escapeHtml(template.name)}</span></button>`).join('')}
        <hr>
        <button type="button" data-action="template:save">${icon('plus')}<span>Zapisz pozycje jako szablon</span></button>
      </div>`,
      actions: {
        'template:apply'(viewCtx, applyEvent, button) {
          const template = store.get().journalTemplates.find((item) => item.id === button.getAttribute('data-id'))
          store.update(() => { entryFor(viewCtx).lines = clone(template.lines) })
          toast(`Wstawiono pozycje z szablonu „${template.name}”.`, 'success')
          viewCtx.refresh()
        },
        'template:save'(viewCtx) {
          closePopover()
          const entry = entryFor(viewCtx)
          openDialog({
            title: 'Zapisz szablon', subtitle: countLabel(entry.lines.length, 'pozycja', 'pozycje', 'pozycji'), width: 440,
            body: dialogBody(`<div class="fin-field"><label>Nazwa szablonu *</label><input class="fin-input native" name="name" value="${escapeHtml(entry.description)}"></div>`),
            footer: dialogFooter({ primary: 'Zapisz szablon', primaryAction: 'template:create' }),
            actions: {
              'template:create'(dialogCtx) {
                const name = readForm(dialogCtx.dialog).name.trim()
                markInvalid(dialogCtx.dialog, 'name', !name)
                if (!name) return
                store.update((data) => {
                  data.journalTemplates.push({ id: `tpl-${data.journalTemplates.length + 1}-${Date.now() % 100000}`, name, lines: entry.lines.map((line) => ({ ...line, debit: 0, credit: 0 })) })
                })
                toast(`Szablon „${name}” zapisany.`, 'success')
                dialogCtx.close()
              },
            },
          })
        },
      },
    })
  },
  'line:account'(ctx, event, element) {
    const index = Number(element.getAttribute('data-index'))
    openAccountCombo(element, entryFor(ctx).lines[index].account, (number) => {
      store.update((d) => {
        entryFor(ctx).lines[index].account = number
        rememberAccount(d, number)
      })
      ctx.refresh()
    })
  },
  'line:set'(ctx, event, element) {
    store.update(() => { entryFor(ctx).lines[Number(element.getAttribute('data-index'))][element.name] = element.value })
  },
  'line:amount'(ctx, event, element) {
    const line = entryFor(ctx).lines[Number(element.getAttribute('data-index'))]
    const side = element.name
    const other = side === 'debit' ? 'credit' : 'debit'
    const value = Math.abs(round2(fmt.parseNumber(element.value)))
    const committed = event.type === 'change'
    store.update(() => {
      line[side] = value
      if (committed && value > 0) line[other] = 0
    })
    if (committed) {
      const row = element.closest('tr')
      element.value = amountValue(value)
      if (value > 0) row.querySelector(`[name="${other}"]`).value = ''
      if (line.debit > 0 || line.credit > 0) row.querySelectorAll('.num.invalid').forEach((input) => input.classList.remove('invalid'))
    }
    syncEntry(ctx)
  },
  'line:fix'(ctx) {
    const entry = entryFor(ctx)
    const status = entryStatus(store.get(), entry)
    if (status.balanced) return
    const target = imbalanceTarget(entry, status)
    const line = entry.lines[target.index]
    openLineDialog(ctx, target.index, { [target.side]: round2((Number(line[target.side]) || 0) + target.missing), requiredSide: target.side })
  },
  'line:menu'(ctx, event, element) {
    const index = Number(element.getAttribute('data-index'))
    menuPopover(element, [
      { label: 'Edytuj pozycję', icon: 'pencil', action: 'line:edit' },
      { label: 'Duplikuj pozycję', icon: 'copy', action: 'line:duplicate' },
      { label: 'Usuń pozycję', icon: 'trash', action: 'line:remove', danger: true },
    ], {
      'line:edit'(viewCtx) { closePopover(); openLineDialog(viewCtx, index) },
      'line:duplicate'(viewCtx) {
        store.update(() => { const lines = entryFor(viewCtx).lines; lines.splice(index + 1, 0, { ...lines[index] }) })
        viewCtx.refresh()
      },
      'line:remove'(viewCtx) {
        store.update(() => { entryFor(viewCtx).lines.splice(index, 1) })
        toast(`Usunięto pozycję ${index + 1}.`)
        viewCtx.refresh()
      },
    })
  },
}

defineView({
  route: '/ksiega/nowy-zapis',
  nav: 'ledger',
  title: 'Nowy zapis księgowy',
  crumb: 'Nowy zapis księgowy',
  render: renderEntry,
  actions: entryActions,
})

defineView({
  route: '/ksiega/zapis/:id',
  nav: 'ledger',
  title: (ctx) => entryTitle(ctx),
  crumb: (ctx) => entryTitle(ctx),
  render: renderEntry,
  mount: (root, ctx) => showPendingDialog(ctx),
  actions: entryActions,
})

function entryTitle(ctx) {
  const id = ctx && ctx.params && ctx.params.id
  const entry = id && store.get().journalEntries.find((item) => item.id === id)
  if (!entry) return 'Zapis księgowy'
  return entry.number || 'Szkic zapisu'
}

/* ── Account balance ────────────────────────────────────────────── */
function periodIndex(period) {
  return Number(period.split('-')[1]) - 1
}

function inAppLines(d, account, predicate) {
  const totals = { debit: 0, credit: 0 }
  d.journalEntries.filter((entry) => entry.status === 'posted' && entry.postedInApp && predicate(periodIndex(entry.period))).forEach((entry) => {
    const currency = d.currencies.find((item) => item.code === entry.currency)
    const rate = typeof entry.postingRate === 'number' ? entry.postingRate : (currency ? currency.rate : 1)
    entry.lines.filter((line) => line.account === account.number).forEach((line) => {
      totals.debit += line.debit * rate
      totals.credit += line.credit * rate
    })
  })
  return totals
}

function natural(account, totals) {
  return account.side === 'Winien' ? totals.debit - totals.credit : totals.credit - totals.debit
}

/* Month-end balances before anything posted in the prototype: fixture series, or a synthetic curve ending at the fixture balance. */
function fixtureBalance(d, account, index) {
  if (index < 0) return 0
  const capped = Math.min(index, FIXTURE_LAST_INDEX)
  const fixtureNow = account.balance - natural(account, inAppLines(d, account, () => true))
  if (capped === FIXTURE_LAST_INDEX) return fixtureNow
  const override = MONTH_END_OVERRIDE[account.number] && MONTH_END_OVERRIDE[account.number][capped]
  if (override !== undefined) return override
  const series = d.accountBalanceSeries[account.number]
  if (series) return series[capped] * 1000
  return Math.round((fixtureNow * SERIES_SHAPE[capped]) / SERIES_SHAPE[FIXTURE_LAST_INDEX] / 100) * 100
}

function balanceNumbers(d, account, period) {
  const index = periodIndex(period)
  const balanceAt = (at) => fixtureBalance(d, account, at) + natural(account, inAppLines(d, account, (entryIndex) => entryIndex <= at))
  const fixtureNow = fixtureBalance(d, account, index)
  const fixtureDelta = fixtureNow - fixtureBalance(d, account, index - 1)
  const ytd = inAppLines(d, account, (entryIndex) => entryIndex <= index)
  const month = inAppLines(d, account, (entryIndex) => entryIndex === index)
  const major = Math.round(Math.abs(fixtureNow) * TURNOVER_RATIO)
  const minor = major - Math.abs(fixtureNow)
  const out = Math.round(Math.abs(fixtureDelta) * OUTFLOW_RATIO)
  const into = fixtureDelta + out
  const winien = account.side === 'Winien'
  return {
    index,
    balance: balanceAt(index),
    opening: balanceAt(index - 1),
    turnoverDebit: (winien ? major : minor) + ytd.debit,
    turnoverCredit: (winien ? minor : major) + ytd.credit,
    monthDebit: (winien ? into : out) + month.debit,
    monthCredit: (winien ? out : into) + month.credit,
    series: Array.from({ length: index + 1 }, (_, at) => balanceAt(at)),
  }
}

function lineChartHtml(series, highlight) {
  const values = series.map((value) => value / 1000)
  const max = Math.max(...values, 0)
  const magnitude = max > 0 ? 10 ** Math.floor(Math.log10(max)) : 1
  const top = max > 0 ? Math.ceil(max / magnitude) * magnitude : 1
  const step = 80
  const width = values.length * step
  const points = values.map((value, index) => [step / 2 + index * step, Math.round((144 - (Math.max(value, 0) / top) * 141) * 10) / 10])
  const path = points.map(([x, y], index) => `${index ? 'L' : 'M'}${x} ${y}`).join(' ')
  const last = points[points.length - 1]
  const tick = (ratio) => { const value = top * ratio; return fmt.number(value, Number.isInteger(value) ? 0 : 2) }
  return `
    <div class="fin-bars vl-chart" role="img" aria-label="Saldo po miesiącach, kwoty w tys. zł">
      <div class="y">${[1, 0.75, 0.5, 0.25, 0].map((ratio) => `<span>${tick(ratio)}</span>`).join('')}</div>
      <div class="fin-line">
        <svg viewBox="0 0 ${width} 144" preserveAspectRatio="none" aria-hidden="true">
          <rect class="band" x="${highlight * step}" y="0" width="${step}" height="144"/>
          ${[0.5, 36.5, 72.5, 108.5, 143.5].map((y) => `<line class="grid" x1="0" y1="${y}" x2="${width}" y2="${y}"/>`).join('')}
          <path class="area" d="${path} L${last[0]} 144 L${points[0][0]} 144 Z"/>
          <path class="path" d="${path}"/>
          ${points.map(([x, y]) => `<circle class="pt" cx="${x}" cy="${y}" r="2.5"/>`).join('')}
        </svg>
      </div>
      <div class="x">${values.map((value, index) => `<span class="${index === highlight ? 'on' : ''}">${fmt.monthShort(index)}</span>`).join('')}</div>
    </div>
    <div class="fin-legend"><span><i class="b"></i> Saldo</span><span>Kwoty w tys. zł</span></div>`
}

function accountOperations(d, account, period) {
  const operations = []
  if (d.bankAccounts.some((bank) => bank.id === account.number)) {
    d.accountOperations.filter((operation) => operation.date.startsWith(period)).forEach((operation) => {
      operations.push({ title: operation.title, ref: operation.ref, amount: operation.amount, date: operation.date, route: operation.route, order: 0 })
    })
  }
  d.journalEntries.filter((entry) => entry.status === 'posted' && entry.period === period).forEach((entry, entryIndex) => {
    entry.lines.filter((line) => line.account === account.number).forEach((line) => {
      operations.push({ title: entry.description, ref: entry.number, amount: natural(account, line), date: entry.postingDate, route: `/ksiega/zapis/${entry.id}`, order: entry.postedInApp ? 2 + entryIndex : 1 })
    })
  })
  return operations.sort((a, b) => b.date.localeCompare(a.date) || b.order - a.order)
}

function operationRows(d, account, period) {
  return accountOperations(d, account, period).map((operation) => [operation.date, operation.title, operation.ref, operation.amount])
}

function renderBalance(ctx) {
  ensureLedger()
  keepScroll(ctx)
  const d = store.get()
  const account = accountByNumber(d, ctx.params.account)
  if (!account) {
    return `
      <div class="v-ledger vl-balance">
        <div class="fin-head"><div class="fin-head-text"><div><h1>Saldo konta</h1></div></div><div class="fin-head-actions"><a class="btn btn-primary" href="#/ksiega">Plan kont</a></div></div>
        <div class="fin-empty">Nie znaleziono konta ${escapeHtml(ctx.params.account || '')}</div>
      </div>`
  }
  const period = d.selectedPeriod
  const numbers = balanceNumbers(d, account, period)
  const bank = d.bankAccounts.find((item) => item.id === account.number)
  const [year, month] = period.split('-').map(Number)
  const lastDay = `${period}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')}`
  const asOf = d.today.startsWith(period) ? d.today : lastDay
  const delta = numbers.balance - numbers.opening
  const operations = accountOperations(d, account, period)
  const noun = bank ? 'rachunku' : 'konta'
  return `
    <div class="v-ledger vl-balance">
      <div class="fin-head">
        <div class="fin-head-text"><div><h1>Saldo konta</h1><p>${escapeHtml(account.number)} ${escapeHtml(account.name)}${bank ? ` ${escapeHtml(bank.currency)}` : ''}</p></div></div>
        <div class="fin-head-actions">
          ${periodButton(period)}
          <button class="btn btn-primary" type="button" data-action="balance:export">Eksportuj historię</button>
        </div>
      </div>
      <section class="fin-hero">
        ${heroWave()}
        <div class="fin-hero-main">
          <div class="fin-hero-label">Saldo ${noun} <small>${fmt.dateShortYear(asOf)}</small></div>
          <div class="fin-hero-value num">${fmt.zl(numbers.balance)}</div>
          <div class="fin-hero-delta"><b class="num">${delta === 0 ? fmt.zl(0) : fmt.zl(delta, { sign: true })}</b> ${escapeHtml(monthLocative(period))}</div>
          <div class="fin-hero-stats">
            <div class="fin-stat"><span class="l">Obroty Winien</span><span class="v num">${fmt.zl(numbers.turnoverDebit)}</span></div>
            <div class="fin-stat"><span class="l">Obroty Ma</span><span class="v num">${fmt.zl(numbers.turnoverCredit)}</span></div>
            ${bank ? `<div class="fin-stat"><span class="l">Waluta rachunku</span><span class="v">${escapeHtml(bank.currency)}</span></div>` : `<div class="fin-stat"><span class="l">Strona salda</span><span class="v">${escapeHtml(account.side)}</span></div>`}
          </div>
        </div>
        <aside class="fin-hero-aside">
          <h2>${bank ? 'Rachunek' : 'Konto'} ${escapeHtml(account.number)}</h2>
          ${bank ? `<a class="fin-todo" href="#/bank">${icon('landmark', 't-icon')}<span class="tx">Uzgodnij operacje</span>${icon('chevron-right', 'trail')}</a>` : ''}
          <a class="fin-todo" href="#/ksiega/dziennik">${icon('history', 't-icon')}<span class="tx">Historia zapisów</span>${icon('chevron-right', 'trail')}</a>
          <button class="fin-todo" type="button" data-action="balance:edit">${icon('pencil', 't-icon')}<span class="tx">Edytuj konto</span>${icon('chevron-right', 'trail')}</button>
        </aside>
      </section>
      <div class="fin-grid-main-aside">
        <div>
          <div class="fin-chart-head">
            <h2>Saldo ${noun} w czasie</h2>
            <button class="fin-select vl-range" type="button" data-action="period:open"><span>${year} do ${escapeHtml(genitive(period))}</span>${icon('chevron-down')}</button>
          </div>
          <div class="fin-stats vl-stats">
            <div class="fin-stat"><span class="l">Saldo na 1 ${escapeHtml(genitive(period))}</span><span class="v num">${fmt.zl(numbers.opening)}</span></div>
            <div class="fin-stat"><span class="l">${bank ? 'Wpływy' : 'Winien'} ${escapeHtml(monthLocative(period))}</span><span class="v num">${fmt.zl(numbers.monthDebit)}</span></div>
            <div class="fin-stat"><span class="l">${bank ? 'Wypływy' : 'Ma'} ${escapeHtml(monthLocative(period))}</span><span class="v num accent">${fmt.zl(numbers.monthCredit)}</span></div>
          </div>
          ${lineChartHtml(numbers.series, numbers.index)}
        </div>
        <aside class="fin-rail">
          <h2>Ostatnie operacje</h2>
          ${operations.length ? `<div class="fin-list">${operations.map((operation) => `<div><div><a class="t link" href="#${operation.route}">${escapeHtml(operation.title)}</a><div class="s">${escapeHtml(operation.ref)}</div></div><div class="r"><b class="num">${fmt.zl(operation.amount, { sign: true })}</b><small>${fmt.dateShort(operation.date)}</small></div></div>`).join('')}</div>` : `<div class="fin-empty">Brak operacji ${escapeHtml(monthLocative(period))}</div>`}
        </aside>
      </div>
    </div>`
}

defineView({
  route: '/ksiega/saldo/:account',
  nav: 'ledger',
  title: 'Saldo konta',
  crumb: 'Saldo konta',
  render: renderBalance,
  actions: {
    'period:open'(ctx, event, element) {
      const d = store.get()
      openPeriodPicker(element, d.selectedPeriod, (period) => {
        store.update((data) => { data.selectedPeriod = period })
        ctx.refresh()
      }, { allowed: d.periods.map((period) => period.id).concat(Array.from({ length: 9 }, (_, index) => `2026-${String(index + 1).padStart(2, '0')}`)) })
    },
    'balance:edit': (ctx) => openAccountEdit(ctx.params.account),
    'balance:export'(ctx) {
      const d = store.get()
      const account = accountByNumber(d, ctx.params.account)
      const period = d.selectedPeriod
      const months = Array.from({ length: periodIndex(period) + 1 }, (_, index) => `${period.split('-')[0]}-${String(index + 1).padStart(2, '0')}`)
      openExportDialog({
        title: 'Eksport historii', subtitle: `${account.number} ${account.name}`,
        scopes: [
          { value: 'period', label: fmt.period(period), rows: () => operationRows(d, account, period) },
          { value: 'ytd', label: `${period.split('-')[0]} do ${genitive(period)}`, rows: () => months.flatMap((month) => operationRows(d, account, month)) },
        ],
        header: ['Data', 'Operacja', 'Dokument', 'Kwota PLN'],
        fileBase: `historia-${account.number}`, noun: ['operacja', 'operacje', 'operacji'],
        auditObject: 'Saldo konta', auditEvent: `Wyeksportowano historię konta ${account.number}`, route: `/ksiega/saldo/${account.number}`,
      })
    },
  },
})

/* ── Audit log ──────────────────────────────────────────────────── */
function auditState(ctx) {
  const state = ctx.state
  state.tab ??= 'all'
  state.q ??= ''
  state.sort ??= { key: 'time', dir: -1 }
  state.collapsed ??= {}
  state.selected ??= {}
  state.filters ??= { user: '', object: '' }
  state.range ??= { from: '', to: '' }
  return state
}

function isApproval(item) {
  return item.result === 'Zatwierdzono' || /akcept/i.test(item.event)
}

function visibleEvents(ctx) {
  const state = auditState(ctx)
  const query = state.q.trim().toLowerCase()
  return store.get().auditLog.filter((item) => {
    if (state.tab === 'approvals' && !isApproval(item)) return false
    if (state.tab === 'changes' && isApproval(item)) return false
    if (state.filters.user && item.user !== state.filters.user) return false
    if (state.filters.object && item.object !== state.filters.object) return false
    if (state.range.from && item.date < state.range.from) return false
    if (state.range.to && item.date > state.range.to) return false
    if (query && !`${item.event} ${item.user} ${item.object} ${item.result}`.toLowerCase().includes(query)) return false
    return true
  })
}

function auditTableHtml(ctx) {
  const state = auditState(ctx)
  const rows = visibleEvents(ctx)
  const dates = [...new Set(rows.map((row) => row.date))].sort().reverse()
  const sorter = compareBy(state.sort.key, state.sort.dir)
  const allSelected = rows.length > 0 && rows.every((row) => state.selected[row.id])
  const filtered = state.tab !== 'all' || state.q.trim() || state.filters.user || state.filters.object || state.range.from || state.range.to
  const body = dates.map((date) => {
    const members = rows.filter((row) => row.date === date).sort(sorter)
    const collapsed = Boolean(state.collapsed[date])
    const head = `
      <tr class="group">
        <td class="cb" colspan="2"><button class="caret ${collapsed ? 'is-collapsed' : ''}" type="button" data-action="group:toggle" data-group="${date}" aria-expanded="${!collapsed}">${icon('caret-down')}${fmt.date(date)}</button></td>
        <td class="count val" colspan="5">${countLabel(members.length, 'zdarzenie', 'zdarzenia', 'zdarzeń')}</td>
      </tr>`
    if (collapsed) return head
    return head + members.map((row) => `
      <tr>
        <td class="cb"><input type="checkbox" class="fin-check native" aria-label="Zaznacz zdarzenie" data-change="select:row" data-id="${escapeHtml(row.id)}" ${state.selected[row.id] ? 'checked' : ''}></td>
        <td class="name"><a class="u" href="#/ksiega/dziennik" data-action="event:open" data-id="${escapeHtml(row.id)}">${escapeHtml(row.event)}</a></td>
        <td class="val num">${escapeHtml(row.time)}</td>
        <td class="c3">${escapeHtml(row.user)}</td>
        <td class="c4">${escapeHtml(row.object)}</td>
        <td class="c5">${pill(row.result, 'ok', 'circle-check-solid')}</td>
        <td class="act"><button class="btn btn-outline btn-icon-only" type="button" aria-label="Szczegóły zdarzenia" data-action="event:open" data-id="${escapeHtml(row.id)}">${icon('eye')}</button></td>
      </tr>`).join('')
  }).join('')
  return `
    <table class="fin-table">
      <thead><tr>
        <th class="cb"><input type="checkbox" class="fin-check native" aria-label="Zaznacz wszystkie" data-change="select:all" ${allSelected ? 'checked' : ''}></th>
        <th>${sortButton('Zdarzenie', 'event', state.sort)}</th>
        <th class="val">${sortButton('Godzina', 'time', state.sort)}</th>
        <th class="c3">${sortButton('Użytkownik', 'user', state.sort)}</th>
        <th class="c4">${sortButton('Obiekt', 'object', state.sort)}</th>
        <th class="c5">${sortButton('Wynik', 'result', state.sort)}</th>
        <th class="act"></th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>
    ${rows.length ? '' : '<div class="fin-empty">Brak zdarzeń dla wybranych kryteriów</div>'}
    <div class="fin-table-foot">
      <span>Wyświetlono ${countLabel(rows.length, 'zdarzenie', 'zdarzenia', 'zdarzeń')}</span>
      ${filtered ? '<button class="vl-link" type="button" data-action="filters:clear">Wyczyść filtry</button>' : '<span>Wszystkie wyniki</span>'}
      <button class="btn btn-outline" type="button" data-action="selection:menu">Zaznaczone rekordy${selectedCount(state) ? ` <span class="fin-count">${selectedCount(state)}</span>` : ''}</button>
    </div>`
}

function rangeLabel(from, to) {
  if (!from || !to) return ''
  if (from === to) return fmt.date(from)
  const [fromYear, fromMonth, fromDay] = from.split('-').map(Number)
  const [toYear, toMonth] = to.split('-').map(Number)
  return fromYear === toYear && fromMonth === toMonth ? `${fromDay}–${fmt.date(to)}` : `${fmt.date(from)} – ${fmt.date(to)}`
}

function eventRows(events) {
  return events.map((item) => [item.date, item.time, item.event, item.user, item.object, item.result])
}

function renderAudit(ctx) {
  ensureLedger()
  keepScroll(ctx)
  const state = auditState(ctx)
  const tabs = [['all', 'Wszystkie'], ['changes', 'Zmiany'], ['approvals', 'Akceptacje']]
  const filterCount = activeFilterCount(state.filters)
  const rangeActive = state.range.from || state.range.to
  return `
    <div class="v-ledger vl-registry fin-stack">
      <div class="fin-head">
        <div class="fin-head-text"><span class="fin-head-icon" aria-hidden="true">${icon('notebook-text')}</span><div><h1>Dziennik audytu</h1></div></div>
        <div class="fin-head-actions">
          <button class="btn btn-outline" type="button" data-action="audit:export">${icon('upload')} Eksportuj log</button>
          <button class="btn btn-primary" type="button" data-action="range:open">${icon(rangeActive ? 'calendar' : 'plus')} ${rangeActive ? escapeHtml(rangeLabel(state.range.from || state.range.to, state.range.to || state.range.from)) : 'Zakres dat'}</button>
        </div>
      </div>
      <div class="fin-toolbar">
        <div class="fin-tabs" role="tablist">
          ${tabs.map(([value, label]) => `<button type="button" role="tab" aria-selected="${state.tab === value}" data-action="tab" data-tab="${value}">${label}</button>`).join('')}
        </div>
        <div class="fin-toolbar-right">
          <label class="fin-search w"><span>${icon('search')}</span><input class="plain-input" type="search" placeholder="Szukaj zdarzenia" aria-label="Szukaj zdarzenia" data-search data-change="search" data-live value="${escapeHtml(state.q)}"><kbd>⌘1</kbd></label>
          <button class="btn btn-outline" type="button" data-action="filters:open">${icon('list-filter')} Filtry${filterCount ? ` <span class="fin-count">${filterCount}</span>` : ''}</button>
        </div>
      </div>
      <div class="reg-table" data-slot="table">${auditTableHtml(ctx)}</div>
    </div>`
}

function openEventDialog(id) {
  const item = store.get().auditLog.find((entry) => entry.id === id)
  if (!item) return
  openDialog({
    title: 'Szczegóły zdarzenia', subtitle: item.event, width: 600,
    body: dialogBody(`
      <div class="reg-detail">
        <div><span class="l">Data i godzina</span><span class="v num">${fmt.date(item.date)}, ${escapeHtml(item.time)}</span></div>
        <div><span class="l">Użytkownik</span><span class="v">${escapeHtml(item.user)}</span></div>
        <div><span class="l">Obiekt</span><span class="v">${escapeHtml(item.object)}</span></div>
        <div><span class="l">Wynik</span><span class="v">${escapeHtml(item.result)}</span></div>
      </div>`),
    footer: `<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button>${item.route && item.route !== '/ksiega/dziennik' ? `<a class="btn btn-primary" data-primary href="#${escapeHtml(item.route)}">Otwórz dokument</a>` : ''}`,
  })
}

defineView({
  route: '/ksiega/dziennik',
  nav: 'ledger',
  title: 'Dziennik audytu',
  crumb: 'Dziennik audytu',
  render: renderAudit,
  actions: {
    tab(ctx, event, element) { ctx.state.tab = element.getAttribute('data-tab'); ctx.refresh() },
    sort(ctx, event, element) { cycleSort(ctx.state, element.getAttribute('data-key'), { key: 'time', dir: -1 }); refreshTable(ctx, auditTableHtml) },
    search(ctx, event, element) { ctx.state.q = element.value; refreshTable(ctx, auditTableHtml) },
    'group:toggle'(ctx, event, element) {
      const group = element.getAttribute('data-group')
      ctx.state.collapsed[group] = !ctx.state.collapsed[group]
      refreshTable(ctx, auditTableHtml)
    },
    'select:row'(ctx, event, element) { ctx.state.selected[element.getAttribute('data-id')] = element.checked; refreshTable(ctx, auditTableHtml) },
    'select:all'(ctx, event, element) {
      visibleEvents(ctx).forEach((row) => { ctx.state.selected[row.id] = element.checked })
      refreshTable(ctx, auditTableHtml)
    },
    'filters:clear'(ctx) { Object.assign(ctx.state, { tab: 'all', q: '', filters: { user: '', object: '' }, range: { from: '', to: '' } }); ctx.refresh() },
    'filters:open'(ctx, event, element) {
      const log = store.get().auditLog
      const unique = (key) => [...new Set(log.map((item) => item[key]))].sort((a, b) => a.localeCompare(b, 'pl'))
      openPopover({
        anchor: element, align: 'right', width: '18rem',
        body: `<div class="v-ledger vl-filters">
          <div class="fin-field"><label>Użytkownik</label>${selectHtml({ name: 'user', options: [['', 'Wszyscy'], ...unique('user')], value: ctx.state.filters.user })}</div>
          <div class="fin-field"><label>Obiekt</label>${selectHtml({ name: 'object', options: [['', 'Wszystkie'], ...unique('object')], value: ctx.state.filters.object })}</div>
          <div class="fin-row"><button class="btn btn-outline" type="button" data-action="filters:reset">Wyczyść</button><button class="btn btn-primary" type="button" data-action="filters:apply">Zastosuj</button></div>
        </div>`,
        actions: {
          'filters:apply'(viewCtx, applyEvent, button) { viewCtx.state.filters = readForm(button.closest('.vl-filters')); viewCtx.refresh() },
          'filters:reset'(viewCtx) { viewCtx.state.filters = { user: '', object: '' }; viewCtx.refresh() },
        },
      })
    },
    'range:open'(ctx, event, element) {
      const dates = [...new Set(store.get().auditLog.map((item) => item.date))].sort()
      const options = dates.map((date) => [date, fmt.date(date)])
      openPopover({
        anchor: element, align: 'right', width: '18rem',
        body: `<div class="v-ledger vl-filters">
          <div class="fin-field"><label>Od</label>${selectHtml({ name: 'from', options, value: ctx.state.range.from || dates[0] })}</div>
          <div class="fin-field"><label>Do</label>${selectHtml({ name: 'to', options, value: ctx.state.range.to || dates[dates.length - 1] })}</div>
          <div class="fin-row"><button class="btn btn-outline" type="button" data-action="range:reset">Wyczyść</button><button class="btn btn-primary" type="button" data-action="range:apply">Zastosuj</button></div>
        </div>`,
        actions: {
          'range:apply'(viewCtx, applyEvent, button) {
            const form = readForm(button.closest('.vl-filters'))
            viewCtx.state.range = form.from <= form.to ? form : { from: form.to, to: form.from }
            viewCtx.refresh()
          },
          'range:reset'(viewCtx) { viewCtx.state.range = { from: '', to: '' }; viewCtx.refresh() },
        },
      })
    },
    'selection:menu'(ctx, event, element) {
      const chosen = store.get().auditLog.filter((item) => ctx.state.selected[item.id])
      if (!chosen.length) { toast('Zaznacz co najmniej jedno zdarzenie.'); return }
      menuPopover(element, [
        { label: 'Eksportuj do CSV', icon: 'download', action: 'selection:export' },
        { label: 'Odznacz wszystkie', icon: 'x', action: 'selection:clear' },
      ], {
        'selection:export'() {
          downloadCsv(`dziennik-audytu-${store.get().today}.csv`, [['Data', 'Godzina', 'Zdarzenie', 'Użytkownik', 'Obiekt', 'Wynik'], ...eventRows(chosen)])
          closePopover()
          toast(`Wyeksportowano ${countLabel(chosen.length, 'zdarzenie', 'zdarzenia', 'zdarzeń')}.`, 'success')
        },
        'selection:clear'(viewCtx) { viewCtx.state.selected = {}; viewCtx.refresh() },
      })
    },
    'event:open': (ctx, event, element) => openEventDialog(element.getAttribute('data-id')),
    'audit:export'(ctx) {
      const current = visibleEvents(ctx)
      const chosen = store.get().auditLog.filter((item) => ctx.state.selected[item.id])
      const dates = current.map((item) => item.date).sort()
      const scopes = [
        { value: 'current', label: 'Bieżące wyniki', rows: () => eventRows(visibleEvents(ctx)) },
        { value: 'all', label: 'Pełny dziennik', rows: () => eventRows(store.get().auditLog) },
      ]
      if (chosen.length) scopes.push({ value: 'selected', label: 'Zaznaczone rekordy', rows: () => eventRows(chosen) })
      openExportDialog({
        title: 'Eksport dziennika',
        subtitle: [countLabel(current.length, 'zdarzenie', 'zdarzenia', 'zdarzeń'), rangeLabel(dates[0], dates[dates.length - 1])].filter(Boolean).join(', '),
        scopes,
        header: ['Data', 'Godzina', 'Zdarzenie', 'Użytkownik', 'Obiekt', 'Wynik'],
        fileBase: 'dziennik-audytu', noun: ['zdarzenie', 'zdarzenia', 'zdarzeń'],
        auditObject: 'Dziennik audytu', auditEvent: 'Wyeksportowano dziennik audytu', route: '/ksiega/dziennik',
      })
    },
  },
})

/* Cmd or Ctrl with 1 focuses the search field of the registry views. */
document.addEventListener('keydown', (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.key !== '1') return
  const search = document.querySelector('#view-root .v-ledger [data-search]')
  if (!search) return
  event.preventDefault()
  search.focus()
  search.select()
})
