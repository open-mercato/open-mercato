/* Reports, taxes and currencies: financial statements, tax codes, VAT report, currencies and rates. */
import { audit, closePopover, defineView, dialogFooter, escapeHtml, fmt, icon, nextId, openDialog, openPopover, pill, selectHtml, store, toast } from '../core.js'
import { barsHtml, genitive, heroWave, monthLocative, openPeriodPicker, periodButton } from './dashboard.js'

/* ── Shared helpers ─────────────────────────────────────────────── */
const DATA_MONTHS = 9
const ALLOWED_PERIODS = Array.from({ length: DATA_MONTHS }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`)
const VAT_CORRECTIONS = [400, 0, 900, 0, 650, 300, 0, 1100, 1200]
const EUROPEAN = ['PLN', 'EUR', 'GBP', 'CHF', 'SEK', 'NOK', 'DKK', 'HUF', 'RON', 'BGN', 'ISK']
const MANUAL_GROUP = 'Kursy ręczne'

/* Data this family needs on top of data.js; idempotent, so it is restored after "reset data". */
function ensureSeed() {
  const d = store.get()
  if (d.vatCorrections && d.currencies.every((currency) => currency.baseGroup)) return
  store.update((draft) => {
    draft.vatCorrections ??= [...VAT_CORRECTIONS]
    draft.currencies.forEach((currency) => {
      currency.baseGroup ??= currency.group === MANUAL_GROUP ? (EUROPEAN.includes(currency.code) ? 'Waluty europejskie' : 'Waluty pozostałe') : currency.group
    })
  })
}

function monthIndex(period) {
  return Math.min(Number(period.split('-')[1]) - 1, DATA_MONTHS - 1)
}

function sumTo(series, index) {
  return series.slice(0, index + 1).reduce((total, value) => total + value, 0)
}

function plural(count, forms) {
  const mod10 = count % 10
  const mod100 = count % 100
  if (count === 1) return forms[0]
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return forms[1]
  return forms[2]
}

function keepScroll(ctx) {
  ctx.keepScroll = Boolean(ctx.state.visited)
  ctx.state.visited = true
}

function pickPeriod(ctx, element) {
  openPeriodPicker(element, ctx.data.selectedPeriod, (period) => {
    store.update((d) => { d.selectedPeriod = period })
    ctx.refresh()
  }, { allowed: ALLOWED_PERIODS })
}

function scopeDialog(root) {
  root.querySelector('.fin-modal')?.classList.add('v-reports')
}

function rangeButton(period) {
  return `<button class="fin-select range" type="button" data-action="period:open"><span>2026 do ${escapeHtml(genitive(period))}</span>${icon('chevron-down')}</button>`
}

function field(label, control, required = true) {
  return `<div class="fin-field"><label>${escapeHtml(label)}${required ? ' <span class="req">*</span>' : ''}</label>${control}</div>`
}

function markInvalid(dialog, model, message) {
  const input = dialog.querySelector(`[data-model="${model}"]`)
  dialog.querySelectorAll('.invalid').forEach((element) => element.classList.remove('invalid'))
  if (input) {
    input.classList.add('invalid')
    input.focus()
  }
  toast(message, 'error')
}

/* ── Report generation and export (shared by /raporty and /podatki/vat) ── */
const REPORT_TYPES = [
  { name: 'Bilans', scope: 'Aktywa i pasywa', formats: ['PDF', 'XLSX'] },
  { name: 'Rachunek wyników', scope: 'Przychody i koszty', formats: ['PDF', 'XLSX'] },
  { name: 'Przepływy pieniężne', scope: 'Działalność operacyjna', formats: ['PDF', 'XLSX'] },
  { name: 'Obroty i salda', scope: 'Konta księgi głównej', formats: ['XLSX', 'PDF'] },
  { name: 'JPK_V7', scope: 'Ewidencja i deklaracja VAT', formats: ['XML', 'PDF'] },
]
const FORMAT_NOTES = { PDF: 'Układ do przeglądu i wydruku', XLSX: 'Dane do analizy', XML: 'Plik do wysyłki' }

function reportType(name) {
  return REPORT_TYPES.find((type) => type.name === name) || REPORT_TYPES[1]
}

function periodChoices(period) {
  const index = monthIndex(period)
  const month = fmt.period(period)
  const choices = []
  if (index > 0) choices.push({ id: 'ytd', text: `Styczeń–${fmt.periodLower(period)}`, label: `sty–${fmt.monthShort(index)} 2026`, lower: `styczeń–${fmt.periodLower(period)}` })
  choices.push({ id: 'month', text: month, label: `${fmt.monthShort(index)} 2026`, lower: fmt.periodLower(period) })
  return choices
}

function formatOptionsHtml(type, selected) {
  return type.formats.map((format) => `<option value="${format}"${format === selected ? ' selected' : ''}>${format}</option>`).join('')
}

function saveReport(d, report) {
  const existing = d.reports.findIndex((item) => item.name === report.name && item.format === report.format && item.label === report.label)
  if (existing !== -1) {
    const [found] = d.reports.splice(existing, 1)
    report.id = found.id
  }
  d.reports.unshift(report)
}

function openGenerate(ctx, presetName) {
  const period = ctx.data.selectedPeriod
  const choices = periodChoices(period)
  const preset = reportType(presetName)
  const monthly = preset.name === 'JPK_V7' ? 'month' : choices[0].id
  openDialog({
    title: 'Generuj raport',
    subtitle: 'Sprawozdania finansowe',
    width: 600,
    body: `
      ${field('Raport', selectHtml({ model: 'name', options: REPORT_TYPES.map((type) => type.name), value: preset.name }))}
      ${field('Okres', selectHtml({ model: 'range', options: choices.map((choice) => [choice.id, choice.text]), value: monthly }))}
      ${field('Format', `<select class="fin-select native" data-model="format">${formatOptionsHtml(preset, preset.formats[0])}</select>`)}`,
    footer: dialogFooter({ primary: 'Generuj raport', primaryAction: 'report:generate-confirm' }),
    mount(root, dialogCtx) {
      scopeDialog(root)
      const nameSelect = root.querySelector('[data-model="name"]')
      const formatSelect = root.querySelector('[data-model="format"]')
      nameSelect.addEventListener('change', () => {
        const type = reportType(nameSelect.value)
        formatSelect.innerHTML = formatOptionsHtml(type, type.formats[0])
        dialogCtx.dialogState.form.format = type.formats[0]
      })
    },
    actions: {
      'report:generate-confirm'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const type = reportType(form.name)
        const choice = choices.find((item) => item.id === form.range) || choices[0]
        const report = { id: nextId('RG'), name: type.name, scope: type.scope, format: form.format, date: store.get().today, label: choice.label, periodText: choice.lower }
        store.update((d) => { saveReport(d, report) })
        audit(`Wygenerowano raport ${type.name}, ${choice.lower}`, 'Sprawozdania finansowe', 'Zapisano', { route: '/raporty' })
        dialogCtx.close()
        dialogCtx.refresh()
        toast(`Raport ${type.name} dodany do zestawień.`, 'success')
        openExport(dialogCtx, report.id)
      },
    },
  })
}

function exportOption(format, selected) {
  return `<button class="fin-option${selected ? ' selected' : ''}" type="button" role="radio" aria-checked="${selected}" data-action="export:format" data-format="${format}"><span class="fin-radio" aria-checked="${selected}"></span><span class="o"><span class="o-t">${format}</span><span class="o-s">${FORMAT_NOTES[format]}</span></span></button>`
}

function openExport(ctx, reportId) {
  const report = store.get().reports.find((item) => item.id === reportId)
  if (!report) return
  const type = reportType(report.name)
  const formats = type.formats.includes(report.format) ? type.formats : [report.format, ...type.formats]
  const periodText = report.periodText || fmt.periodLower(report.date.slice(0, 7))
  let selected = report.format
  openDialog({
    title: 'Eksportuj raport',
    subtitle: `${report.name} / ${periodText}`,
    body: `<div class="export-options" role="radiogroup" aria-label="Format eksportu">${formats.map((format) => exportOption(format, format === selected)).join('')}</div>`,
    footer: dialogFooter({ primary: 'Przygotuj raport', primaryAction: 'export:confirm' }),
    mount: scopeDialog,
    actions: {
      'export:format'(dialogCtx, event, element) {
        selected = element.getAttribute('data-format')
        dialogCtx.dialog.querySelectorAll('.fin-option').forEach((option) => {
          const active = option === element
          option.classList.toggle('selected', active)
          option.setAttribute('aria-checked', String(active))
          option.querySelector('.fin-radio').setAttribute('aria-checked', String(active))
        })
      },
      'export:confirm'(dialogCtx) {
        const exported = { id: nextId('RG'), name: report.name, scope: report.scope, format: selected, date: store.get().today, label: report.label, periodText }
        store.update((d) => { saveReport(d, exported) })
        audit(`Wyeksportowano raport ${report.name}, ${selected}`, 'Sprawozdania finansowe', 'Zapisano', { route: '/raporty' })
        dialogCtx.close()
        dialogCtx.refresh()
        toast(`Raport przygotowany: ${report.name}, ${selected}.`, 'success')
      },
    },
  })
}

/* ── /raporty ───────────────────────────────────────────────────── */
const EQUITY_BASE = 2029440
const REPORT_TILES = [['Bilans', 'file-text'], ['Rachunek wyników', 'wallet-cards'], ['Przepływy pieniężne', 'landmark']]

defineView({
  route: '/raporty',
  nav: 'reports',
  title: 'Sprawozdania finansowe',
  crumb: 'Sprawozdania finansowe',
  render(ctx) {
    ensureSeed()
    keepScroll(ctx)
    const d = ctx.data
    const period = d.selectedPeriod
    const index = monthIndex(period)
    const revenue = d.revenueCost.revenue
    const cost = d.revenueCost.cost
    const revenueYtd = Math.round(sumTo(revenue, index) * 1000)
    const costYtd = Math.round(sumTo(cost, index) * 1000)
    const net = revenueYtd - costYtd
    const margin = revenueYtd ? (net / revenueYtd) * 100 : 0
    const monthRevenue = Math.round(revenue[index] * 1000)
    const monthCost = Math.round(cost[index] * 1000)
    const range = index === 0 ? 'styczeń 2026' : `styczeń do ${genitive(period)} 2026`
    return `
      <div class="v-reports fin-stack">
        <div class="fin-head">
          <div class="fin-head-text"><div><h1>Sprawozdania finansowe</h1></div></div>
          <div class="fin-head-actions">
            ${periodButton(period)}
            <button class="btn btn-primary" type="button" data-action="report:generate">Generuj raport</button>
          </div>
        </div>
        <section class="fin-hero">
          ${heroWave()}
          <div class="fin-hero-main">
            <div class="fin-hero-label">Wynik netto <small>${escapeHtml(range)}</small></div>
            <div class="fin-hero-value num">${fmt.zl(net)}</div>
            <div class="fin-hero-delta"><span class="em num">${fmt.number(margin, 2)}%</span>marży netto</div>
            <div class="fin-hero-stats">
              <div class="fin-stat"><span class="l">Przychody</span><span class="v num">${fmt.zl(revenueYtd)}</span></div>
              <div class="fin-stat"><span class="l">Koszty</span><span class="v num">${fmt.zl(costYtd)}</span></div>
              <div class="fin-stat"><span class="l">Kapitał własny</span><span class="v num">${fmt.zl(EQUITY_BASE + net)}</span></div>
            </div>
          </div>
          <aside class="fin-hero-aside">
            <h2>Raporty</h2>
            ${REPORT_TILES.map(([name, glyph]) => `<a class="fin-todo" href="#/raporty" data-action="report:generate" data-name="${escapeHtml(name)}">${icon(glyph, 't-icon')}<span class="tx">${escapeHtml(name)}</span>${icon('chevron-right', 'trail')}</a>`).join('')}
          </aside>
        </section>
        <div class="fin-grid-main-aside">
          <div>
            <div class="fin-chart-head">
              <h2>Przychody i koszty</h2>
              ${rangeButton(period)}
            </div>
            <div class="fin-stats chart-stats">
              <div class="fin-stat"><span class="l">Przychody ${escapeHtml(monthLocative(period))}</span><span class="v num">${fmt.zl(monthRevenue)}</span></div>
              <div class="fin-stat"><span class="l">Koszty ${escapeHtml(monthLocative(period))}</span><span class="v num">${fmt.zl(monthCost)}</span></div>
              <div class="fin-stat"><span class="l">Wynik ${escapeHtml(genitive(period))}</span><span class="v num accent">${fmt.zl(monthRevenue - monthCost, { sign: true })}</span></div>
            </div>
            <div class="chart">
              ${barsHtml({ seriesA: revenue.slice(0, index + 1), seriesB: cost.slice(0, index + 1), highlight: index, maxValue: 400, yTicks: [400, 300, 200, 100, 0], labelA: 'Przychody', labelB: 'Koszty' })}
            </div>
          </div>
          <aside class="fin-rail">
            <h2>Zestawienia</h2>
            <div class="fin-list">
              ${d.reports.map((report) => `<div><div><a class="t link" href="#/raporty" data-action="report:export" data-id="${escapeHtml(report.id)}">${escapeHtml(report.name)}</a><div class="s">${escapeHtml(report.scope)}</div></div><div class="r"><span class="v">${escapeHtml(report.format)}</span><small>${escapeHtml(report.label)}</small></div></div>`).join('')}
            </div>
          </aside>
        </div>
      </div>`
  },
  actions: {
    'period:open': (ctx, event, element) => pickPeriod(ctx, element),
    'report:generate': (ctx, event, element) => openGenerate(ctx, element.getAttribute('data-name') || 'Rachunek wyników'),
    'report:export': (ctx, event, element) => openExport(ctx, element.getAttribute('data-id')),
  },
})

/* ── /podatki/vat ───────────────────────────────────────────────── */
function vatNumbers(d, period) {
  const index = monthIndex(period)
  const due = Math.round(d.vat.due[index] * 1000)
  const input = Math.round(d.vat.input[index] * 1000)
  const known = d.periods.find((item) => item.id === period)
  const closed = known ? known.status === 'closed' : period < d.periods[0].id
  return {
    index,
    due,
    input,
    payable: due - input,
    netSales: Math.round((d.vatSummary.netSales * due) / d.vatSummary.due),
    netPurchases: Math.round(input / 0.23),
    corrections: (d.vatCorrections || VAT_CORRECTIONS)[index],
    eu: index === DATA_MONTHS - 1 ? d.vatSummary.eu : 0,
    status: closed ? 'Złożone' : d.vatSummary.status,
    dueYtd: Math.round(sumTo(d.vat.due, index) * 1000),
    inputYtd: Math.round(sumTo(d.vat.input, index) * 1000),
  }
}

function paymentDeadline(period) {
  const [year, month] = period.split('-').map(Number)
  const next = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`
  return `${next}-25`
}

