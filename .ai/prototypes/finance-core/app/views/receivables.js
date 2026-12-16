/* Receivables: registry of sales invoices, incoming payments and exchange differences,
   sales invoice (send), payment allocation (overpayment or partial), exchange difference posting. */
import { audit, defineView, dialogFooter, escapeHtml, fmt, icon, navigate, openDialog, pill, selectHtml, store, toast } from '../core.js'

const EPS = 0.005
const BANK_ACCOUNT = '131-01'
const CUSTOMER_ACCOUNT = '201-02'
const FX_ACCOUNT = '750-01'

/* ── Data helpers ───────────────────────────────────────────────── */
function ensureData() {
  const d = store.get()
  if (d.customerCredit && d.fxSettlements && d.payments) return
  store.update((draft) => {
    draft.customerCredit ??= {}
    draft.fxSettlements ??= []
    draft.payments ??= []
  })
}

const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0)
const round2 = (value) => Math.round(value * 100) / 100
const invoiceTotal = (inv) => sum(inv.lines, (line) => Number(line.amount) || 0)
const invoiceOpen = (inv) => Math.max(0, round2(invoiceTotal(inv) - (inv.paid || 0)))
const findInvoice = (d, id) => d.salesInvoices.find((inv) => inv.id === id)
const findPayment = (d, id) => d.payments.find((pay) => pay.id === id)
const findFx = (d, id) => d.fxSettlements.find((fx) => fx.id === id)
const accountLabel = (d, number) => `${number} / ${d.accounts.find((acc) => acc.number === number)?.name ?? ''}`
const customersOf = (d) => [...new Set([...d.salesInvoices.map((inv) => inv.customer), ...d.payments.map((pay) => pay.customer)])]