defineView({
  route: '/podatki/vat',
  nav: 'taxes',
  title: 'Raport podatkowy VAT',
  crumb: 'Raport podatkowy VAT',
  render(ctx) {
    ensureSeed()
    keepScroll(ctx)
    const d = ctx.data
    const period = d.selectedPeriod
    const n = vatNumbers(d, period)
    const items = [
      ['Sprzedaż krajowa', 'VAT należny', n.due],
      ['Zakupy', 'VAT naliczony', n.input],
      ['Korekty', 'Uwzględnione w okresie', n.corrections],
      ['Transakcje unijne', 'Odwrotne obciążenie', n.eu],
    ]
    return `
      <div class="v-reports fin-stack">
        <div class="fin-head">
          <div class="fin-head-text"><div><h1>Raport podatkowy VAT</h1></div></div>
          <div class="fin-head-actions">
            ${periodButton(period)}
            <button class="btn btn-primary" type="button" data-action="report:generate">Generuj raport</button>
          </div>
        </div>
        <section class="fin-hero">
          ${heroWave()}
          <div class="fin-hero-main">
            <div class="fin-hero-label">VAT do zapłaty <small>${escapeHtml(fmt.periodLower(period))}</small></div>
            <div class="fin-hero-value num">${fmt.zl(n.payable)}</div>
            <div class="fin-hero-delta"><span class="em">${escapeHtml(n.status)}</span>rozliczenie okresu</div>
            <div class="fin-hero-stats">
              <div class="fin-stat"><span class="l">Sprzedaż netto</span><span class="v num">${fmt.zl(n.netSales)}</span></div>
              <div class="fin-stat"><span class="l">Zakupy netto</span><span class="v num">${fmt.zl(n.netPurchases)}</span></div>
              <div class="fin-stat"><span class="l">Termin zapłaty</span><span class="v">${fmt.date(paymentDeadline(period))}</span></div>
            </div>
          </div>
          <aside class="fin-hero-aside">
            <h2>Rozliczenie VAT</h2>
            <a class="fin-todo" href="#/podatki/vat" data-action="report:generate" data-name="JPK_V7">${icon('file-text', 't-icon')}<span class="tx">Przygotuj JPK_V7</span>${icon('chevron-right', 'trail')}</a>
            <a class="fin-todo" href="#/naleznosci">${icon('wallet-cards', 't-icon')}<span class="tx">Faktury sprzedaży</span>${icon('chevron-right', 'trail')}</a>
            <a class="fin-todo" href="#/zobowiazania">${icon('landmark', 't-icon')}<span class="tx">Faktury zakupowe</span>${icon('chevron-right', 'trail')}</a>
          </aside>
        </section>
        <div class="fin-grid-main-aside">
          <div>
            <div class="fin-chart-head">
              <h2>VAT według miesiąca</h2>
              ${rangeButton(period)}
            </div>
            <div class="fin-stats chart-stats">
              <div class="fin-stat"><span class="l">VAT należny od stycznia</span><span class="v num">${fmt.zl(n.dueYtd)}</span></div>
              <div class="fin-stat"><span class="l">VAT naliczony od stycznia</span><span class="v num">${fmt.zl(n.inputYtd)}</span></div>
              <div class="fin-stat"><span class="l">Do zapłaty od stycznia</span><span class="v num accent">${fmt.zl(n.dueYtd - n.inputYtd)}</span></div>
            </div>
            <div class="chart">
              ${barsHtml({ seriesA: d.vat.due.slice(0, n.index + 1), seriesB: d.vat.input.slice(0, n.index + 1), highlight: n.index, maxValue: 500, yTicks: [500, 375, 250, 125, 0], labelA: 'VAT należny', labelB: 'VAT naliczony' })}
            </div>
          </div>
          <aside class="fin-rail">
            <h2>Pozycje rozliczenia</h2>
            <div class="fin-list">
              ${items.map(([name, note, amount]) => `<div><div><a class="t link" href="#/podatki">${name}</a><div class="s">${note}</div></div><div class="r"><span class="v num">${fmt.zl(amount)}</span></div></div>`).join('')}
            </div>
          </aside>
        </div>
      </div>`
  },
  actions: {
    'period:open': (ctx, event, element) => pickPeriod(ctx, element),
    'report:generate': (ctx) => openGenerate(ctx, 'JPK_V7'),
  },
})

/* ── Registry (shared by tax codes and currencies) ──────────────── */
function registryState(ctx, config) {
  const state = ctx.state
  state.tab ??= config.tabs[0].id
  state.query ??= ''
  state.sort ??= { key: config.columns[0].key, dir: 1 }
  state.selected ??= []
  state.collapsed ??= []
  state.filter ??= 'all'
  state.onlySelected ??= false
  const ids = config.items(ctx.data).map(config.idOf)
  state.selected = state.selected.filter((id) => ids.includes(id))
  if (!state.selected.length) state.onlySelected = false
  return state
}

function registryRows(ctx, config) {
  const state = registryState(ctx, config)
  const tab = config.tabs.find((item) => item.id === state.tab) || config.tabs[0]
  const filter = config.filters.find((item) => item.id === state.filter) || config.filters[0]
  const query = state.query.trim().toLowerCase()
  const column = config.columns.find((item) => item.key === state.sort.key) || config.columns[0]
  return config.items(ctx.data)
    .filter((item) => !tab.test || tab.test(item))
    .filter((item) => !filter.test || filter.test(item))
    .filter((item) => !query || config.searchText(item).toLowerCase().includes(query))
    .filter((item) => !state.onlySelected || state.selected.includes(config.idOf(item)))
    .sort((a, b) => {
      const left = column.value(a)
      const right = column.value(b)
      const order = typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right), 'pl', { numeric: true })
      return order * state.sort.dir
    })
}