function addDays(iso, days) {
  const date = new Date(`${iso}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function dateSelect(value, change, candidates, extra = '') {
  const options = [...new Set([...candidates, value])].sort().map((iso) => [iso, fmt.date(iso)])
  return selectHtml({ change, options, value }).replace('<select ', `<select ${extra} `)
}

function recentDays(today) {
  return Array.from({ length: 7 }, (_, index) => addDays(today, -index))
}

function plural(count, one, few, many) {
  const mod10 = count % 10
  const mod100 = count % 100
  const word = count === 1 ? one : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many
  return `${count} ${word}`
}

function nextSequence(d, prefix, list) {
  const highest = list.reduce((max, item) => Math.max(max, Number(String(item.id).split('-').pop()) || 0), 0)
  const value = Math.max(highest, d.counters[prefix] || 0) + 1
  d.counters[prefix] = value
  return value
}

function applyLinesToAccountBalances(d, lines, rate = 1) {
  lines.forEach((line) => {
    const account = d.accounts.find((acc) => acc.number === line.account)
    if (!account) return
    const delta = ((Number(line.debit) || 0) - (Number(line.credit) || 0)) * rate
    account.balance = round2(account.balance + (account.side === 'Winien' ? delta : -delta))
  })
}

function createJournalEntry(d, { date, type, description, reference, lines }) {
  const period = date.slice(0, 7)
  const [year, month] = period.split('-')
  const prefix = `PK/${month}/${year}/`
  const last = d.journalEntries
    .filter((entry) => typeof entry.number === 'string' && entry.number.startsWith(prefix))
    .reduce((max, entry) => Math.max(max, Number(entry.number.slice(prefix.length)) || 0), 0)
  const entry = {
    id: `JE-${nextSequence(d, 'JE', d.journalEntries)}`,
    number: `${prefix}${String(last + 1).padStart(3, '0')}`,
    status: 'posted', postedInApp: true, postingRate: 1,
    type, eventDate: date, postingDate: date, period,
    description, reference, currency: 'PLN', attachments: [], lines,
  }
  d.journalEntries.push(entry)
  applyLinesToAccountBalances(d, lines, 1)
  return entry
}

function periodOpen(d, date) {
  const period = d.periods.find((item) => item.id === date.slice(0, 7))
  return Boolean(period && period.status === 'open')
}

function invoiceStatus(inv) {
  if (inv.status === 'ready') return { text: 'Gotowa do wysłania', tone: 'warn', glyph: 'triangle-alert' }
  if (inv.status === 'paid') return { text: 'Zapłacona', tone: 'ok', glyph: 'circle-check' }
  if ((inv.paid || 0) > EPS) return { text: 'Zapłacona częściowo', tone: 'info', glyph: 'clock' }
  return { text: 'Wysłana', tone: 'info', glyph: 'dot' }
}
const paymentStatus = (pay) => (pay.status === 'posted' ? { text: 'Zaksięgowana', tone: 'ok', glyph: 'circle-check' } : { text: 'Do rozliczenia', tone: 'warn', glyph: 'triangle-alert' })
const fxStatus = (fx) => (fx.status === 'posted' ? { text: 'Zaksięgowano', tone: 'ok', glyph: 'circle-check' } : { text: 'Do zaksięgowania', tone: 'warn', glyph: 'triangle-alert' })
const statusPill = (status) => pill(status.text, status.tone, status.glyph)

function openInvoicesFor(d, customer, currency) {
  return d.salesInvoices
    .filter((inv) => inv.customer === customer && inv.currency === currency && inv.status === 'sent' && invoiceOpen(inv) > EPS)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
}

function autoAllocate(d, pay, invoices) {
  let rest = pay.amount
  const allocations = {}
  invoices.forEach((inv) => {
    const part = Math.min(invoiceOpen(inv), rest)
    allocations[inv.id] = round2(part)
    rest = round2(rest - part)
  })
  return allocations
}

function draftPaymentFor(d, inv) {
  return d.payments.find((pay) => pay.status === 'draft' && pay.customer === inv.customer && pay.currency === inv.currency)
}

/* ── Sorting ────────────────────────────────────────────────────── */
function sortHead(state, table, key, label, cls = '') {
  const current = state.sort?.[table]
  const active = current && current.key === key
  const aria = active ? (current.dir === 'desc' ? 'descending' : 'ascending') : 'none'
  return `<th${cls ? ` class="${cls}"` : ''}><button class="sort" type="button" data-action="sort" data-table="${table}" data-key="${key}" aria-sort="${aria}">${escapeHtml(label)} ${icon('chevrons-up-down')}</button></th>`
}

function sortRows(rows, state, table, getters) {
  const current = state.sort?.[table]
  if (!current || !getters[current.key]) return rows
  const get = getters[current.key]
  const sorted = [...rows].sort((a, b) => {
    const left = get(a)
    const right = get(b)
    return typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right), 'pl', { numeric: true })
  })
  return current.dir === 'desc' ? sorted.reverse() : sorted
}

function sortAction(ctx, event, element) {
  const table = element.getAttribute('data-table')
  const key = element.getAttribute('data-key')
  ctx.state.sort ??= {}
  const current = ctx.state.sort[table]
  ctx.state.sort[table] = { key, dir: current && current.key === key && current.dir === 'asc' ? 'desc' : 'asc' }
  rerender(ctx)
}

function rerender(ctx) {
  ctx.state.keepScroll = true
  ctx.refresh()
}

/* While the page body is being replaced the browser may fire change and focusout on the removed inputs; handlers skip them. */
let replacing = false

function beginRender(ctx) {
  replacing = true
  queueMicrotask(() => { replacing = false })
  ensureData()
  ctx.data = store.get()
  ctx.keepScroll = Boolean(ctx.state.keepScroll)
  ctx.state.keepScroll = false
  const key = ctx.params.id ?? ''
  if (ctx.state.recordId !== key) {
    ctx.state.recordId = key
    ctx.state.sort = {}
  }
}

function notFound(title, text) {
  return `<div class="v-receivables fin-stack">
    <div class="fin-head"><div class="fin-head-text"><div><h1>${escapeHtml(title)}</h1></div></div>
      <div class="fin-head-actions"><a class="btn btn-outline" href="#/naleznosci">Należności</a></div></div>
    <div class="fin-empty">${escapeHtml(text)}</div></div>`
}

/* ── Registry: /naleznosci ──────────────────────────────────────── */
const GROUPS = [
  { kind: 'invoice', tab: 'invoices', label: 'Faktury sprzedaży', count: (n) => plural(n, 'faktura', 'faktury', 'faktur') },
  { kind: 'payment', tab: 'payments', label: 'Wpłaty klientów', count: (n) => plural(n, 'wpłata', 'wpłaty', 'wpłat') },
  { kind: 'fx', tab: 'fx', label: 'Różnice kursowe', count: (n) => plural(n, 'rozliczenie', 'rozliczenia', 'rozliczeń') },
]
const TABS = [['all', 'Wszystkie'], ['invoices', 'Faktury'], ['payments', 'Wpłaty'], ['fx', 'Różnice kursowe']]

function registryRows(d) {
  const invoices = d.salesInvoices.map((inv) => ({
    kind: 'invoice', id: inv.id, doc: inv.number, route: `/naleznosci/faktura/${inv.id}`, customer: inv.customer,
    date: inv.issueDate, due: inv.dueDate, amount: invoiceTotal(inv), currency: inv.currency, open: invoiceOpen(inv), status: invoiceStatus(inv),
  }))
  const payments = d.payments.map((pay) => {
    const model = paymentModel(d, pay)
    return {
      kind: 'payment', id: pay.id, doc: `Wpłata ${pay.id}`, route: `/naleznosci/rozliczenie/${pay.id}`, customer: pay.customer,
      date: pay.date, due: '', amount: pay.amount, currency: pay.currency, open: pay.status === 'posted' ? 0 : Math.max(0, model.rest), status: paymentStatus(pay),
    }
  })
  const settlements = d.fxSettlements.map((fx) => {
    const model = fxModel(d, fx)
    return model && {
      kind: 'fx', id: fx.id, doc: `Różnica kursowa ${model.inv.number}`, route: `/naleznosci/kurs/${fx.id}`, customer: model.inv.customer,
      date: fx.paymentDate, due: '', amount: model.diff, currency: 'PLN', open: null, status: fxStatus(fx), signed: true,
    }
  }).filter(Boolean)
  return [...invoices, ...payments, ...settlements]
}

const REGISTRY_SORT = {
  doc: (row) => row.doc, customer: (row) => row.customer, date: (row) => row.date, due: (row) => row.due,
  amount: (row) => row.amount, open: (row) => row.open ?? -1, status: (row) => row.status.text,
}

defineView({
  route: '/naleznosci',
  nav: 'receivables',
  title: 'Należności',
  crumb: 'Należności',
  render(ctx) {
    beginRender(ctx)
    const d = ctx.data
    const state = ctx.state
    state.tab ??= 'all'
    state.query ??= ''
    state.collapsed ??= {}
    const query = state.query.trim().toLowerCase()
    const all = registryRows(d).filter((row) => !query || `${row.doc} ${row.customer}`.toLowerCase().includes(query))
    const groups = GROUPS.filter((group) => state.tab === 'all' || state.tab === group.tab)
    let shown = 0
    const body = groups.map((group) => {
      const rows = sortRows(all.filter((row) => row.kind === group.kind), state, 'registry', REGISTRY_SORT)
      if (!rows.length) return ''
      shown += rows.length
      const collapsed = Boolean(state.collapsed[group.kind])
      const band = `<tr class="group"><td colspan="2"><button class="caret" type="button" data-action="group:toggle" data-kind="${group.kind}" aria-expanded="${!collapsed}">${icon(collapsed ? 'caret-up' : 'caret-down')}${group.label}</button></td><td class="count" colspan="5">${group.count(rows.length)}</td></tr>`
      const lines = collapsed ? '' : rows.map((row) => `<tr>
        <td class="name"><a href="#${row.route}">${escapeHtml(row.doc)}</a></td>
        <td>${escapeHtml(row.customer)}</td>
        <td class="num">${fmt.dateShortYear(row.date)}</td>
        <td class="num">${row.due ? fmt.dateShortYear(row.due) : ''}</td>
        <td class="val num">${fmt.money(row.amount, row.currency, { sign: row.signed })}</td>
        <td class="val num">${row.open === null ? '' : fmt.money(row.open, row.currency)}</td>
        <td class="c5">${statusPill(row.status)}</td>
      </tr>`).join('')
      return band + lines
    }).join('')
    return `<div class="v-receivables rcv-registry fin-stack">
      <div class="fin-head">
        <div class="fin-head-text"><span class="fin-head-icon" aria-hidden="true">${icon('wallet-cards')}</span><div><h1>Należności</h1></div></div>
        <div class="fin-head-actions">
          <button class="btn btn-outline" type="button" data-action="payment:new">${icon('wallet-cards')} Zarejestruj wpłatę</button>
          <button class="btn btn-primary" type="button" data-action="invoice:new">${icon('plus')} Dodaj fakturę</button>
        </div>
      </div>
      <div class="fin-toolbar">
        <div class="fin-tabs" role="tablist">${TABS.map(([id, label]) => `<button type="button" role="tab" data-action="tab" data-tab="${id}" aria-selected="${state.tab === id}">${label}</button>`).join('')}</div>
        <div class="fin-toolbar-right">
          <label class="fin-search w">${icon('search')}<input class="plain-input" type="text" placeholder="Szukaj dokumentu lub klienta" aria-label="Szukaj dokumentu lub klienta" value="${escapeHtml(state.query)}" data-change="search" data-live data-focus="search"></label>
        </div>
      </div>
      <div class="reg-table">
        <table class="fin-table">
          <thead><tr>
            ${sortHead(state, 'registry', 'doc', 'Dokument')}
            ${sortHead(state, 'registry', 'customer', 'Klient')}
            ${sortHead(state, 'registry', 'date', 'Data')}
            ${sortHead(state, 'registry', 'due', 'Termin płatności')}
            ${sortHead(state, 'registry', 'amount', 'Kwota', 'val')}
            ${sortHead(state, 'registry', 'open', 'Pozostało', 'val')}
            ${sortHead(state, 'registry', 'status', 'Status', 'c5')}
          </tr></thead>
          <tbody>${body || '<tr><td colspan="7"><div class="fin-empty">Brak dokumentów dla tych kryteriów</div></td></tr>'}</tbody>
        </table>
        <div class="fin-table-foot"><span>Wyświetlono ${plural(shown, 'dokument', 'dokumenty', 'dokumentów')}</span></div>
      </div>
    </div>`
  },
  mount(root, ctx) {
    if (!ctx.state.focusSearch) return
    ctx.state.focusSearch = false
    const input = root.querySelector('[data-focus="search"]')
    if (input) {
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    }
  },
  actions: {
    sort: sortAction,
    tab(ctx, event, element) {
      ctx.state.tab = element.getAttribute('data-tab')
      rerender(ctx)
    },
    search(ctx, event, element) {
      if (replacing) return
      ctx.state.query = element.value
      ctx.state.focusSearch = true
      rerender(ctx)
    },
    'group:toggle'(ctx, event, element) {
      const kind = element.getAttribute('data-kind')
      ctx.state.collapsed[kind] = !ctx.state.collapsed[kind]
      rerender(ctx)
    },
    'invoice:new': () => openInvoiceDialog(),
    'payment:new': () => openPaymentDialog(),
  },
})

function currencyOptions(d) {
  return d.currencies.filter((cur) => cur.status === 'Aktywna').map((cur) => cur.code)
}

function openInvoiceDialog() {
  const d = store.get()
  const customers = customersOf(d)
  openDialog({
    title: 'Dodaj fakturę',
    subtitle: 'Faktura sprzedaży',
    width: 600,
    body: `<div class="v-receivables rcv-dialog">
      <div class="fin-form-grid c2">
        <div class="fin-field"><label for="rcv-inv-customer">Klient *</label>${selectHtml({ model: 'customer', options: customers, value: customers[0] }).replace('<select ', '<select id="rcv-inv-customer" ')}</div>
        <div class="fin-field"><label for="rcv-inv-due">Termin płatności *</label>${selectHtml({ model: 'due', options: [7, 14, 21, 30].map((days) => [addDays(d.today, days), fmt.date(addDays(d.today, days))]), value: addDays(d.today, 14) }).replace('<select ', '<select id="rcv-inv-due" ')}</div>
      </div>
      <div class="fin-field"><label for="rcv-inv-item">Pozycja *</label><input id="rcv-inv-item" class="fin-input native" data-model="item" placeholder="Nazwa usługi lub towaru"></div>
      <div class="fin-form-grid c2">
        <div class="fin-field"><label for="rcv-inv-amount">Kwota *</label><input id="rcv-inv-amount" class="fin-input native right num" data-model="amount" inputmode="decimal" placeholder="0,00"></div>
        <div class="fin-field"><label for="rcv-inv-currency">Waluta *</label>${selectHtml({ model: 'currency', options: currencyOptions(d), value: 'EUR' }).replace('<select ', '<select id="rcv-inv-currency" ')}</div>
      </div>
    </div>`,
    footer: dialogFooter({ primary: 'Dodaj fakturę', primaryAction: 'invoice:create' }),
    actions: {
      'invoice:create'(ctx) {
        const form = ctx.dialogState.form
        const amount = round2(fmt.parseNumber(form.amount))
        if (!String(form.item || '').trim() || amount <= 0) {
          toast('Uzupełnij pozycję i kwotę faktury.', 'error')
          return
        }
        let created = null
        store.update((draft) => {
          const sequence = draft.salesInvoices.reduce((max, inv) => Math.max(max, Number(inv.id.split('-').pop()) || 0), 0) + 1
          const code = String(sequence).padStart(3, '0')
          const year = draft.today.slice(0, 4)
          created = {
            id: `FS-${year}-${code}`, number: `FS/${year}/${code}`, customer: form.customer, issueDate: draft.today, dueDate: form.due,
            currency: form.currency, rate: draft.currencies.find((cur) => cur.code === form.currency)?.rate ?? 1, status: 'ready',
            lines: [{ description: form.item.trim(), account: '700-01', amount }], orderId: null, paid: 0,
          }
          draft.salesInvoices.unshift(created)
        })
        audit(`Dodano fakturę ${created.number}`, 'Faktura sprzedaży', 'Zapisano', { route: `/naleznosci/faktura/${created.id}` })
        ctx.close()
        toast(`Faktura ${created.number} dodana.`, 'success')
        navigate(`/naleznosci/faktura/${created.id}`)
      },
    },
  })
}

function openPaymentDialog(preset = {}) {
  const d = store.get()
  const customers = customersOf(d)
  const currency = preset.currency || 'EUR'
  const rateOf = (code) => fmt.rate(d.currencies.find((cur) => cur.code === code)?.rate ?? 1)
  openDialog({
    title: 'Zarejestruj wpłatę',
    subtitle: 'Przelew od klienta',
    width: 600,
    body: `<div class="v-receivables rcv-dialog">
      <div class="fin-form-grid c2">
        <div class="fin-field"><label for="rcv-pay-customer">Klient *</label>${selectHtml({ model: 'customer', options: customers, value: preset.customer || customers[0] }).replace('<select ', '<select id="rcv-pay-customer" ')}</div>
        <div class="fin-field"><label for="rcv-pay-date">Data wpłaty *</label>${selectHtml({ model: 'date', options: recentDays(d.today).map((iso) => [iso, fmt.date(iso)]), value: d.today }).replace('<select ', '<select id="rcv-pay-date" ')}</div>
      </div>
      <div class="fin-form-grid c3">
        <div class="fin-field"><label for="rcv-pay-amount">Kwota *</label><input id="rcv-pay-amount" class="fin-input native right num" data-model="amount" inputmode="decimal" placeholder="0,00" value="${preset.amount ? fmt.number(preset.amount) : ''}"></div>
        <div class="fin-field"><label for="rcv-pay-currency">Waluta *</label>${selectHtml({ model: 'currency', options: currencyOptions(d), value: currency }).replace('<select ', '<select id="rcv-pay-currency" ')}</div>
        <div class="fin-field"><label for="rcv-pay-rate">Kurs do PLN *</label><input id="rcv-pay-rate" class="fin-input native right num" data-model="rate" inputmode="decimal" value="${rateOf(currency)}"></div>
      </div>
    </div>`,
    footer: dialogFooter({ primary: 'Zarejestruj wpłatę', primaryAction: 'payment:create' }),
    mount(root, ctx) {
      const select = root.querySelector('#rcv-pay-currency')
      const rate = root.querySelector('#rcv-pay-rate')
      select.addEventListener('change', () => {
        rate.value = rateOf(select.value)
        ctx.dialogState.form.rate = rate.value
      })
    },
    actions: {
      'payment:create'(ctx) {
        const form = ctx.dialogState.form
        const amount = round2(fmt.parseNumber(form.amount))
        const rate = fmt.parseNumber(form.rate)
        if (amount <= 0 || rate <= 0) {
          toast('Podaj kwotę i kurs wpłaty.', 'error')
          return
        }
        let created = null
        store.update((draft) => {
          created = { id: `PAY-${nextSequence(draft, 'PAY', draft.payments)}`, customer: form.customer, date: form.date, currency: form.currency, amount, rate: form.currency === 'PLN' ? 1 : rate, allocations: {}, overpaymentMode: 'account', status: 'draft' }
          created.allocations = autoAllocate(draft, created, openInvoicesFor(draft, created.customer, created.currency))
          draft.payments.push(created)
        })
        audit(`Zarejestrowano wpłatę ${created.id}`, 'Wpłata klienta', 'Zapisano', { route: `/naleznosci/rozliczenie/${created.id}` })
        ctx.close()
        toast('Wpłata zarejestrowana.', 'success')
        navigate(`/naleznosci/rozliczenie/${created.id}`)
      },
    },
  })
}

/* ── Sales invoice: /naleznosci/faktura/:id ─────────────────────── */
defineView({
  route: '/naleznosci/faktura/:id',
  nav: 'receivables',
  title: 'Faktura sprzedaży',
  crumb: 'Faktura sprzedaży',
  render(ctx) {
    beginRender(ctx)
    const d = ctx.data
    const inv = findInvoice(d, ctx.params.id)
    if (!inv) return notFound('Faktura sprzedaży', 'Nie znaleziono faktury')
    const state = ctx.state
    const editable = inv.status === 'ready'
    const total = invoiceTotal(inv)
    const open = invoiceOpen(inv)
    const currency = d.currencies.find((cur) => cur.code === inv.currency)
    const draftPayment = draftPaymentFor(d, inv)
    const relatedPayments = d.payments.filter((pay) => pay.status === 'posted' && (pay.allocations[inv.id] || 0) > EPS)
    const settlements = d.fxSettlements.filter((fx) => fx.invoiceId === inv.id)
    const revenueAccounts = d.accounts.filter((acc) => acc.type === 'Przychody').map((acc) => [acc.number, `${acc.number} ${acc.name}`])
    const lines = sortRows(inv.lines.map((line, index) => ({ line, index })), state, 'items', {
      description: (row) => row.line.description, account: (row) => row.line.account, currency: () => inv.currency, amount: (row) => row.line.amount,
    })
    const primary = editable
      ? `<button class="btn btn-primary" type="button" data-action="invoice:send">${icon('send')} Wyślij fakturę</button>`
      : inv.status === 'sent' && draftPayment
        ? `<a class="btn btn-primary" href="#/naleznosci/rozliczenie/${draftPayment.id}">Rozlicz wpłatę</a>`
        : inv.status === 'sent'
          ? `<button class="btn btn-primary" type="button" data-action="payment:new">Zarejestruj wpłatę</button>`
          : ''
    const field = (label, control, value) => editable
      ? `<div class="fin-field"><label>${label} *</label>${control}</div>`
      : `<div class="fin-field"><span class="label">${label}</span><span class="static">${escapeHtml(value)}</span></div>`
    return `<div class="v-receivables rcv-invoice fin-stack">
      <div class="fin-head">
        <div class="fin-head-text"><div><h1>Faktura sprzedaży</h1><p data-out="subtitle">${escapeHtml(inv.number)}, ${escapeHtml(inv.customer)}</p></div></div>
        <div class="fin-head-actions">${statusPill(invoiceStatus(inv))}${primary}</div>
      </div>
      <section class="fin-section">
        <div class="fin-section-head"><h2 class="fin-section-title">${icon('file-text')}Dane faktury</h2></div>
        <div class="fin-form-grid c4">
          ${field('Klient', selectHtml({ change: 'invoice:set', options: customersOf(d), value: inv.customer }).replace('<select ', '<select data-field="customer" aria-label="Klient" '), inv.customer)}
          ${field('Numer faktury', `<input class="fin-input native" data-change="invoice:set" data-live data-field="number" aria-label="Numer faktury" value="${escapeHtml(inv.number)}">`, inv.number)}
          ${field('Data wystawienia', dateSelect(inv.issueDate, 'invoice:set', recentDays(d.today), 'data-field="issueDate" aria-label="Data wystawienia"'), fmt.date(inv.issueDate))}
          ${field('Termin płatności', dateSelect(inv.dueDate, 'invoice:set', [7, 14, 21, 30].map((days) => addDays(inv.issueDate, days)), 'data-field="dueDate" aria-label="Termin płatności"'), fmt.date(inv.dueDate))}
        </div>
      </section>
      <section class="fin-section">
        <div class="fin-section-head"><h2 class="fin-section-title">${icon('file-text')}Pozycje sprzedaży</h2></div>
        <table class="fin-table edit rcv-items${editable ? '' : ' ro'}">
          <thead><tr>
            ${sortHead(state, 'items', 'description', 'Pozycja')}
            ${sortHead(state, 'items', 'account', editable ? 'Konto przychodu *' : 'Konto przychodu', 'w-acc')}
            ${sortHead(state, 'items', 'currency', 'Waluta')}
            ${sortHead(state, 'items', 'amount', `Kwota (${inv.currency})`, 'right')}
          </tr></thead>
          <tbody>${lines.map(({ line, index }) => `<tr>
            <td>${escapeHtml(line.description)}</td>
            <td class="w-acc">${editable ? selectHtml({ change: 'invoice:account', options: revenueAccounts, value: line.account }).replace('<select ', `<select data-line="${index}" aria-label="Konto przychodu" `) : escapeHtml(accountLabel(d, line.account).replace(' / ', ' '))}</td>
            <td>${inv.currency}</td>
            <td class="right num">${fmt.number(line.amount)}</td>
          </tr>`).join('')}</tbody>
        </table>
        <div class="fin-sum-row"><span>Do zapłaty</span><span class="big num">${fmt.money(total, inv.currency)}</span></div>
      </section>
      <div class="fin-grid-main-aside">
        <section class="fin-section">
          <div class="fin-section-head"><h2 class="fin-section-title">${icon('file-text')}Przeliczenie do księgi</h2></div>
          <div class="fin-stats rcv-stats">
            <div class="fin-stat"><span class="l">Kurs ${inv.currency}/PLN</span><span class="v lg num">${fmt.rate(inv.rate)}</span></div>
            <div class="fin-stat"><span class="l">Wartość w PLN</span><span class="v lg num">${fmt.number(total * inv.rate)}</span></div>
            <div class="fin-stat"><span class="l">Źródło kursu</span><span class="v lg">${escapeHtml(currency?.source ?? 'Ręczny')}</span></div>
          </div>
          <div class="fin-row"><a class="btn btn-outline" href="#/waluty">Szczegóły kursu</a>${inv.orderId ? `<span class="muted">Zamówienie ${escapeHtml(inv.orderId)}</span>` : ''}</div>
        </section>
        <aside class="fin-section">
          <div class="fin-section-head"><h2 class="fin-section-title">${icon('wallet-cards')}Rozliczenie</h2></div>
          <div class="fin-kv dense">
            <div><span>Zapłacono</span><span class="num">${fmt.money(inv.paid || 0, inv.currency)}</span></div>
            <div><span>Pozostało</span><span class="num">${fmt.money(open, inv.currency)}</span></div>
            ${inv.sentOn ? `<div><span>Wysłano</span><span class="num">${fmt.dateShortYear(inv.sentOn)}</span></div>` : ''}
            ${relatedPayments.map((pay) => `<div><span>Wpłata z ${fmt.dateShort(pay.date)}</span><a class="fin-link u" href="#/naleznosci/rozliczenie/${pay.id}">${pay.id}</a></div>`).join('')}
          </div>
          ${settlements.map((fx) => `<a class="btn btn-outline btn-block" href="#/naleznosci/kurs/${fx.id}">Rozliczenie kursowe${settlements.length > 1 ? ` ${fx.id}` : ''}</a>`).join('')}
        </aside>
      </div>
    </div>`
  },
  actions: {
    sort: sortAction,
    'invoice:set'(ctx, event, element) {
      if (replacing) return
      const field = element.getAttribute('data-field')
      const value = element.value.trim()
      const current = findInvoice(store.get(), ctx.params.id)
      if (!value) {
        if (event.type === 'change') element.value = current[field]
        return
      }
      store.update((d) => {
        const inv = findInvoice(d, ctx.params.id)
        inv[field] = value
        if (field === 'issueDate' && inv.dueDate < value) inv.dueDate = addDays(value, 14)
      })
      if (field === 'issueDate') {
        rerender(ctx)
        return
      }
      const subtitle = ctx.root.querySelector('[data-out="subtitle"]')
      if (subtitle) subtitle.textContent = `${current.number}, ${current.customer}`
    },
    'invoice:account'(ctx, event, element) {
      store.update((d) => { findInvoice(d, ctx.params.id).lines[Number(element.getAttribute('data-line'))].account = element.value })
    },
    'invoice:send'(ctx) {
      let inv = null
      store.update((d) => {
        inv = findInvoice(d, ctx.params.id)
        inv.status = 'sent'
        inv.sentOn = d.today
      })
      audit(`Wysłano fakturę ${inv.number}`, 'Faktura sprzedaży', 'Wysłano', { route: `/naleznosci/faktura/${inv.id}` })
      toast(`Faktura ${inv.number} wysłana do klienta.`, 'success')
      const payment = draftPaymentFor(store.get(), inv)
      if (payment) navigate(`/naleznosci/rozliczenie/${payment.id}`)
      else ctx.refresh()
    },
    'payment:new'(ctx) {
      const inv = findInvoice(ctx.data, ctx.params.id)
      openPaymentDialog({ customer: inv.customer, currency: inv.currency, amount: invoiceOpen(inv) })
    },
  },
})

/* ── Payment allocation: /naleznosci/rozliczenie/:id ────────────── */
function paymentModel(d, pay) {
  const posted = pay.status === 'posted'
  const rows = Object.keys(pay.allocations).map((id) => {
    const inv = findInvoice(d, id)
    if (!inv) return null
    const open = posted ? pay.openBefore?.[id] ?? pay.allocations[id] : invoiceOpen(inv)
    const alloc = posted ? pay.allocations[id] : Math.min(Math.max(Number(pay.allocations[id]) || 0, 0), open)
    return { inv, open, alloc, after: round2(open - alloc) }
  }).filter(Boolean)
  const due = round2(sum(rows, (row) => row.open))
  const assigned = round2(sum(rows, (row) => row.alloc))
  const rest = round2(pay.amount - assigned)
  const remaining = round2(sum(rows, (row) => row.after))
  const exceeded = rest < -EPS
  const overpayment = !exceeded && rest > EPS && remaining < EPS ? rest : 0
  const unassigned = !exceeded && !overpayment ? Math.max(rest, 0) : 0
  const partial = !overpayment && remaining > EPS
  return {
    pay, posted, rows, due, assigned, rest, remaining, exceeded, overpayment, unassigned, partial,
    ready: !exceeded && unassigned < EPS,
    kind: overpayment ? 'Wpłata z nadpłatą' : partial ? 'Wpłata częściowa' : 'Wpłata pełna',
    title: partial ? 'Wpłata częściowa' : 'Rozliczenie wpłaty',
    share: pay.amount > 0 ? Math.min(100, Math.max(0, Math.round((assigned / pay.amount) * 100))) : 0,
  }
}

const OVERPAYMENT_MODES = [['account', 'Pozostaw na koncie klienta'], ['refund', 'Zwróć klientowi']]

/* Regions that change while the allocation is edited; rendered once and patched in place on every keystroke. */
function paymentRegions(d, m) {
  const pay = m.pay
  const cur = pay.currency
  const state = m.exceeded
    ? pill('Przypisano więcej niż wpłata', 'err', 'circle-alert')
    : m.posted
      ? pill('Zaksięgowana', 'ok', 'circle-check')
      : m.ready
        ? pill('Gotowe do zaksięgowania', 'ok', 'circle-check')
        : pill('Wpłata nie jest w pełni przypisana', 'warn', 'triangle-alert')
  const entry = pay.journalEntryId ? d.journalEntries.find((item) => item.id === pay.journalEntryId) : null
  const settlements = d.fxSettlements.filter((fx) => fx.paymentId === pay.id)
  const regions = {
    head: `<div class="fin-head-text"><div><h1>${m.title}</h1><p>${escapeHtml(pay.customer)}, przelew ${fmt.money(pay.amount, cur, { decimals: Number.isInteger(pay.amount) ? 0 : 2 })}</p></div></div>
      <div class="fin-head-actions">${m.posted
        ? `${entry ? `<a class="btn btn-outline" href="#/ksiega/zapis/${entry.id}">Zapis ${escapeHtml(entry.number)}</a>` : ''}`
        : `<button class="btn btn-primary" type="button" data-action="payment:post" ${m.ready ? '' : 'disabled'}>Zaksięguj wpłatę</button>`}</div>`,
    kind: m.kind,
    kpis: `<div class="fin-grid-3">
        <div class="fin-kpi"><div class="h"><span>Kwota wpłaty</span>${icon('wallet-cards')}</div><div class="v num">${fmt.money(pay.amount, cur)}</div></div>
        <div class="fin-kpi"><div class="h"><span>Przypisano do faktur</span>${icon('file-text')}</div><div class="v num">${fmt.money(m.assigned, cur)}</div></div>
        <div class="fin-kpi"><div class="h"><span>${m.overpayment ? 'Nadpłata' : 'Nieprzypisane'}</span>${icon('clock')}</div><div class="v num">${fmt.money(m.overpayment || m.rest, cur)}</div></div>
      </div>
      <div class="fin-bar rcv-progress" role="progressbar" aria-label="Część wpłaty przypisana do faktur" aria-valuenow="${m.share}" aria-valuemin="0" aria-valuemax="100"><i style="width:${m.share}%"></i></div>`,
    count: plural(m.rows.length, 'faktura', 'faktury', 'faktur'),
    foot: `<span class="num">Łącznie do zapłaty: ${fmt.money(m.due, cur)}</span>`,
    lower: `<section class="fin-section rcv-overpay">
        ${m.overpayment
          ? `<div class="fin-section-head"><h2 class="fin-section-title">${icon('arrow-left-right')}Nadpłata klienta</h2></div>
            <div class="fin-field"><label for="rcv-overpayment-mode">Sposób rozliczenia nadpłaty${m.posted ? '' : ' *'}</label>${m.posted
              ? `<span class="static">${OVERPAYMENT_MODES.find(([id]) => id === pay.overpaymentMode)?.[1] ?? ''}</span>`
              : selectHtml({ change: 'payment:mode', options: OVERPAYMENT_MODES, value: pay.overpaymentMode }).replace('<select ', '<select id="rcv-overpayment-mode" ')}</div>`
          : `<div class="fin-section-head"><h2 class="fin-section-title">${icon('arrow-left-right')}Pozostało na fakturach</h2><span class="big num">${fmt.money(m.remaining, cur)}</span></div>
            <div class="rows">${m.rows.map((row) => {
              const total = invoiceTotal(row.inv)
              const share = total > 0 ? Math.round((row.after / total) * 100) : 0
              return `<div><div class="fin-between"><button class="fin-link u rcv-linklike" type="button" data-action="invoice:preview" data-id="${row.inv.id}">${escapeHtml(row.inv.number)}</button><span class="num">${fmt.money(row.after, cur)}</span></div>
                <div class="fin-bar" role="progressbar" aria-label="${escapeHtml(row.inv.number)}, część pozostała do zapłaty" aria-valuenow="${share}" aria-valuemin="0" aria-valuemax="100"><i style="width:${share}%"></i></div></div>`
            }).join('') || '<div class="muted">Brak faktur w rozliczeniu</div>'}</div>`}
      </section>
      <aside class="fin-section rcv-summary">
        <div class="fin-section-head"><h2 class="fin-section-title">${icon('wallet-cards')}Podsumowanie zapisu</h2></div>
        <div class="fin-kv dense">
          <div><span class="small">Kurs ${cur}/PLN</span><span class="num">${fmt.rate(pay.rate)}</span></div>
          <div><span class="small">Wartość w PLN</span><span class="num">${fmt.number(pay.amount * pay.rate)}</span></div>
          <div><span class="small">Rachunek</span><span>${escapeHtml(accountLabel(d, BANK_ACCOUNT).replace(' / ', ' '))}</span></div>
          ${settlements.map((fx) => `<div><span class="small">Różnica kursowa</span><a class="fin-link u" href="#/naleznosci/kurs/${fx.id}">${escapeHtml(findInvoice(d, fx.invoiceId)?.number ?? fx.id)}</a></div>`).join('')}
        </div>
        <div>${state}</div>
      </aside>`,
  }
  m.rows.forEach((row) => { regions[`after:${row.inv.id}`] = fmt.number(row.after) })
  return regions
}

function patchRegions(root, regions) {
  root.querySelectorAll('[data-out]').forEach((element) => {
    const html = regions[element.getAttribute('data-out')]
    if (html !== undefined && element.innerHTML !== html) element.innerHTML = html
  })
}

const PAYMENT_SORT = {
  number: (row) => row.inv.number, due: (row) => row.inv.dueDate, open: (row) => row.open, alloc: (row) => row.alloc, after: (row) => row.after,
}

defineView({
  route: '/naleznosci/rozliczenie/:id',
  nav: 'receivables',
  title: (ctx) => paymentTitle(ctx),
  crumb: (ctx) => paymentTitle(ctx),
  render(ctx) {
    beginRender(ctx)
    const d = ctx.data
    const pay = findPayment(d, ctx.params.id)
    if (!pay) return notFound('Rozliczenie wpłaty', 'Nie znaleziono wpłaty')
    const state = ctx.state
    const m = paymentModel(d, pay)
    const regions = paymentRegions(d, m)
    const cur = pay.currency
    const rows = sortRows(m.rows, state, 'alloc', PAYMENT_SORT)
    const out = (key, tag = 'div', cls = '') => `<${tag} data-out="${key}"${cls ? ` class="${cls}"` : ''}>${regions[key]}</${tag}>`
    return `<div class="v-receivables rcv-payment fin-stack">
      ${out('head', 'div', 'fin-head')}
      <div class="fin-form-grid c4">
        ${m.posted
          ? `<div class="fin-field"><span class="label">Klient</span><span class="static">${escapeHtml(pay.customer)}</span></div>
            <div class="fin-field"><span class="label">Data księgowania</span><span class="static num">${fmt.date(pay.date)}</span></div>`
          : `<div class="fin-field"><label for="rcv-customer">Klient *</label>${selectHtml({ change: 'payment:customer', options: customersOf(d), value: pay.customer }).replace('<select ', '<select id="rcv-customer" ')}</div>
            <div class="fin-field"><label for="rcv-date">Data księgowania *</label>${dateSelect(pay.date, 'payment:date', recentDays(d.today), 'id="rcv-date"')}</div>`}
        <div class="fin-field"><span class="label">Waluta wpłaty</span><span class="static">${cur}</span></div>
        <div class="fin-field"><span class="label">Rodzaj rozliczenia</span>${out('kind', 'span', 'static')}</div>
      </div>
      ${out('kpis', 'div', 'fin-stack-sm')}
      <section class="fin-section rcv-alloc">
        <div class="fin-section-head">
          <h2 class="fin-section-title">${icon('file-text')}Przypisanie wpłaty do faktur</h2>
          <div class="fin-section-actions">${m.posted ? '' : '<button class="btn btn-outline" type="button" data-action="invoices:pick">Wybierz faktury</button>'}${out('count', 'span', 'muted')}</div>
        </div>
        <table class="fin-table edit${m.posted ? ' ro' : ''}">
          <thead><tr>
            ${sortHead(state, 'alloc', 'number', 'Faktura')}
            ${sortHead(state, 'alloc', 'due', 'Termin płatności')}
            ${sortHead(state, 'alloc', 'open', `Do zapłaty (${cur})`, 'right')}
            ${sortHead(state, 'alloc', 'alloc', `Przypisz (${cur})${m.posted ? '' : ' *'}`, 'right w-in')}
            ${sortHead(state, 'alloc', 'after', `Saldo po (${cur})`, 'right')}
          </tr></thead>
          <tbody>${rows.map((row) => `<tr>
            <td><button class="link u rcv-linklike" type="button" data-action="invoice:preview" data-id="${row.inv.id}">${escapeHtml(row.inv.number)}</button></td>
            <td class="num">${fmt.dateShortYear(row.inv.dueDate)}</td>
            <td class="right num">${fmt.number(row.open)}</td>
            <td class="w-in right num">${m.posted ? fmt.number(row.alloc) : `<input class="fin-input native right num" inputmode="decimal" aria-label="Kwota przypisana do ${escapeHtml(row.inv.number)}" data-change="alloc:edit" data-live data-alloc="${row.inv.id}" value="${fmt.number(row.alloc)}">`}</td>
            <td class="right num" data-out="after:${row.inv.id}">${regions[`after:${row.inv.id}`]}</td>
          </tr>`).join('') || '<tr><td colspan="5"><div class="fin-empty">Brak faktur w rozliczeniu</div></td></tr>'}</tbody>
        </table>
        ${out('foot', 'div', 'fin-table-foot')}
      </section>
      ${out('lower', 'div', 'fin-grid-main-aside')}
    </div>`
  },
  mount(root, ctx) {
    root.addEventListener('focusout', (event) => {
      const input = event.target.closest?.('[data-alloc]')
      if (!input || replacing) return
      const pay = findPayment(store.get(), ctx.params.id)
      if (pay) input.value = fmt.number(pay.allocations[input.getAttribute('data-alloc')] || 0)
    })
    root.addEventListener('focusin', (event) => {
      const input = event.target.closest?.('[data-alloc]')
      if (input) input.select()
    })
  },
  actions: {
    sort: sortAction,
    'alloc:edit'(ctx, event, element) {
      if (replacing || !ctx.root.contains(element)) return
      const id = element.getAttribute('data-alloc')
      store.update((d) => {
        const pay = findPayment(d, ctx.params.id)
        const inv = findInvoice(d, id)
        pay.allocations[id] = round2(Math.min(Math.max(fmt.parseNumber(element.value), 0), invoiceOpen(inv)))
      })
      const d = store.get()
      patchRegions(ctx.root, paymentRegions(d, paymentModel(d, findPayment(d, ctx.params.id))))
    },
    'payment:mode'(ctx, event, element) {
      store.update((d) => { findPayment(d, ctx.params.id).overpaymentMode = element.value })
    },
    'payment:date'(ctx, event, element) {
      store.update((d) => { findPayment(d, ctx.params.id).date = element.value })
    },
    'payment:customer'(ctx, event, element) {
      store.update((d) => {
        const pay = findPayment(d, ctx.params.id)
        pay.customer = element.value
        pay.allocations = autoAllocate(d, pay, openInvoicesFor(d, pay.customer, pay.currency))
      })
      rerender(ctx)
    },
    'invoice:preview'(ctx, event, element) {
      openInvoicePreview(element.getAttribute('data-id'))
    },
    'invoices:pick'(ctx) {
      openInvoicePicker(ctx)
    },
    'payment:post'(ctx) {
      const before = store.get()
      const check = paymentModel(before, findPayment(before, ctx.params.id))
      if (!check.ready) {
        toast('Przypisz całą wpłatę przed zaksięgowaniem.', 'error')
        return
      }
      if (!periodOpen(before, check.pay.date)) {
        toast('Okres dla tej daty księgowania jest zamknięty.', 'error')
        return
      }
      let result = null
      store.update((d) => {
        const pay = findPayment(d, ctx.params.id)
        const m = paymentModel(d, pay)
        const value = round2(pay.amount * pay.rate)
        const entry = createJournalEntry(d, {
          date: pay.date, type: 'Wpłata klienta', description: `Wpłata od ${pay.customer}, ${pay.id}`,
          reference: m.rows.filter((row) => row.alloc > EPS).map((row) => row.inv.number).join(', '),
          lines: [
            { account: BANK_ACCOUNT, description: 'Rachunek operacyjny', center: 'Bez centrum', debit: value, credit: 0 },
            { account: CUSTOMER_ACCOUNT, description: pay.customer, center: 'Bez centrum', debit: 0, credit: value },
          ],
        })
        pay.openBefore = {}
        pay.allocations = {}
        const created = []
        m.rows.forEach((row) => {
          pay.openBefore[row.inv.id] = row.open
          pay.allocations[row.inv.id] = row.alloc
          if (row.alloc < EPS) return
          row.inv.paid = round2((row.inv.paid || 0) + row.alloc)
          if (invoiceOpen(row.inv) < EPS) row.inv.status = 'paid'
          if (row.inv.currency === 'PLN' || Math.abs(row.inv.rate - pay.rate) < 1e-9) return
          let fx = d.fxSettlements.find((item) => item.invoiceId === row.inv.id && item.status === 'pending' && !item.paymentId)
          if (!fx) {
            fx = { id: `FX-${nextSequence(d, 'FX', d.fxSettlements)}`, invoiceId: row.inv.id, status: 'pending' }
            d.fxSettlements.push(fx)
          }
          Object.assign(fx, { paymentId: pay.id, amount: row.alloc, paymentDate: pay.date, paymentRate: pay.rate, postingDate: pay.date })
          created.push(fx.id)
        })
        if (m.overpayment && pay.overpaymentMode === 'account') d.customerCredit[pay.customer] = round2((d.customerCredit[pay.customer] || 0) + m.overpayment)
        pay.status = 'posted'
        pay.journalEntryId = entry.id
        pay.overpayment = m.overpayment
        result = { entry, created, pay }
      })
      audit(`Zaksięgowano wpłatę ${result.pay.id}`, 'Wpłata klienta', 'Zapisano', { route: `/naleznosci/rozliczenie/${result.pay.id}` })
      toast(`Wpłata zaksięgowana, zapis ${result.entry.number}.`, 'success')
      if (result.created.length) navigate(`/naleznosci/kurs/${result.created[0]}`)
      else ctx.refresh()
    },
  },
})

function paymentTitle(ctx) {
  const d = store.get()
  const pay = (d.payments || []).find((item) => item.id === ctx.params.id)
  return pay ? paymentModel(d, pay).title : 'Rozliczenie wpłaty'
}

function openInvoicePreview(id) {
  const d = store.get()
  const inv = findInvoice(d, id)
  if (!inv) return
  openDialog({
    title: inv.number,
    subtitle: `Faktura sprzedaży, ${inv.customer}`,
    width: 600,
    body: `<div class="v-receivables rcv-dialog">
      <div class="fin-stats rcv-stats two">
        <div class="fin-stat"><span class="l">Termin płatności</span><span class="v md num">${fmt.date(inv.dueDate)}</span></div>
        <div class="fin-stat"><span class="l">Waluta dokumentu</span><span class="v md">${inv.currency}</span></div>
      </div>
      <div class="fin-stat"><span class="l">Do zapłaty</span><span class="v rcv-big num">${fmt.money(invoiceOpen(inv), inv.currency)}</span></div>
    </div>`,
    footer: `<a class="btn btn-outline" href="#/naleznosci/faktura/${inv.id}">Otwórz fakturę</a><button class="btn btn-primary" type="button" data-primary data-action="dialog:close">Wróć do rozliczenia</button>`,
  })
}

function openInvoicePicker(ctx) {
  const d = store.get()
  const pay = findPayment(d, ctx.params.id)
  const selected = new Set(Object.keys(pay.allocations))
  const candidates = d.salesInvoices
    .filter((inv) => inv.customer === pay.customer && inv.currency === pay.currency && inv.status !== 'ready' && (invoiceOpen(inv) > EPS || selected.has(inv.id)))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
  openDialog({
    title: 'Wybierz faktury',
    subtitle: `Otwarte faktury, ${pay.customer}`,
    width: 600,
    body: `<div class="v-receivables rcv-dialog">
      <div class="rcv-pick">${candidates.map((inv) => `<label>
          <input type="checkbox" class="fin-check native" data-pick="${inv.id}" ${selected.has(inv.id) ? 'checked' : ''}>
          <span class="doc">${escapeHtml(inv.number)}</span>
          <span class="muted num">${fmt.dateShortYear(inv.dueDate)}</span>
          <span class="num">${fmt.money(invoiceOpen(inv), inv.currency)}</span>
        </label>`).join('') || '<div class="fin-empty">Klient nie ma otwartych faktur w tej walucie</div>'}</div>
    </div>`,
    footer: dialogFooter({ primary: 'Zastosuj', primaryAction: 'invoices:apply' }),
    actions: {
      'invoices:apply'(dialogCtx) {
        const picked = [...dialogCtx.dialog.querySelectorAll('[data-pick]:checked')].map((box) => box.getAttribute('data-pick'))
        store.update((draft) => {
          const target = findPayment(draft, ctx.params.id)
          const next = {}
          picked.forEach((id) => { if (target.allocations[id] !== undefined) next[id] = Math.min(target.allocations[id], invoiceOpen(findInvoice(draft, id))) })
          let rest = round2(target.amount - sum(Object.values(next), (value) => value))
          picked.filter((id) => next[id] === undefined).forEach((id) => {
            const part = Math.max(0, Math.min(invoiceOpen(findInvoice(draft, id)), rest))
            next[id] = round2(part)
            rest = round2(rest - part)
          })
          target.allocations = next
        })
        dialogCtx.close()
        toast(`Rozliczenie obejmuje ${plural(picked.length, 'fakturę', 'faktury', 'faktur')}.`)
        rerender(ctx)
      },
    },
  })
}

/* ── Exchange difference: /naleznosci/kurs/:id ──────────────────── */
function fxModel(d, fx) {
  const inv = findInvoice(d, fx.invoiceId)
  if (!inv) return null
  const amount = fx.amount ?? invoiceTotal(inv)
  const invoiceValue = round2(amount * inv.rate)
  const paymentValue = round2(amount * fx.paymentRate)
  const diff = round2(paymentValue - invoiceValue)
  const gain = diff >= 0
  const payment = (fx.paymentId && findPayment(d, fx.paymentId)) || d.payments.find((pay) => pay.customer === inv.customer && pay.currency === inv.currency)
  return {
    fx, inv, amount, invoiceValue, paymentValue, diff, gain, payment,
    debit: fx.debitAccount ?? (gain ? CUSTOMER_ACCOUNT : FX_ACCOUNT),
    credit: fx.creditAccount ?? (gain ? FX_ACCOUNT : CUSTOMER_ACCOUNT),
    posted: fx.status === 'posted',
  }
}

defineView({
  route: '/naleznosci/kurs/:id',
  nav: 'receivables',
  title: 'Rozliczenie kursowe',
  crumb: 'Rozliczenie kursowe',
  render(ctx) {
    beginRender(ctx)
    const d = ctx.data
    const fx = findFx(d, ctx.params.id)
    const m = fx && fxModel(d, fx)
    if (!m) return notFound('Rozliczenie kursowe', 'Nie znaleziono rozliczenia kursowego')
    const state = ctx.state
    const { inv } = m
    const cur = inv.currency
    const value = Math.abs(m.diff)
    const entry = fx.journalEntryId ? d.journalEntries.find((item) => item.id === fx.journalEntryId) : null
    const open = invoiceOpen(inv)
    const accounts = d.accounts.map((acc) => [acc.number, `${acc.number} / ${acc.name}`])
    const compare = sortRows([
      { doc: inv.number, route: `/naleznosci/faktura/${inv.id}`, date: inv.issueDate, amount: m.amount, rate: inv.rate, value: m.invoiceValue },
      { doc: 'Wpłata bankowa', route: m.payment ? `/naleznosci/rozliczenie/${m.payment.id}` : '', date: fx.paymentDate, amount: m.amount, rate: fx.paymentRate, value: m.paymentValue },
    ], state, 'compare', { doc: (row) => row.doc, date: (row) => row.date, amount: (row) => row.amount, rate: (row) => row.rate, value: (row) => row.value })
    const postingLines = sortRows([
      { side: 'debit', account: m.debit, debit: value, credit: 0 },
      { side: 'credit', account: m.credit, debit: 0, credit: value },
    ], state, 'posting', { account: (row) => row.account, debit: (row) => row.debit, credit: (row) => row.credit })
    const status = Math.abs(m.diff) < EPS && !m.posted ? { text: 'Brak różnicy kursowej', tone: 'neutral', glyph: 'dot' } : fxStatus(fx)
    return `<div class="v-receivables rcv-fx fin-stack">
      <div class="fin-head">
        <div class="fin-head-text"><div><h1>Rozliczenie kursowe</h1><p>${escapeHtml(inv.number)}, wpłata w ${cur}</p></div></div>
        <div class="fin-head-actions">${statusPill(status)}${m.posted
          ? (entry ? `<a class="btn btn-outline" href="#/ksiega/zapis/${entry.id}">Zapis ${escapeHtml(entry.number)}</a>` : '')
          : `<button class="btn btn-primary" type="button" data-action="fx:post" ${Math.abs(m.diff) < EPS ? 'disabled' : ''}>Zaksięguj różnicę</button>`}</div>
      </div>
      <div class="fin-form-grid c4 rcv-facts">
        <div class="fin-field"><span class="label">Klient</span><span class="static">${escapeHtml(inv.customer)}</span></div>
        <div class="fin-field"><span class="label">Data wpłaty</span><span class="static num">${fmt.date(fx.paymentDate)}</span></div>
        <div class="fin-field"><span class="label">Waluta rozliczenia</span><span class="static">${cur}</span></div>
        <div class="fin-field"><span class="label">Pozostało do zapłaty</span><span class="static num">${fmt.money(open, cur)}</span></div>
      </div>
      <section class="fin-section rcv-compare">
        <div class="fin-section-head"><h2 class="fin-section-title">${icon('file-text')}Porównanie faktury i wpłaty</h2></div>
        <table class="fin-table">
          <thead><tr>
            ${sortHead(state, 'compare', 'doc', 'Dokument')}
            ${sortHead(state, 'compare', 'date', 'Data')}
            ${sortHead(state, 'compare', 'amount', `Kwota (${cur})`, 'right')}
            ${sortHead(state, 'compare', 'rate', `Kurs ${cur}/PLN`, 'right')}
            ${sortHead(state, 'compare', 'value', 'Wartość (PLN)', 'right')}
          </tr></thead>
          <tbody>${compare.map((row) => `<tr>
            <td>${row.route ? `<a class="link u" href="#${row.route}">${escapeHtml(row.doc)}</a>` : escapeHtml(row.doc)}</td>
            <td class="num">${fmt.dateShortYear(row.date)}</td>
            <td class="right num">${fmt.number(row.amount)}</td>
            <td class="right num">${fmt.rate(row.rate)}</td>
            <td class="right num">${fmt.number(row.value)}</td>
          </tr>`).join('')}</tbody>
        </table>
      </section>
      <div class="fin-grid-main-aside">
        <section class="fin-section rcv-post">
          <div class="fin-section-head"><h2 class="fin-section-title">${icon('file-text')}Księgowanie różnicy</h2></div>
          <div class="fin-form-grid c2">
            ${m.posted
              ? `<div class="fin-field"><span class="label">Data księgowania</span><span class="static num">${fmt.date(fx.postingDate)}</span></div>`
              : `<div class="fin-field"><label for="rcv-fx-date">Data księgowania *</label>${dateSelect(fx.postingDate, 'fx:date', [...recentDays(d.today), fx.paymentDate], 'id="rcv-fx-date"')}</div>`}
            <div class="fin-field"><span class="label">Okres według daty</span><span class="static">${fmt.period(fx.postingDate.slice(0, 7))}</span></div>
          </div>
          <table class="fin-table edit${m.posted ? ' ro' : ''}">
            <thead><tr>
              ${sortHead(state, 'posting', 'account', m.posted ? 'Konto' : 'Konto *', 'w-acc')}
              ${sortHead(state, 'posting', 'debit', 'Winien (PLN)', 'right')}
              ${sortHead(state, 'posting', 'credit', 'Ma (PLN)', 'right')}
            </tr></thead>
            <tbody>${postingLines.map((line) => `<tr>
              <td class="w-acc">${m.posted ? escapeHtml(accountLabel(d, line.account)) : selectHtml({ change: 'fx:account', options: accounts, value: line.account }).replace('<select ', `<select data-side="${line.side}" aria-label="${line.side === 'debit' ? 'Konto po stronie Winien' : 'Konto po stronie Ma'}" `)}</td>
              <td class="right num">${fmt.number(line.debit)}</td><td class="right num">${fmt.number(line.credit)}</td>
            </tr>`).join('')}</tbody>
          </table>
          <div class="fin-between totals"><span class="num">Winien ${fmt.money(value, 'PLN')}</span><span class="num">Ma ${fmt.money(value, 'PLN')}</span><span class="accent num">Różnica ${fmt.money(0, 'PLN')}</span></div>
        </section>
        <aside class="fin-section rcv-gain">
          <div class="fin-section-head"><h2 class="fin-section-title">${icon('file-text')}${m.gain ? 'Zysk kursowy' : 'Strata kursowa'}</h2></div>
          <span class="big num">${fmt.money(m.diff, 'PLN', { sign: true })}</span>
          <hr class="fin-divider" />
          <span>${open < EPS ? 'Faktura rozliczona w całości' : (inv.paid || 0) > EPS ? 'Faktura rozliczona częściowo' : 'Faktura czeka na rozliczenie'}</span>
          <a class="btn btn-outline btn-block" href="#/naleznosci/faktura/${inv.id}">Otwórz fakturę</a>
        </aside>
      </div>
    </div>`
  },
  actions: {
    sort: sortAction,
    'fx:date'(ctx, event, element) {
      store.update((d) => { findFx(d, ctx.params.id).postingDate = element.value })
      rerender(ctx)
    },
    'fx:account'(ctx, event, element) {
      const field = element.getAttribute('data-side') === 'debit' ? 'debitAccount' : 'creditAccount'
      store.update((d) => { findFx(d, ctx.params.id)[field] = element.value })
    },
    'fx:post'(ctx) {
      const before = store.get()
      const check = fxModel(before, findFx(before, ctx.params.id))
      if (check.debit === check.credit) {
        toast('Wybierz dwa różne konta.', 'error')
        return
      }
      if (!periodOpen(before, check.fx.postingDate)) {
        toast('Okres dla tej daty księgowania jest zamknięty.', 'error')
        return
      }
      let entry = null
      store.update((d) => {
        const fx = findFx(d, ctx.params.id)
        const m = fxModel(d, fx)
        const value = Math.abs(m.diff)
        const name = (number) => d.accounts.find((acc) => acc.number === number)?.name ?? ''
        entry = createJournalEntry(d, {
          date: fx.postingDate, type: 'Różnica kursowa', description: `Różnica kursowa, ${m.inv.number}`, reference: m.inv.number,
          lines: [
            { account: m.debit, description: name(m.debit), center: 'Bez centrum', debit: value, credit: 0 },
            { account: m.credit, description: name(m.credit), center: 'Bez centrum', debit: 0, credit: value },
          ],
        })
        Object.assign(fx, { status: 'posted', journalEntryId: entry.id, debitAccount: m.debit, creditAccount: m.credit })
      })
      audit(`Zaksięgowano ${entry.number}`, 'Zapis księgowy', 'Zapisano', { route: `/ksiega/zapis/${entry.id}` })
      toast(`Różnica kursowa zaksięgowana, zapis ${entry.number}.`, 'success')
      rerender(ctx)
    },
  },
})