function checkButton(checked, action, id, label) {
  return `<button class="fin-check" type="button" role="checkbox" aria-checked="${checked}" aria-label="${label}" data-action="${action}"${id ? ` data-id="${escapeHtml(id)}"` : ''}>${icon('check')}</button>`
}

function sortHeader(state, column) {
  const active = state.sort.key === column.key
  const aria = active ? (state.sort.dir === 1 ? 'ascending' : 'descending') : 'none'
  return `<th${column.cls ? ` class="${column.cls}"` : ''}><button class="sort" type="button" data-action="sort" data-key="${column.key}" aria-sort="${aria}">${escapeHtml(column.label)} ${active ? icon('caret-up', 'caret') : icon('chevrons-up-down')}</button></th>`
}

function registryHtml(ctx, config) {
  const state = registryState(ctx, config)
  const rows = registryRows(ctx, config)
  const visibleIds = rows.map(config.idOf)
  const allChecked = visibleIds.length > 0 && visibleIds.every((id) => state.selected.includes(id))
  const filtered = state.tab !== config.tabs[0].id || state.filter !== 'all' || state.query.trim() !== '' || state.onlySelected
  const groups = config.groupOrder(ctx.data).map((name) => ({ name, rows: rows.filter((item) => config.groupOf(item) === name) })).filter((group) => group.rows.length)
  const span = config.columns.length + 1
  const body = groups.length
    ? groups.map((group) => {
      const collapsed = state.collapsed.includes(group.name)
      const head = `<tr class="group"><td class="cb" colspan="2"><button class="caret" type="button" data-action="group:toggle" data-group="${escapeHtml(group.name)}" aria-expanded="${!collapsed}">${icon('caret-down')}${escapeHtml(group.name)}</button></td><td class="count val" colspan="${span - 1}">${group.rows.length} ${plural(group.rows.length, config.nouns)}</td></tr>`
      if (collapsed) return head
      return head + group.rows.map((item) => {
        const id = config.idOf(item)
        return `<tr><td class="cb">${checkButton(state.selected.includes(id), 'row:check', id, 'Zaznacz')}</td>${config.rowHtml(item)}</tr>`
      }).join('')
    }).join('')
    : `<tr><td colspan="${span + 1}"><div class="fin-empty">${escapeHtml(config.emptyText)}</div></td></tr>`
  return `
    <div class="fin-toolbar">
      <div class="fin-tabs" role="tablist">
        ${config.tabs.map((tab) => `<button type="button" role="tab" aria-selected="${tab.id === state.tab}" data-action="tab" data-tab="${tab.id}">${escapeHtml(tab.label)}</button>`).join('')}
      </div>
      <div class="fin-toolbar-right">
        <label class="fin-search w">${icon('search')}<input class="plain-input" type="text" data-search data-change="search" data-live placeholder="${escapeHtml(config.searchPlaceholder)}" aria-label="${escapeHtml(config.searchPlaceholder)}" value="${escapeHtml(state.query)}"><kbd>⌘1</kbd></label>
        <button class="btn btn-outline" type="button" data-action="filter:open">${icon('list-filter')} Filtry${state.filter !== 'all' ? ' <span class="fin-count">1</span>' : ''}</button>
      </div>
    </div>
    <div class="reg-table">
      <table class="fin-table">
        <thead>
          <tr>
            <th class="cb">${checkButton(allChecked, 'rows:check-all', '', 'Zaznacz wszystkie')}</th>
            ${config.columns.map((column) => sortHeader(state, column)).join('')}
            <th class="act"></th>
          </tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
      <div class="fin-table-foot">
        <span>Wyświetlono ${rows.length} ${plural(rows.length, config.shownNouns)}</span>
        ${filtered ? `<button class="foot-link" type="button" data-action="filters:clear">Pokaż wszystkie wyniki</button>` : `<span>Wszystkie wyniki</span>`}
        <button class="btn btn-outline" type="button" data-action="bulk:open"${state.selected.length ? '' : ' disabled'}>Zaznaczone rekordy${state.selected.length ? ` <span class="fin-count">${state.selected.length}</span>` : ''}</button>
      </div>
    </div>`
}

function openMenu(anchor, items, width = '16rem') {
  openPopover({
    anchor,
    align: 'right',
    width,
    body: `<div class="v-reports menu" role="menu">${items.map((item, index) => `<button type="button" role="menuitem" data-action="menu:pick" data-index="${index}"${item.selected ? ' aria-current="true"' : ''}><span>${escapeHtml(item.label)}</span>${item.selected ? icon('check') : ''}</button>`).join('')}</div>`,
    mount(box) {
      const app = document.getElementById('app').getBoundingClientRect()
      const rect = anchor.getBoundingClientRect()
      if (rect.bottom + 8 + box.offsetHeight > app.height) box.style.top = `${Math.max(8, rect.top - app.top - box.offsetHeight - 8)}px`
    },
    actions: {
      'menu:pick'(ctx, event, element) {
        const item = items[Number(element.getAttribute('data-index'))]
        closePopover()
        item.run()
      },
    },
  })
}

function registryActions(config) {
  return {
    tab(ctx, event, element) {
      ctx.state.tab = element.getAttribute('data-tab')
      ctx.refresh()
    },
    search(ctx, event, element) {
      if (event.type !== 'input') return
      ctx.state.query = element.value
      ctx.refresh()
      const input = document.querySelector('.v-reports [data-search]')
      if (input) {
        input.focus()
        input.setSelectionRange(input.value.length, input.value.length)
      }
    },
    sort(ctx, event, element) {
      const key = element.getAttribute('data-key')
      ctx.state.sort = ctx.state.sort.key === key ? { key, dir: -ctx.state.sort.dir } : { key, dir: 1 }
      ctx.refresh()
    },
    'row:check'(ctx, event, element) {
      const id = element.getAttribute('data-id')
      const selected = ctx.state.selected
      ctx.state.selected = selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id]
      ctx.refresh()
    },
    'rows:check-all'(ctx) {
      const visible = registryRows(ctx, config).map(config.idOf)
      const all = visible.length > 0 && visible.every((id) => ctx.state.selected.includes(id))
      ctx.state.selected = all ? ctx.state.selected.filter((id) => !visible.includes(id)) : [...new Set([...ctx.state.selected, ...visible])]
      ctx.refresh()
    },
    'group:toggle'(ctx, event, element) {
      const name = element.getAttribute('data-group')
      const collapsed = ctx.state.collapsed
      ctx.state.collapsed = collapsed.includes(name) ? collapsed.filter((item) => item !== name) : [...collapsed, name]
      ctx.refresh()
    },
    'filter:open'(ctx, event, element) {
      openMenu(element, config.filters.map((filter) => ({
        label: filter.label,
        selected: filter.id === ctx.state.filter,
        run() {
          ctx.state.filter = filter.id
          ctx.refresh()
        },
      })))
    },
    'filters:clear'(ctx) {
      Object.assign(ctx.state, { tab: config.tabs[0].id, filter: 'all', query: '', onlySelected: false })
      ctx.refresh()
    },
    'bulk:open'(ctx, event, element) {
      const ids = [...ctx.state.selected]
      openMenu(element, [
        ...config.bulk.map((entry) => ({ label: entry.label, run: () => entry.run(ctx, ids) })),
        {
          label: ctx.state.onlySelected ? 'Pokaż wszystkie rekordy' : 'Pokaż tylko zaznaczone',
          run() {
            ctx.state.onlySelected = !ctx.state.onlySelected
            ctx.refresh()
          },
        },
        {
          label: 'Odznacz wszystkie',
          run() {
            ctx.state.selected = []
            ctx.refresh()
          },
        },
      ], '17rem')
    },
  }
}

document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === '1') {
    const input = document.querySelector('.v-reports [data-search]')
    if (!input) return
    event.preventDefault()
    input.focus()
    input.select()
  }
})

/* CSV import shared by both registries: pick a file, see the validation result, confirm. */
function openImport(ctx, config) {
  let valid = []
  openDialog({
    title: config.title,
    subtitle: config.subtitle,
    width: 600,
    body: `
      ${field('Plik', `<label class="fin-input file"><input type="file" accept=".csv,text/csv,text/plain" data-file><span class="ph" data-file-name>Wybierz plik CSV</span>${icon('upload')}</label>`)}
      <div class="reg-summary" data-summary hidden></div>`,
    footer: dialogFooter({ primary: 'Importuj', primaryAction: 'import:confirm' }),
    mount(root) {
      scopeDialog(root)
      const primary = root.querySelector('[data-primary]')
      const summary = root.querySelector('[data-summary]')
      primary.disabled = true
      root.querySelector('[data-file]').addEventListener('change', async (event) => {
        const file = event.target.files[0]
        if (!file) return
        const fileName = root.querySelector('[data-file-name]')
        fileName.textContent = file.name
        fileName.classList.remove('ph')
        const lines = (await file.text()).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        const rows = lines.map((line) => line.split(/[;\t]/).map((cell) => cell.trim())).filter((cells, index) => !(index === 0 && cells[0].toLowerCase() === 'kod'))
        const seen = new Set()
        valid = []
        let errors = 0
        rows.forEach((cells) => {
          const record = config.parse(cells, store.get())
          if (!record || seen.has(record.code)) { errors += 1; return }
          seen.add(record.code)
          valid.push(record)
        })
        summary.hidden = false
        summary.innerHTML = `<span class="v">${valid.length ? escapeHtml(valid.map((record) => record.code).join(', ')) : 'Brak poprawnych rekordów'}</span><span>${valid.length} ${plural(valid.length, ['rekord poprawny', 'rekordy poprawne', 'rekordów poprawnych'])}, ${errors} ${plural(errors, ['błąd', 'błędy', 'błędów'])}</span>`
        primary.disabled = valid.length === 0
        primary.textContent = valid.length ? `Importuj ${valid.length} ${plural(valid.length, ['rekord', 'rekordy', 'rekordów'])}` : 'Importuj'
      })
    },
    actions: {
      'import:confirm'(dialogCtx) {
        if (!valid.length) return
        store.update((d) => { config.commit(d, valid) })
        audit(`${config.auditEvent}: ${valid.length} ${plural(valid.length, ['rekord', 'rekordy', 'rekordów'])}`, config.auditObject, 'Zapisano', { route: config.route })
        dialogCtx.close()
        dialogCtx.refresh()
        toast(`Zaimportowano ${valid.length} ${plural(valid.length, ['rekord', 'rekordy', 'rekordów'])}.`, 'success')
      },
    },
  })
}

function isoDate(text, fallback) {
  return /^\d{4}-\d{2}-\d{2}$/.test(text || '') ? text : fallback
}

/* ── /podatki ───────────────────────────────────────────────────── */
const TAX_RATES = ['23%', '8%', '5%', '0%', 'zw.']
const TAX_GROUPS = { 'Sprzedaż': 'VAT sprzedaż', 'Zakupy': 'VAT zakupy', 'Zwolnienie': 'Zwolnienia' }
const TAX_STATUSES = ['Aktywny', 'Nieaktywny']

function taxLabel(code) {
  return code.name ? `${code.code}, ${code.name}` : code.code
}

function splitTaxLabel(text) {
  const [code, ...rest] = String(text || '').split(',')
  return { code: code.trim().toUpperCase(), name: rest.join(',').trim() }
}

function rateValue(rate) {
  const value = parseFloat(String(rate).replace(',', '.'))
  return Number.isFinite(value) ? value : -1
}

function inClosedPeriod(d, date) {
  return d.periods.some((period) => period.status === 'closed' && period.id === date.slice(0, 7))
}

function setTaxStatus(ctx, ids, status) {
  store.update((d) => { d.taxCodes.forEach((code) => { if (ids.includes(code.code)) code.status = status }) })
  audit(`${status === 'Aktywny' ? 'Aktywowano' : 'Dezaktywowano'} kody podatkowe: ${ids.join(', ')}`, 'Kody podatkowe', 'Zapisano', { route: '/podatki' })
  ctx.refresh()
  toast(`Zmieniono status: ${ids.length} ${plural(ids.length, ['kod', 'kody', 'kodów'])}.`, 'success')
}

const taxConfig = {
  items: (d) => d.taxCodes,
  idOf: (code) => code.code,
  groupOf: (code) => code.group,
  groupOrder: (d) => [...new Set([...Object.values(TAX_GROUPS), ...d.taxCodes.map((code) => code.group)])],
  nouns: ['kod', 'kody', 'kodów'],
  shownNouns: ['kod', 'kody', 'kodów'],
  emptyText: 'Brak kodów dla wybranych kryteriów',
  searchPlaceholder: 'Szukaj kodu',
  searchText: (code) => `${taxLabel(code)} ${code.rate} ${code.kind}`,
  tabs: [
    { id: 'all', label: 'Wszystkie' },
    { id: 'sales', label: 'Sprzedaż', test: (code) => code.kind === 'Sprzedaż' },
    { id: 'purchases', label: 'Zakupy', test: (code) => code.kind === 'Zakupy' },
  ],
  filters: [
    { id: 'all', label: 'Każdy status' },
    { id: 'active', label: 'Aktywny', test: (code) => code.status === 'Aktywny' },
    { id: 'inactive', label: 'Nieaktywny', test: (code) => code.status !== 'Aktywny' },
  ],
  columns: [
    { key: 'code', label: 'Kod podatku', value: (code) => code.code },
    { key: 'rate', label: 'Stawka', cls: 'val', value: (code) => rateValue(code.rate) },
    { key: 'kind', label: 'Rodzaj', cls: 'c3', value: (code) => code.kind },
    { key: 'from', label: 'Obowiązuje od', cls: 'c4', value: (code) => code.from },
    { key: 'status', label: 'Status', cls: 'c5', value: (code) => code.status },
  ],
  rowHtml: (code) => `
    <td class="name"><a href="#/podatki" data-action="tax:edit" data-id="${escapeHtml(code.code)}">${escapeHtml(taxLabel(code))}</a></td>
    <td class="val num">${escapeHtml(code.rate)}</td>
    <td class="c3">${escapeHtml(code.kind)}</td>
    <td class="c4">${fmt.date(code.from)}</td>
    <td class="c5">${code.status === 'Aktywny' ? pill('Aktywny', 'ok', 'circle-check-solid') : pill(code.status, 'neutral')}</td>
    <td class="act"><button class="btn btn-outline btn-icon-only" type="button" aria-label="Edytuj kod" data-action="tax:edit" data-id="${escapeHtml(code.code)}">${icon('pencil')}</button></td>`,
  bulk: [
    { label: 'Dezaktywuj zaznaczone', run: (ctx, ids) => setTaxStatus(ctx, ids, 'Nieaktywny') },
    { label: 'Aktywuj zaznaczone', run: (ctx, ids) => setTaxStatus(ctx, ids, 'Aktywny') },
  ],
}

function openTaxDialog(ctx, codeId) {
  const existing = codeId ? store.get().taxCodes.find((code) => code.code === codeId) : null
  const rates = existing && !TAX_RATES.includes(existing.rate) ? [existing.rate, ...TAX_RATES] : TAX_RATES
  openDialog({
    title: existing ? 'Edytuj kod podatkowy' : 'Dodaj kod podatkowy',
    subtitle: existing ? taxLabel(existing) : '',
    width: 600,
    body: `
      ${field(existing ? 'Kod podatku' : 'Kod', `<input class="fin-input native" data-model="label" value="${existing ? escapeHtml(taxLabel(existing)) : ''}" placeholder="VAT23-UE" autocomplete="off">`)}
      ${field('Stawka', selectHtml({ model: 'rate', options: rates, value: existing ? existing.rate : '23%' }))}
      ${field('Rodzaj', selectHtml({ model: 'kind', options: Object.keys(TAX_GROUPS), value: existing ? existing.kind : 'Sprzedaż' }))}
      ${field('Obowiązuje od', `<input class="fin-input native" type="date" data-model="from" value="${existing ? existing.from : '2026-01-01'}">`)}
      ${existing ? field('Status', selectHtml({ model: 'status', options: TAX_STATUSES, value: existing.status }), false) : ''}`,
    footer: dialogFooter({ primary: existing ? 'Zapisz zmiany' : 'Dodaj', primaryAction: 'tax:save' }),
    mount: scopeDialog,
    actions: {
      'tax:save'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const d = store.get()
        const { code, name } = splitTaxLabel(form.label)
        if (!code) return markInvalid(dialogCtx.dialog, 'label', 'Podaj kod podatkowy.')
        if (d.taxCodes.some((item) => item !== existing && item.code.toUpperCase() === code)) return markInvalid(dialogCtx.dialog, 'label', `Kod ${code} już istnieje.`)
        if (!form.from) return markInvalid(dialogCtx.dialog, 'from', 'Podaj datę obowiązywania.')
        if ((!existing || existing.from !== form.from) && inClosedPeriod(d, form.from)) return markInvalid(dialogCtx.dialog, 'from', `Okres ${fmt.periodLower(form.from.slice(0, 7))} jest zamknięty.`)
        const values = { code, name, rate: form.rate, kind: form.kind, group: TAX_GROUPS[form.kind], from: form.from, status: existing ? form.status : 'Aktywny' }
        store.update((draft) => {
          const target = existing ? draft.taxCodes.find((item) => item.code === existing.code) : null
          if (target) Object.assign(target, values)
          else draft.taxCodes.push(values)
        })
        if (existing && ctx.state.selected) ctx.state.selected = ctx.state.selected.map((id) => (id === existing.code ? code : id))
        audit(`${existing ? 'Zmieniono' : 'Dodano'} kod podatkowy ${code}`, 'Kody podatkowe', 'Zapisano', { route: '/podatki' })
        dialogCtx.close()
        dialogCtx.refresh()
        toast(existing ? `Zapisano zmiany kodu ${code}.` : `Dodano kod ${code}.`, 'success')
      },
    },
  })
}

const taxImport = {
  title: 'Importuj kody',
  subtitle: 'CSV: kod; nazwa; stawka; rodzaj; obowiązuje od',
  auditEvent: 'Zaimportowano kody podatkowe',
  auditObject: 'Kody podatkowe',
  route: '/podatki',
  parse(cells, d) {
    const code = (cells[0] || '').toUpperCase()
    const kind = Object.keys(TAX_GROUPS).find((item) => item.toLowerCase() === (cells[3] || '').toLowerCase())
    const rate = TAX_RATES.find((item) => item === cells[2] || item === `${cells[2]}%`)
    if (!code || !kind || !rate || d.taxCodes.some((item) => item.code.toUpperCase() === code)) return null
    return { code, name: cells[1] || '', rate, kind, group: TAX_GROUPS[kind], from: isoDate(cells[4], '2026-01-01'), status: 'Aktywny' }
  },
  commit(d, records) {
    d.taxCodes.push(...records)
  },
}

defineView({
  route: '/podatki',
  nav: 'taxes',
  title: 'Kody podatkowe',
  crumb: 'Kody podatkowe',
  render(ctx) {
    ensureSeed()
    keepScroll(ctx)
    return `
      <div class="v-reports fin-stack">
        <div class="fin-head">
          <div class="fin-head-text"><span class="fin-head-icon" aria-hidden="true">${icon('notebook-text')}</span><div><h1>Kody podatkowe</h1></div></div>
          <div class="fin-head-actions">
            <a class="btn btn-outline" href="#/podatki/vat">${icon('chart-no-axes-combined')} Raport VAT</a>
            <button class="btn btn-outline" type="button" data-action="tax:import">${icon('upload')} Importuj kody</button>
            <button class="btn btn-primary" type="button" data-action="tax:add">${icon('plus')} Dodaj kod</button>
          </div>
        </div>
        ${registryHtml(ctx, taxConfig)}
      </div>`
  },
  actions: {
    ...registryActions(taxConfig),
    'tax:add': (ctx) => openTaxDialog(ctx, null),
    'tax:edit': (ctx, event, element) => openTaxDialog(ctx, element.getAttribute('data-id')),
    'tax:import': (ctx) => openImport(ctx, taxImport),
  },
})

/* ── /waluty ────────────────────────────────────────────────────── */
const NBP_SOURCE = 'NBP tabela A'
const MANUAL_SOURCE = 'Ręczny'
const BASE_SOURCE = 'Waluta bazowa'
const NBP_TABLE = {
  SEK: ['korona szwedzka', 0.38], NOK: ['korona norweska', 0.362], DKK: ['korona duńska', 0.574], HUF: ['forint', 0.0108],
  RON: ['lej rumuński', 0.861], BGN: ['lew', 2.188], ISK: ['korona islandzka', 0.0281], CAD: ['dolar kanadyjski', 2.63],
  AUD: ['dolar australijski', 2.41], CNY: ['juan', 0.512], TRY: ['lira turecka', 0.088], UAH: ['hrywna', 0.0876],
}

function rateText(rate) {
  return fmt.number(rate, 4)
}

function currencyLabel(currency) {
  return `${currency.code}, ${currency.name}`
}

function currencyGroup(currency) {
  return currency.source === MANUAL_SOURCE ? MANUAL_GROUP : currency.baseGroup || currency.group
}

function recordRate(currency, rate, source, date) {
  currency.rate = rate
  currency.source = source
  currency.updated = date
  currency.group = currencyGroup(currency)
  currency.history = [{ date, rate, source }, ...currency.history.filter((entry) => entry.date !== date)].sort((a, b) => b.date.localeCompare(a.date))
}

function setCurrencyStatus(ctx, ids, status) {
  const allowed = ids.filter((id) => id !== 'PLN' || status === 'Aktywna')
  if (!allowed.length) return toast('Waluty bazowej nie można zarchiwizować.', 'error')
  store.update((d) => { d.currencies.forEach((currency) => { if (allowed.includes(currency.code)) currency.status = status }) })
  audit(`${status === 'Aktywna' ? 'Przywrócono' : 'Zarchiwizowano'} waluty: ${allowed.join(', ')}`, 'Waluty', 'Zapisano', { route: '/waluty' })
  ctx.refresh()
  toast(`Zmieniono status: ${allowed.length} ${plural(allowed.length, ['waluta', 'waluty', 'walut'])}.`, 'success')
}

const currencyConfig = {
  items: (d) => d.currencies,
  idOf: (currency) => currency.code,
  groupOf: currencyGroup,
  groupOrder: () => ['Waluty europejskie', 'Waluty pozostałe', MANUAL_GROUP],
  nouns: ['waluta', 'waluty', 'walut'],
  shownNouns: ['walutę', 'waluty', 'walut'],
  emptyText: 'Brak walut dla wybranych kryteriów',
  searchPlaceholder: 'Szukaj waluty',
  searchText: (currency) => `${currencyLabel(currency)} ${currency.source}`,
  tabs: [
    { id: 'all', label: 'Wszystkie' },
    { id: 'active', label: 'Aktywne', test: (currency) => currency.status === 'Aktywna' },
    { id: 'archived', label: 'Archiwalne', test: (currency) => currency.status !== 'Aktywna' },
  ],
  filters: [
    { id: 'all', label: 'Każde źródło' },
    { id: 'nbp', label: NBP_SOURCE, test: (currency) => currency.source === NBP_SOURCE },
    { id: 'manual', label: MANUAL_SOURCE, test: (currency) => currency.source === MANUAL_SOURCE },
    { id: 'base', label: BASE_SOURCE, test: (currency) => currency.source === BASE_SOURCE },
  ],
  columns: [
    { key: 'code', label: 'Waluta', value: (currency) => currency.code },
    { key: 'rate', label: 'Kurs PLN', cls: 'val', value: (currency) => currency.rate },
    { key: 'source', label: 'Źródło', cls: 'c3', value: (currency) => currency.source },
    { key: 'updated', label: 'Aktualizacja', cls: 'c4', value: (currency) => currency.updated },
    { key: 'status', label: 'Status', cls: 'c5', value: (currency) => currency.status },
  ],
  rowHtml: (currency) => `
    <td class="name"><a class="u" href="#/waluty" data-action="currency:edit" data-id="${escapeHtml(currency.code)}">${escapeHtml(currencyLabel(currency))}</a></td>
    <td class="val num">${rateText(currency.rate)}</td>
    <td class="c3">${escapeHtml(currency.source)}</td>
    <td class="c4">${fmt.date(currency.updated)}</td>
    <td class="c5">${currency.status === 'Aktywna' ? pill('Aktywna', 'ok', 'circle-check-solid') : pill(currency.status, 'neutral')}</td>
    <td class="act"><button class="btn btn-outline" type="button" data-action="currency:history" data-id="${escapeHtml(currency.code)}">Historia</button></td>`,
  bulk: [
    { label: 'Zarchiwizuj zaznaczone', run: (ctx, ids) => setCurrencyStatus(ctx, ids, 'Archiwalna') },
    { label: 'Przywróć zaznaczone', run: (ctx, ids) => setCurrencyStatus(ctx, ids, 'Aktywna') },
  ],
}

function findCurrency(code) {
  return store.get().currencies.find((currency) => currency.code === code)
}

function openCurrencyHistory(ctx, code) {
  const currency = findCurrency(code)
  if (!currency) return
  const earlier = currency.history.filter((entry) => entry.date !== currency.updated)
  openDialog({
    title: 'Historia kursu',
    subtitle: currencyLabel(currency),
    width: 600,
    body: `
      <div class="reg-detail">
        <div><span class="l">Kurs bazowy w PLN</span><span class="v lg num">${rateText(currency.rate)}</span></div>
        <div><span class="t">Źródło: ${escapeHtml(currency.source)}</span></div>
        <div><span class="t">Data kursu: ${fmt.date(currency.updated)}</span></div>
      </div>
      ${earlier.length ? `<div class="rate-history"><span class="l">Wcześniejsze kursy</span><div class="fin-list">${earlier.map((entry) => `<div><div><div class="t">${fmt.date(entry.date)}</div><div class="s">${escapeHtml(entry.source || NBP_SOURCE)}</div></div><div class="r"><span class="v num">${rateText(entry.rate)}</span></div></div>`).join('')}</div></div>` : ''}`,
    footer: dialogFooter({ primary: 'Edytuj kurs', primaryAction: 'currency:edit-from-history' }),
    mount: scopeDialog,
    actions: {
      'currency:edit-from-history'(dialogCtx) {
        dialogCtx.close()
        openCurrencyEdit(ctx, code)
      },
    },
  })
}

function openCurrencyEdit(ctx, code) {
  const currency = findCurrency(code)
  if (!currency) return
  const base = currency.source === BASE_SOURCE
  const today = store.get().today
  openDialog({
    title: 'Edytuj kurs',
    subtitle: currencyLabel(currency),
    width: 600,
    body: `
      ${field('Kurs PLN', `<input class="fin-input native num" data-model="rate" inputmode="decimal" value="${rateText(currency.rate)}"${base ? ' readonly' : ''} autocomplete="off">`)}
      ${field('Źródło', base ? `<input class="fin-input native" data-model="source" value="${BASE_SOURCE}" readonly>` : selectHtml({ model: 'source', options: [NBP_SOURCE, MANUAL_SOURCE], value: currency.source }))}
      ${field('Data obowiązywania', `<input class="fin-input native" type="date" data-model="date" value="${today}" max="${today}">`)}`,
    footer: dialogFooter({ primary: 'Zapisz kurs', primaryAction: 'currency:save-rate' }),
    mount(root, dialogCtx) {
      scopeDialog(root)
      if (base) return
      const rateInput = root.querySelector('[data-model="rate"]')
      const sourceSelect = root.querySelector('[data-model="source"]')
      rateInput.addEventListener('input', () => {
        sourceSelect.value = MANUAL_SOURCE
        dialogCtx.dialogState.form.source = MANUAL_SOURCE
      })
    },
    actions: {
      'currency:save-rate'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const rate = base ? 1 : fmt.parseNumber(form.rate)
        if (!(rate > 0)) return markInvalid(dialogCtx.dialog, 'rate', 'Kurs musi być większy od zera.')
        if (!form.date) return markInvalid(dialogCtx.dialog, 'date', 'Podaj datę obowiązywania.')
        if (form.date > today) return markInvalid(dialogCtx.dialog, 'date', 'Data obowiązywania nie może być przyszła.')
        store.update((d) => {
          const target = d.currencies.find((item) => item.code === code)
          recordRate(target, rate, base ? BASE_SOURCE : form.source, form.date > target.updated ? form.date : target.updated)
        })
        audit(`Zmieniono kurs ${code}`, 'Waluty', 'Zapisano', { route: '/waluty' })
        dialogCtx.close()
        dialogCtx.refresh()
        toast(`Kurs ${code}: ${rateText(rate)} PLN.`, 'success')
      },
    },
  })
}

function openCurrencyAdd(ctx) {
  openDialog({
    title: 'Dodaj walutę',
    width: 600,
    body: `
      ${field('Kod ISO', `<input class="fin-input native" data-model="code" maxlength="3" placeholder="SEK" autocomplete="off">`)}
      ${field('Nazwa', `<input class="fin-input native" data-model="name" placeholder="korona szwedzka" autocomplete="off">`)}
      ${field('Źródło', selectHtml({ model: 'source', options: [NBP_SOURCE, MANUAL_SOURCE], value: NBP_SOURCE }))}
      ${field('Kurs PLN', `<input class="fin-input native num" data-model="rate" inputmode="decimal" placeholder="0,3800" autocomplete="off">`)}`,
    footer: dialogFooter({ primary: 'Dodaj', primaryAction: 'currency:add-confirm' }),
    mount(root, dialogCtx) {
      scopeDialog(root)
      const form = dialogCtx.dialogState.form
      const codeInput = root.querySelector('[data-model="code"]')
      const nameInput = root.querySelector('[data-model="name"]')
      const rateInput = root.querySelector('[data-model="rate"]')
      codeInput.addEventListener('input', () => {
        codeInput.value = codeInput.value.toUpperCase()
        form.code = codeInput.value
        const known = NBP_TABLE[codeInput.value]
        if (!known) return
        nameInput.value = known[0]
        rateInput.value = rateText(known[1])
        form.name = nameInput.value
        form.rate = rateInput.value
      })
    },
    actions: {
      'currency:add-confirm'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const d = store.get()
        const code = String(form.code || '').trim().toUpperCase()
        const name = String(form.name || '').trim()
        const rate = fmt.parseNumber(form.rate)
        if (!/^[A-Z]{3}$/.test(code)) return markInvalid(dialogCtx.dialog, 'code', 'Kod ISO składa się z trzech liter.')
        if (d.currencies.some((currency) => currency.code === code)) return markInvalid(dialogCtx.dialog, 'code', `Waluta ${code} jest już na liście.`)
        if (form.source === NBP_SOURCE && !NBP_TABLE[code]) return markInvalid(dialogCtx.dialog, 'source', `Tabela A nie zawiera waluty ${code}, wybierz kurs ręczny.`)
        if (!name) return markInvalid(dialogCtx.dialog, 'name', 'Podaj nazwę waluty.')
        if (!(rate > 0)) return markInvalid(dialogCtx.dialog, 'rate', 'Kurs musi być większy od zera.')
        const currency = { code, name, rate, source: form.source, updated: d.today, status: 'Aktywna', baseGroup: EUROPEAN.includes(code) ? 'Waluty europejskie' : 'Waluty pozostałe', history: [{ date: d.today, rate, source: form.source }] }
        currency.group = currencyGroup(currency)
        store.update((draft) => { draft.currencies.push(currency) })
        audit(`Dodano walutę ${code}`, 'Waluty', 'Zapisano', { route: '/waluty' })
        dialogCtx.close()
        dialogCtx.refresh()
        toast(`Dodano walutę ${code}.`, 'success')
      },
    },
  })
}

const currencyImport = {
  title: 'Importuj kursy',
  subtitle: 'CSV: kod; kurs; data',
  auditEvent: 'Zaimportowano kursy walut',
  auditObject: 'Waluty',
  route: '/waluty',
  parse(cells, d) {
    const code = (cells[0] || '').toUpperCase()
    const rate = fmt.parseNumber(cells[1])
    const currency = d.currencies.find((item) => item.code === code)
    if (!currency || currency.source === BASE_SOURCE || !(rate > 0)) return null
    return { code, rate, date: isoDate(cells[2], d.today) }
  },
  commit(d, records) {
    records.forEach((record) => {
      const currency = d.currencies.find((item) => item.code === record.code)
      recordRate(currency, record.rate, currency.source, record.date > currency.updated ? record.date : currency.updated)
    })
  },
}

defineView({
  route: '/waluty',
  nav: 'currencies',
  title: 'Waluty i kursy',
  crumb: 'Waluty i kursy',
  render(ctx) {
    ensureSeed()
    keepScroll(ctx)
    const d = ctx.data
    const base = d.currencies.find((currency) => currency.source === BASE_SOURCE)
    const latest = d.currencies.map((currency) => currency.updated).sort().pop()
    return `
      <div class="v-reports cur fin-stack">
        <div class="fin-head">
          <div class="fin-head-text"><span class="fin-head-icon" aria-hidden="true">${icon('notebook-text')}</span><div><h1>Waluty i kursy</h1><p>Waluta bazowa ${escapeHtml(base ? base.code : 'PLN')}, aktualizacja ${fmt.date(latest)}</p></div></div>
          <div class="fin-head-actions">
            <button class="btn btn-outline" type="button" data-action="currency:import">${icon('upload')} Importuj kursy</button>
            <button class="btn btn-primary" type="button" data-action="currency:add">${icon('plus')} Dodaj walutę</button>
          </div>
        </div>
        ${registryHtml(ctx, currencyConfig)}
      </div>`
  },
  actions: {
    ...registryActions(currencyConfig),
    'currency:add': (ctx) => openCurrencyAdd(ctx),
    'currency:edit': (ctx, event, element) => openCurrencyEdit(ctx, element.getAttribute('data-id')),
    'currency:history': (ctx, event, element) => openCurrencyHistory(ctx, element.getAttribute('data-id')),
    'currency:import': (ctx) => openImport(ctx, currencyImport),
  },
})
