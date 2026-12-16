/* Payables and payments: purchase invoice registry, invoice, three-way check with order and receipt,
   payment batches. One flow: check, approval, payment batch, treasurer approval, invoices paid. */
import { defineView, store, fmt, icon, escapeHtml, openDialog, dialogFooter, openPopover, toast, audit, navigate, pill, selectHtml, nextId } from '../core.js'

const esc = escapeHtml
const SEED_VERSION = 1
const PAGE_SIZE = 6
const TOLERANCE = 0.05
const BATCH_APPROVERS = ['Skarbnik', 'Dyrektor finansowy']

/* ── Fixtures owned by this family (seeded idempotently, also after "reset data") ── */
function makeInvoice(id, number, supplier, issueDate, dueDate, status, description, account, center, gross, extra = {}) {
  return {
    id, number, supplier, issueDate, dueDate, currency: 'PLN', status,
    lines: [{ description, account, center, gross }],
    document: null, orderId: null, receiptId: null,
    controls: { duplicate: 'Nie wykryto', order: 'Brak', approval: status === 'control' ? 'Oczekuje' : 'Zatwierdzono' },
    controlNote: '', justification: '', correctionRequest: null,
    ...extra,
  }
}

function seed(d) {
  d.payablesSeed = SEED_VERSION
  const addInvoice = (invoice) => { if (!d.purchaseInvoices.some((item) => item.id === invoice.id)) d.purchaseInvoices.push(invoice) }
  const addReceipt = (receipt) => { if (!d.serviceReceipts.some((item) => item.id === receipt.id)) d.serviceReceipts.push(receipt) }

  addInvoice(makeInvoice('FV-93-09-2026', 'FV/93/09/2026', 'TechNova sp. z o.o.', '2026-09-25', '2026-10-15', 'control', 'Usługi IT, prace dodatkowe', '402-10', 'IT', 12300, {
    document: { name: 'FV-93-09-2026.pdf', pages: 1, added: '2026-09-25' },
    orderId: 'PO-2026-1101',
    controlLines: [{ description: 'Prace wdrożeniowe', qty: 8, unit: 'h', price: 1230 }, { description: 'Wsparcie techniczne', qty: 2, unit: 'h', price: 1230 }],
  }))
  addReceipt({ id: 'OU-2026-0191', orderId: 'PO-2026-1101', date: '2026-09-24', lines: [{ description: 'Prace wdrożeniowe', qty: 8 }, { description: 'Wsparcie techniczne', qty: 2 }] })
  addReceipt({ id: 'OU-2026-0190', orderId: 'PO-2026-1101', date: '2026-09-23', lines: [{ description: 'Prace wdrożeniowe', qty: 6 }, { description: 'Wsparcie techniczne', qty: 2 }] })

  addInvoice(makeInvoice('FV-301', 'FV/301', 'Biuro Plus', '2026-09-14', '2026-09-30', 'approved', 'Wyposażenie biura', '402-10', 'ADM', 6200))
  addInvoice(makeInvoice('FV-302', 'FV/302', 'Energia SA', '2026-09-15', '2026-09-30', 'approved', 'Energia elektryczna', '402-10', 'ADM', 21400))
  addInvoice(makeInvoice('FV-303', 'FV/303', 'Telekom', '2026-09-16', '2026-09-30', 'approved', 'Usługi telekomunikacyjne', '402-10', 'ADM', 3980))
  addInvoice(makeInvoice('FV-304', 'FV/304', 'Flota Sp. z o.o.', '2026-09-17', '2026-09-30', 'approved', 'Leasing floty', '402-10', 'LOG', 44800))
  addInvoice(makeInvoice('FV-305', 'FV/305', 'Szkolenia Pro', '2026-09-18', '2026-09-30', 'approved', 'Szkolenia zespołu', '402-20', 'ADM', 12600))
  addInvoice(makeInvoice('FV-306', 'FV/306', 'Serwis IT', '2026-09-19', '2026-09-30', 'approved', 'Serwis sprzętu', '402-10', 'IT', 46400))

  addInvoice(makeInvoice('FV-207', 'FV/207', 'Cloud Services', '2026-09-01', '2026-09-18', 'paid', 'Hosting', '402-10', 'IT', 46100))
  addInvoice(makeInvoice('FV-398', 'FV/398', 'LogiTrans', '2026-09-02', '2026-09-18', 'paid', 'Transport', '402-10', 'LOG', 22840))
  addInvoice(makeInvoice('FV-077', 'FV/077', 'Office Partner', '2026-09-03', '2026-09-18', 'paid', 'Materiały biurowe', '402-10', 'ADM', 9460))
  addInvoice(makeInvoice('FV-131', 'FV/131', 'Data Systems', '2026-08-26', '2026-09-11', 'paid', 'Licencje', '402-10', 'IT', 15480))
  addInvoice(makeInvoice('FV-561', 'FV/561', 'Market Supply', '2026-08-27', '2026-09-11', 'paid', 'Towary', '300-01', 'Bez centrum', 64200))

  d.paymentBatches ??= [
    {
      id: 'PP/2026/0918', sourceAccount: '131-01', executionDate: '2026-09-18', approver: 'Skarbnik', status: 'approved', availableFunds: 981900,
      transfers: [
        { invoiceId: 'FV-207', recipient: 'Cloud Services', account: 'PL … 6701', due: '2026-09-18', amount: 46100 },
        { invoiceId: 'FV-398', recipient: 'LogiTrans', account: 'PL … 4099', due: '2026-09-18', amount: 22840 },
        { invoiceId: 'FV-077', recipient: 'Office Partner', account: 'PL … 5713', due: '2026-09-18', amount: 9460 },
      ],
    },
    {
      id: 'PP/2026/0911', sourceAccount: '131-01', executionDate: '2026-09-11', approver: 'Skarbnik', status: 'approved', availableFunds: 1061580,
      transfers: [
        { invoiceId: 'FV-131', recipient: 'Data Systems', account: 'PL … 3931', due: '2026-09-11', amount: 15480 },
        { invoiceId: 'FV-561', recipient: 'Market Supply', account: 'PL … 8120', due: '2026-09-11', amount: 64200 },
      ],
    },
  ]
  d.ksefInbox ??= [
    { number: 'FV/2291', supplier: 'Cloud Services', issueDate: '2026-09-25', dueDate: '2026-10-09', description: 'Hosting, październik', account: '402-10', center: 'IT', gross: 48250 },
    { number: 'FV/447', supplier: 'LogiTrans', issueDate: '2026-09-25', dueDate: '2026-10-10', description: 'Transport krajowy', account: '402-10', center: 'LOG', gross: 17320 },
  ]
}

function ensureSeed() {
  if (store.get().payablesSeed !== SEED_VERSION) store.update(seed)
}
ensureSeed()
store.subscribe(() => ensureSeed())

/* ── Small helpers ──────────────────────────────────────────────── */
const slug = (id) => String(id).replace(/\//g, '-')
const shortName = (name) => String(name).replace(/\s+sp\. z o\.o\.$/i, '')
const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0)
const round2 = (value) => Math.round(value * 100) / 100
const invoiceGross = (invoice) => sum(invoice.lines, (line) => line.gross)
const invoiceOutstanding = (invoice) => Math.max(0, round2(invoiceGross(invoice) - (Number(invoice.paidAmount) || 0)))
const dayMonth = (iso) => fmt.date(iso).replace(/ \d{4}$/, '')
const findInvoice = (d, id) => d.purchaseInvoices.find((invoice) => invoice.id === id)
const allBatches = (d) => [d.paymentBatch, ...(d.paymentBatches || [])]
const findBatch = (d, id) => allBatches(d).find((batch) => batch.id === id || slug(batch.id) === id)
const batchFor = (d, invoiceId) => allBatches(d).find((batch) => batch.status !== 'approved' && batch.transfers.some((transfer) => transfer.invoiceId === invoiceId))
const batchTotal = (batch) => sum(batch.transfers, (transfer) => transfer.amount)
const availableFundsFor = (d, batch) => {
  const account = d.accounts.find((item) => item.number === batch.sourceAccount)
  return account ? account.balance : batch.availableFunds
}

function plural(count, one, few, many) {
  const mod10 = count % 10
  const mod100 = count % 100
  if (count === 1) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
  return many
}
const transfersLabel = (count) => `${count} ${plural(count, 'przelew', 'przelewy', 'przelewów')}`

function approverFor(invoice) {
  const center = invoice.lines[0]?.center
  return center && center !== 'Bez centrum' ? `Kierownik działu ${center}` : 'Kierownik działu'
}

function recipientAccount(invoice) {
  const code = [...invoice.id].reduce((total, char) => (total * 31 + char.charCodeAt(0)) % 9000, 7) + 1000
  return `PL … ${code}`
}

function refreshKeep(ctx) {
  const container = document.getElementById('app-main')
  const top = container ? container.scrollTop : 0
  ctx.refresh()
  if (container) container.scrollTop = top
}

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/* Date field: a select-like button with the long Polish date and a small month calendar in a popover. */
const WEEKDAYS = ['Pn', 'Wt', 'Śr', 'Cz', 'Pt', 'So', 'Nd']

function dateButton(id, iso, field, disabled) {
  return `<button id="${id}" class="fin-select" type="button" data-action="date:open" data-field="${field}" data-value="${esc(iso)}"${disabled}><span>${fmt.date(iso)}</span>${icon('chevron-down')}</button>`
}

function openDatePicker(anchor, iso, onPick, { min } = {}) {
  let [year, month] = iso.split('-').map(Number)
  const pad = (value) => String(value).padStart(2, '0')
  const html = () => {
    const offset = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const cells = Array.from({ length: days }, (_, index) => {
      const value = `${year}-${pad(month)}-${pad(index + 1)}`
      return `<button type="button" data-day="${value}"${index === 0 ? ` style="grid-column-start:${offset + 1}"` : ''}${value === iso ? ' aria-selected="true"' : ''}${min && value < min ? ' disabled' : ''}>${index + 1}</button>`
    }).join('')
    return `
      <div class="fin-month-nav"><button type="button" aria-label="Poprzedni miesiąc" data-step="-1">${icon('chevron-left')}</button><span>${fmt.period(`${year}-${pad(month)}`)}</span><button type="button" aria-label="Następny miesiąc" data-step="1">${icon('chevron-right')}</button></div>
      <div class="pay-days">${WEEKDAYS.map((day) => `<span>${day}</span>`).join('')}${cells}</div>`
  }
  openPopover({
    anchor,
    width: '19rem',
    body: `<div class="v-payables pay-cal">${html()}</div>`,
    mount(box, popoverCtx) {
      const wrap = box.querySelector('.pay-cal')
      wrap.addEventListener('click', (event) => {
        const step = event.target.closest('[data-step]')
        if (step) {
          month += Number(step.getAttribute('data-step'))
          if (month < 1) { month = 12; year -= 1 }
          if (month > 12) { month = 1; year += 1 }
          wrap.innerHTML = html()
          return
        }
        const day = event.target.closest('[data-day]')
        if (day && !day.disabled) {
          popoverCtx.close()
          onPick(day.getAttribute('data-day'))
        }
      })
    },
  })
}

/* Sorting shared by every table of the family. */
function th(label, key, sort, cls = '') {
  const direction = sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'
  return `<th${cls ? ` class="${cls}"` : ''}><button class="sort" type="button" data-action="sort" data-key="${key}" aria-sort="${direction}">${esc(label)} ${icon(direction === 'none' ? 'chevrons-up-down' : 'caret-up')}</button></th>`
}

function sorted(rows, sort, accessors) {
  const pick = accessors[sort.key]
  if (!pick) return rows
  return [...rows].sort((left, right) => {
    const a = pick(left)
    const b = pick(right)
    const result = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'pl', { numeric: true })
    return result * sort.dir
  })
}

function sortAction(ctx, event, element) {
  const key = element.getAttribute('data-key')
  const current = ctx.state.sort
  ctx.state.sort = current && current.key === key ? { key, dir: -current.dir } : { key, dir: 1 }
  refreshKeep(ctx)
}

function tabsHtml(tabs, active) {
  return `<div class="fin-tabs" role="tablist">${tabs.map(([id, label]) => `<button type="button" role="tab" aria-selected="${id === active}" data-action="tab" data-tab="${id}">${esc(label)}</button>`).join('')}</div>`
}

function searchHtml(placeholder, value) {
  return `<label class="fin-search w"><span>${icon('search')}</span><input class="plain-input" type="text" placeholder="${esc(placeholder)}" value="${esc(value)}" data-change="search" data-live aria-label="${esc(placeholder)}"></label>`
}

function notFound(title, backRoute, backLabel) {
  return `<div class="v-payables fin-stack"><div class="fin-head"><div class="fin-head-text"><div><h1>${esc(title)}</h1></div></div><div class="fin-head-actions"><a class="btn btn-outline" href="#${backRoute}">${esc(backLabel)}</a></div></div><div class="fin-empty">Nie znaleziono dokumentu.</div></div>`
}

function dialogBody(html) {
  return `<div class="v-payables pay-dialog">${html}</div>`
}

/* ── Business mutations (always called inside store.update) ─────── */
function sendInvoiceToApproval(d, invoice, { note = '', justification = '', approver } = {}) {
  invoice.status = 'approval'
  invoice.controls.approval = 'W akceptacji'
  invoice.controlNote = note || invoice.controlNote
  invoice.justification = justification || invoice.justification
  invoice.approver = approver || approverFor(invoice)
}

function approveInvoice(d, invoice) {
  invoice.status = 'approved'
  invoice.controls.approval = 'Zatwierdzono'
  invoice.approvalDecision = { result: 'approved', by: d.user.name, date: d.today, note: '' }
}

function returnInvoice(d, invoice) {
  invoice.status = 'control'
  invoice.controls.approval = 'Odrzucono'
  invoice.approvalDecision = { result: 'rejected', by: d.user.name, date: d.today, note: '' }
}

function executeBatch(d, batch) {
  const total = batchTotal(batch)
  const available = availableFundsFor(d, batch)
  if (total > available) return { ok: false, error: 'Kwota paczki przekracza dostępne środki na wybranym rachunku.' }
  batch.status = 'approved'
  batch.executedOn = d.today
  let paidCount = 0
  batch.transfers.forEach((transfer) => {
    const invoice = findInvoice(d, transfer.invoiceId)
    if (!invoice) return
    const nextPaid = round2((Number(invoice.paidAmount) || 0) + (Number(transfer.amount) || 0))
    invoice.paidAmount = Math.min(invoiceGross(invoice), nextPaid)
    if (invoiceOutstanding(invoice) < 0.005) {
      invoice.status = 'paid'
      invoice.paidOn = d.today
      paidCount += 1
    }
  })
  d.bankBalances.total -= total
  d.bankBalances.due7 = Math.max(0, d.bankBalances.due7 - total)
  const bank = d.accounts.find((account) => account.number === batch.sourceAccount)
  if (bank) bank.balance = round2(bank.balance - total)
  const suppliers = d.accounts.find((account) => account.number === '202-01')
  if (suppliers) suppliers.balance = round2(Math.max(0, suppliers.balance - total))
  d.accountOperations.unshift({ id: nextId('op'), title: 'Paczka płatności', ref: batch.id, amount: -total, date: d.today, route: `/platnosci/${slug(batch.id)}` })
  return { ok: true, paidCount }
}

/* The approval queue screen of another family derives its rows from invoice.status, so statuses are the contract. */
function prepare() {
  ensureSeed()
}

/* ── Statuses ───────────────────────────────────────────────────── */
const INVOICE_STATUS = {
  control: { label: 'Do kontroli', tone: 'warn', glyph: 'triangle-alert' },
  approval: { label: 'W akceptacji', tone: 'warn', glyph: 'clock' },
  approved: { label: 'Zatwierdzona', tone: 'info', glyph: 'circle-check' },
  paid: { label: 'Zapłacona', tone: 'ok', glyph: 'circle-check-solid' },
}
const BATCH_STATUS = {
  draft: { label: 'Do akceptacji', tone: 'warn', glyph: 'triangle-alert' },
  approval: { label: 'Czeka na skarbnika', tone: 'warn', glyph: 'clock' },
  approved: { label: 'Zrealizowana', tone: 'ok', glyph: 'circle-check-solid' },
}
const statusPill = (map, status) => pill(map[status].label, map[status].tone, map[status].glyph)

/* ── Three-way match ────────────────────────────────────────────── */
function controlLines(d, invoice) {
  if (invoice.controlLines) return invoice.controlLines
  if (invoice.id === 'FV-88-09-2026') return d.invoiceControl.invoiceLines
  return invoice.lines.map((line) => ({ description: line.description, qty: 1, unit: 'szt.', price: line.gross }))
}

function controlResult(d, invoice) {
  const lines = controlLines(d, invoice)
  const order = d.purchaseOrders.find((item) => item.id === invoice.orderId) || null
  const receipt = d.serviceReceipts.find((item) => item.id === invoice.receiptId) || null
  const unit = lines[0]?.unit || 'h'
  const rows = lines.map((line) => {
    const orderLine = order?.lines.find((item) => item.description === line.description) || null
    const receiptLine = receipt?.lines.find((item) => item.description === line.description) || null
    const invoiceTotal = line.qty * line.price
    const orderTotal = orderLine ? orderLine.qty * orderLine.price : 0
    return {
      line, orderLine, receiptLine, invoiceTotal, orderTotal,
      priceDiff: order ? invoiceTotal - orderTotal : 0,
      receivedQty: receiptLine ? receiptLine.qty : 0,
      qtyDiff: receipt ? (receiptLine ? receiptLine.qty : 0) - line.qty : 0,
    }
  })
  const invoiceTotal = sum(rows, (row) => row.invoiceTotal)
  const orderTotal = order ? sum(order.lines, (line) => line.qty * line.price) : 0
  const orderQty = order ? sum(order.lines, (line) => line.qty) : 0
  const priceDiff = sum(rows, (row) => Math.abs(row.priceDiff))
  const limit = Math.round(orderTotal * TOLERANCE)
  const qtyInvoice = sum(lines, (line) => line.qty)
  const qtyReceived = sum(rows, (row) => row.receivedQty)
  const priceOk = priceDiff <= limit
  const qtyOk = rows.every((row) => row.qtyDiff === 0)
  const linked = 1 + (order ? 1 : 0) + (receipt ? 1 : 0)
  const state = !order || !receipt ? 'missing' : priceOk && qtyOk ? 'ok' : 'over'
  const differing = rows.filter((row) => row.priceDiff !== 0 || row.qtyDiff !== 0).length
  return { lines, rows, order, receipt, unit, invoiceTotal, orderTotal, orderQty, priceDiff, limit, qtyInvoice, qtyReceived, priceOk, qtyOk, linked, state, differing }
}

function orderControlLabel(result) {
  if (!result.order) return 'Brak'
  if (!result.receipt) return 'Brak odbioru'
  if (result.state === 'ok') return 'Zgodne'
  return result.priceOk ? 'Różnica ilości' : `Różnica ${fmt.zl(result.priceDiff)}`
}

/* ══ Invoice registry ═══════════════════════════════════════════════ */
const INVOICE_TABS = [['all', 'Wszystkie'], ['control', 'Do kontroli'], ['approval', 'W akceptacji'], ['approved', 'Zatwierdzone'], ['paid', 'Zapłacone']]
const INVOICE_SORT = {
  number: (invoice) => invoice.number,
  supplier: (invoice) => invoice.supplier,
  issue: (invoice) => invoice.issueDate,
  due: (invoice) => invoice.dueDate,
  gross: (invoice) => invoiceGross(invoice),
  status: (invoice) => INVOICE_STATUS[invoice.status].label,
}

function invoiceTable(ctx) {
  const state = ctx.state
  const query = state.q.trim().toLowerCase()
  const rows = sorted(
    ctx.data.purchaseInvoices.filter((invoice) => (state.tab === 'all' || invoice.status === state.tab) && (!query || `${invoice.number} ${invoice.supplier}`.toLowerCase().includes(query))),
    state.sort,
    INVOICE_SORT,
  )
  const body = rows.length
    ? rows.map((invoice) => `
      <tr>
        <td class="name"><a href="#/zobowiazania/${esc(invoice.id)}">${esc(invoice.number)}</a></td>
        <td>${esc(invoice.supplier)}</td>
        <td class="c3 num">${fmt.dateShortYear(invoice.issueDate)}</td>
        <td class="c3 num">${fmt.dateShortYear(invoice.dueDate)}</td>
        <td class="val num">${fmt.number(invoiceGross(invoice))}</td>
        <td class="c5">${statusPill(INVOICE_STATUS, invoice.status)}</td>
      </tr>`).join('')
    : `<tr><td colspan="6"><div class="fin-empty">Brak faktur dla wybranych kryteriów</div></td></tr>`
  return `
    <div class="reg-table" data-region="table">
      <table class="fin-table">
        <thead><tr>
          ${th('Faktura', 'number', state.sort)}
          ${th('Dostawca', 'supplier', state.sort)}
          ${th('Wystawiono', 'issue', state.sort, 'c3')}
          ${th('Termin', 'due', state.sort, 'c3')}
          ${th('Brutto PLN', 'gross', state.sort, 'val')}
          ${th('Status', 'status', state.sort, 'c5')}
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
      <div class="fin-table-foot"><span>Wyświetlono ${rows.length} ${plural(rows.length, 'fakturę', 'faktury', 'faktur')}</span><span class="num">Razem ${fmt.money(sum(rows, invoiceGross))}</span></div>
    </div>`
}

function replaceTable(ctx, html) {
  const region = ctx.root.querySelector('[data-region="table"]')
  if (region) region.outerHTML = html
}

function uniqueInvoiceId(d, number) {
  const base = number.trim().replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'FV'
  let id = base
  let index = 2
  while (findInvoice(d, id)) { id = `${base}-${index}`; index += 1 }
  return id
}

defineView({
  route: '/zobowiazania',
  nav: 'payables',
  title: 'Zobowiązania',
  crumb: 'Zobowiązania',
  render(ctx) {
    prepare()
    const state = ctx.state
    state.tab ??= 'all'
    state.sort ??= { key: 'due', dir: 1 }
    state.q ??= ''
    return `
      <div class="v-payables fin-stack">
        <div class="fin-head">
          <div class="fin-head-text"><span class="fin-head-icon" aria-hidden="true">${icon('arrow-left-right')}</span><div><h1>Zobowiązania</h1></div></div>
          <div class="fin-head-actions">
            <button class="btn btn-outline" type="button" data-action="ksef:fetch">${icon('download')} Pobierz z KSeF</button>
            <button class="btn btn-primary" type="button" data-action="invoice:new">${icon('plus')} Dodaj fakturę</button>
          </div>
        </div>
        <div class="fin-toolbar">
          ${tabsHtml(INVOICE_TABS, state.tab)}
          <div class="fin-toolbar-right">${searchHtml('Szukaj faktury lub dostawcy', state.q)}</div>
        </div>
        ${invoiceTable(ctx)}
      </div>`
  },
  actions: {
    sort: sortAction,
    tab(ctx, event, element) {
      ctx.state.tab = element.getAttribute('data-tab')
      ctx.refresh()
    },
    search(ctx, event, element) {
      ctx.state.q = element.value
      replaceTable(ctx, invoiceTable(ctx))
    },
    'ksef:fetch'(ctx) {
      const next = ctx.data.ksefInbox?.[0]
      if (!next) { toast('W KSeF nie ma nowych faktur.'); return }
      let created = null
      store.update((d) => {
        const item = d.ksefInbox.shift()
        created = makeInvoice(uniqueInvoiceId(d, item.number), item.number, item.supplier, item.issueDate, item.dueDate, 'control', item.description, item.account, item.center, item.gross, {
          document: { name: `${slug(item.number)}.xml`, pages: 1, added: d.today },
        })
        d.purchaseInvoices.push(created)
      })
      audit(`Pobrano fakturę ${created.number} z KSeF`, 'Zobowiązania', 'Zapisano', { route: `/zobowiazania/${created.id}` })
      toast(`Pobrano fakturę ${created.number}.`, 'success')
      ctx.state.tab = 'control'
      ctx.refresh()
    },
    'invoice:new'(ctx) {
      const d = ctx.data
      openDialog({
        title: 'Dodaj fakturę zakupową',
        width: 600,
        body: dialogBody(`
          <div class="fin-form-grid c2">
            <div class="fin-field"><label for="ni-supplier">Dostawca *</label>${selectHtml({ model: 'supplier', options: [...new Set(d.purchaseInvoices.map((invoice) => invoice.supplier))].sort((a, b) => a.localeCompare(b, 'pl')) }).replace('<select', '<select id="ni-supplier"')}</div>
            <div class="fin-field"><label for="ni-number">Numer faktury *</label><input id="ni-number" class="fin-input native" data-model="number"></div>
            <div class="fin-field"><label for="ni-issue">Data wystawienia *</label>${dateButton('ni-issue', d.today, 'issueDate', '')}</div>
            <div class="fin-field"><label for="ni-due">Termin płatności *</label>${dateButton('ni-due', '2026-10-09', 'dueDate', '')}</div>
            <div class="fin-field"><label for="ni-desc">Pozycja *</label><input id="ni-desc" class="fin-input native" data-model="description"></div>
            <div class="fin-field"><label for="ni-gross">Brutto (PLN) *</label><input id="ni-gross" class="fin-input native right num" data-model="gross" inputmode="decimal"></div>
          </div>`),
        footer: dialogFooter({ primary: 'Dodaj fakturę', primaryAction: 'invoice:create' }),
        actions: {
          'date:open'(dialogCtx, event, element) {
            openDatePicker(element, element.getAttribute('data-value'), (value) => {
              element.setAttribute('data-value', value)
              element.querySelector('span').textContent = fmt.date(value)
            })
          },
          'invoice:create'(dialogCtx) {
            const form = dialogCtx.dialogState.form
            form.issueDate = dialogCtx.dialog.querySelector('#ni-issue').getAttribute('data-value')
            form.dueDate = dialogCtx.dialog.querySelector('#ni-due').getAttribute('data-value')
            if (form.dueDate < form.issueDate) { toast('Termin płatności nie może być wcześniejszy niż data wystawienia.', 'error'); return }
            const gross = fmt.parseNumber(form.gross)
            const missing = ['supplier', 'number', 'issueDate', 'dueDate', 'description'].filter((key) => !String(form[key] || '').trim())
            if (gross <= 0) missing.push('gross')
            dialogCtx.dialog.querySelectorAll('[data-model]').forEach((input) => input.classList.toggle('invalid', missing.includes(input.getAttribute('data-model'))))
            if (missing.length) { toast('Uzupełnij wymagane pola.', 'error'); return }
            let created = null
            store.update((draft) => {
              created = makeInvoice(uniqueInvoiceId(draft, form.number), form.number.trim(), form.supplier.trim(), form.issueDate, form.dueDate, 'control', form.description.trim(), '402-10', 'Bez centrum', gross)
              draft.purchaseInvoices.push(created)
            })
            audit(`Dodano fakturę ${created.number}`, 'Zobowiązania', 'Zapisano', { route: `/zobowiazania/${created.id}` })
            toast(`Dodano fakturę ${created.number}.`, 'success')
            navigate(`/zobowiazania/${created.id}`)
          },
        },
      })
    },
  },
})

/* ══ Purchase invoice ═══════════════════════════════════════════════ */
const LINE_SORT = {
  description: (line) => line.description,
  account: (line) => line.account,
  center: (line) => line.center,
  gross: (line) => line.gross,
}

function invoiceHeadActions(d, invoice) {
  const batch = batchFor(d, invoice.id)
  const batchLink = batch ? `<a class="btn btn-outline" href="#/platnosci/${esc(slug(batch.id))}">Paczka ${esc(batch.id)}</a>` : ''
  if (invoice.status === 'control') return `${pill('Wymaga zatwierdzenia', 'warn', 'triangle-alert')}<button class="btn btn-primary" type="button" data-action="invoice:send">Przekaż do akceptacji</button>`
  if (invoice.status === 'approval') return `${statusPill(INVOICE_STATUS, 'approval')}<button class="btn btn-outline" type="button" data-action="invoice:return">Odeślij do kontroli</button><button class="btn btn-primary" type="button" data-action="invoice:approve">Zatwierdź</button>`
  if (invoice.status === 'approved') {
    if (batch) return `${statusPill(INVOICE_STATUS, 'approved')}${batchLink}`
    return d.paymentBatch.status === 'draft'
      ? `${statusPill(INVOICE_STATUS, 'approved')}<button class="btn btn-primary" type="button" data-action="invoice:add-to-batch">Dodaj do paczki płatności</button>`
      : `${statusPill(INVOICE_STATUS, 'approved')}<a class="btn btn-outline" href="#/platnosci">Płatności</a>`
  }
  return `${statusPill(INVOICE_STATUS, 'paid')}${batchLink}`
}

function approvalPill(invoice) {
  if (invoice.status === 'control') return invoice.approvalDecision?.result === 'rejected' ? pill('Odrzucono', 'err', 'circle-alert') : pill('Oczekuje', 'warn', 'triangle-alert')
  if (invoice.status === 'approval') return pill(invoice.approver || approverFor(invoice), 'warn', 'clock')
  return pill('Zatwierdzono', 'ok', 'circle-check')
}

function openSentDialog(invoice) {
  openDialog({
    title: 'Faktura przekazana do akceptacji',
    subtitle: invoice.number,
    body: dialogBody(`
      <div class="fin-info-tile"><b>${esc(invoice.approver || approverFor(invoice))}</b><small>Oczekuje na decyzję</small></div>
      <div class="fin-info-tile"><b>Dokumenty źródłowe</b><small>Faktura, zamówienie i odbiór zachowane</small></div>`),
    footer: `<button class="btn btn-outline" type="button" data-action="sent:close">Zamknij</button><a class="btn btn-primary" href="#/akceptacje" data-primary>Otwórz obieg</a>`,
    actions: { 'sent:close': () => navigate('/') },
  })
}

function openOrderDialog(d, order) {
  const total = sum(order.lines, (line) => line.qty * line.price)
  openDialog({
    title: `Zamówienie ${order.id}`,
    subtitle: order.supplier,
    body: dialogBody(`
      <div class="fin-kv lined">
        ${order.lines.map((line) => `<div><span>${esc(line.description)}, ${line.qty} ${esc(line.unit)} × ${fmt.zl(line.price)}</span><span class="num">${fmt.zl(line.qty * line.price)}</span></div>`).join('')}
        <div><span>Razem</span><span class="num">${fmt.money(total)}</span></div>
      </div>`),
    footer: `<button class="btn btn-outline" type="button" data-action="dialog:close" data-primary>Zamknij</button>`,
  })
}

function openDocumentDialog(d, invoice) {
  const account = (number) => d.accounts.find((item) => item.number === number)
  openDialog({
    title: invoice.document.name,
    subtitle: `${invoice.number}, ${invoice.supplier}`,
    width: 600,
    body: dialogBody(`
      <div class="pay-doc">
        <div class="pay-doc-head"><span>Faktura VAT</span><span class="num">${esc(invoice.number)}</span></div>
        <div class="fin-kv dense">
          <div><span>Sprzedawca</span><span>${esc(invoice.supplier)}</span></div>
          <div><span>Nabywca</span><span>${esc(d.organization)}</span></div>
          <div><span>Data wystawienia</span><span>${fmt.date(invoice.issueDate)}</span></div>
          <div><span>Termin płatności</span><span>${fmt.date(invoice.dueDate)}</span></div>
        </div>
        <div class="fin-kv lined">
          ${invoice.lines.map((line) => `<div><span>${esc(line.description)}${account(line.account) ? `, ${esc(line.account)} ${esc(account(line.account).name)}` : ''}</span><span class="num">${fmt.number(line.gross)}</span></div>`).join('')}
          <div><span>Do zapłaty</span><span class="num">${fmt.money(invoiceGross(invoice), invoice.currency)}</span></div>
        </div>
      </div>`),
    footer: `<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button><button class="btn btn-primary" type="button" data-primary data-action="doc:download">Pobierz dokument</button>`,
    actions: {
      'doc:download'(dialogCtx) {
        download(invoice.document.name.replace(/\.[a-z]+$/i, '.csv'), ['Pozycja;Konto;Centrum;Brutto', ...invoice.lines.map((line) => `${line.description};${line.account};${line.center};${fmt.number(line.gross)}`)].join('\n'))
        toast('Pobrano dokument.', 'success')
        dialogCtx.close()
      },
    },
  })
}

defineView({
  route: '/zobowiazania/:id',
  nav: 'payables',
  title: 'Faktura zakupowa',
  crumb: 'Faktura zakupowa',
  render(ctx) {
    prepare()
    const d = ctx.data
    const invoice = findInvoice(d, ctx.params.id)
    if (!invoice) return notFound('Faktura zakupowa', '/zobowiazania', 'Zobowiązania')
    const state = ctx.state
    state.sort ??= { key: 'description', dir: 1 }
    const editable = invoice.status === 'control'
    const disabled = editable ? '' : ' disabled'
    const result = controlResult(d, invoice)
    const suppliers = [...new Set([invoice.supplier, ...d.purchaseInvoices.map((item) => item.supplier)])]
    const accounts = d.accounts.filter((account) => account.status === 'Aktywne')
    const batch = batchFor(d, invoice.id)
    const lines = sorted(invoice.lines.map((line, index) => ({ ...line, index })), state.sort, LINE_SORT)
    return `
      <div class="v-payables s03-invoice fin-stack">
        <div class="fin-head">
          <div class="fin-head-text"><div><h1>Faktura zakupowa</h1><p data-sub>${esc(invoice.number)}, ${esc(invoice.supplier)}</p></div></div>
          <div class="fin-head-actions">${invoiceHeadActions(d, invoice)}</div>
        </div>

        <section class="fin-section">
          <div class="fin-section-title">${icon('file-text')}Dane faktury</div>
          <div class="fin-form-grid c4">
            <div class="fin-field"><label for="inv-supplier">Dostawca *</label><select id="inv-supplier" class="fin-select native" data-change="invoice:field" data-field="supplier"${disabled}>${suppliers.map((name) => `<option${name === invoice.supplier ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select></div>
            <div class="fin-field"><label for="inv-number">Numer faktury *</label><input id="inv-number" class="fin-input native" value="${esc(invoice.number)}" data-change="invoice:field" data-field="number"${disabled}></div>
            <div class="fin-field"><label for="inv-issue">Data wystawienia *</label>${dateButton('inv-issue', invoice.issueDate, 'issueDate', disabled)}</div>
            <div class="fin-field"><label for="inv-due">Termin płatności *</label>${dateButton('inv-due', invoice.dueDate, 'dueDate', disabled)}</div>
          </div>
        </section>

        <section class="fin-section">
          <div class="fin-section-title">${icon('file-text')}Pozycje i dekretacja</div>
          <table class="fin-table edit s03-lines">
            <thead><tr>
              ${th('Pozycja', 'description', state.sort)}
              ${th('Konto *', 'account', state.sort)}
              ${th('Centrum', 'center', state.sort)}
              ${th(`Brutto (${invoice.currency})`, 'gross', state.sort, 'right')}
            </tr></thead>
            <tbody>
              ${lines.map((line) => `
                <tr>
                  <td>${esc(line.description)}</td>
                  <td><select class="fin-select native" aria-label="Konto" data-change="invoice:line" data-field="account" data-index="${line.index}"${disabled}>${accounts.map((account) => `<option value="${esc(account.number)}"${account.number === line.account ? ' selected' : ''}>${esc(account.number)} ${esc(account.name)}</option>`).join('')}</select></td>
                  <td><select class="fin-select native" aria-label="Centrum kosztów" data-change="invoice:line" data-field="center" data-index="${line.index}"${disabled}>${d.costCenters.map((center) => `<option${center === line.center ? ' selected' : ''}>${esc(center)}</option>`).join('')}</select></td>
                  <td class="right num">${fmt.number(line.gross)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
          <div class="fin-sum-row"><span>${invoice.status === 'paid' ? 'Zapłacono' : 'Do zapłaty'}</span><span class="big num">${fmt.money(invoiceGross(invoice), invoice.currency)}</span></div>
        </section>

        <div class="fin-grid-2">
          <section class="fin-section">
            <div class="fin-section-title">${icon('file-text')}Dokument źródłowy</div>
            <div class="s03-doc">
              ${invoice.document
                ? `<b>${esc(invoice.document.name)}</b>
                   <span class="muted">${invoice.document.pages} ${plural(invoice.document.pages, 'strona', 'strony', 'stron')}, dodano ${fmt.date(invoice.document.added)}</span>
                   <div><button class="btn btn-outline" type="button" data-action="doc:preview">Podgląd dokumentu</button></div>`
                : `<b>Brak dokumentu</b>
                   <div><button class="btn btn-outline" type="button" data-action="doc:attach">${icon('paperclip')} Dodaj dokument</button><input type="file" hidden data-change="doc:attached" accept=".pdf,.xml,.png,.jpg"></div>`}
              ${result.order ? `<button class="fin-link pay-linkbtn" type="button" data-action="order:show">Zamówienie ${esc(result.order.id)}</button>` : ''}
            </div>
          </section>
          <section class="fin-section">
            <div class="fin-section-title">${icon('file-text')}Kontrole faktury</div>
            <div class="fin-kv dense">
              <div><span>Duplikat</span><span>${esc(invoice.controls.duplicate)}</span></div>
              <div><span>Zamówienie</span><span>${esc(orderControlLabel(result))}</span></div>
              <div><span>Akceptacja</span>${approvalPill(invoice)}</div>
              ${invoice.correctionRequest ? `<div><span>Korekta</span><span class="num">Prośba na ${fmt.money(invoice.correctionRequest.expected)}</span></div>` : ''}
              ${batch && invoice.status !== 'paid' && invoice.status !== 'approved' ? `<div><span>Płatność</span><a class="fin-link" href="#/platnosci/${esc(slug(batch.id))}">${esc(batch.id)}</a></div>` : ''}
            </div>
            <a class="btn btn-outline btn-block" href="#/zobowiazania/${esc(invoice.id)}/kontrola">Kontrola faktury</a>
          </section>
        </div>
      </div>`
  },
  actions: {
    sort: sortAction,
    'invoice:field'(ctx, event, element) {
      const field = element.getAttribute('data-field')
      const value = element.value.trim()
      if (!value) { toast('To pole jest wymagane.', 'error'); refreshKeep(ctx); return }
      store.update((d) => { findInvoice(d, ctx.params.id)[field] = value })
      const invoice = findInvoice(ctx.data, ctx.params.id)
      const sub = ctx.root.querySelector('[data-sub]')
      if (sub) sub.textContent = `${invoice.number}, ${invoice.supplier}`
    },
    'date:open'(ctx, event, element) {
      const field = element.getAttribute('data-field')
      openDatePicker(element, element.getAttribute('data-value'), (value) => {
        const invoice = findInvoice(ctx.data, ctx.params.id)
        if (field === 'dueDate' && value < invoice.issueDate) { toast('Termin płatności nie może być wcześniejszy niż data wystawienia.', 'error'); return }
        if (field === 'issueDate' && value > invoice.dueDate) { toast('Data wystawienia nie może być późniejsza niż termin płatności.', 'error'); return }
        store.update((d) => { findInvoice(d, ctx.params.id)[field] = value })
        refreshKeep(ctx)
      })
    },
    'invoice:line'(ctx, event, element) {
      const index = Number(element.getAttribute('data-index'))
      const field = element.getAttribute('data-field')
      store.update((d) => { findInvoice(d, ctx.params.id).lines[index][field] = element.value })
      toast('Zapisano dekretację.', 'success')
    },
    'invoice:send'(ctx) {
      const invoice = findInvoice(ctx.data, ctx.params.id)
      const result = controlResult(ctx.data, invoice)
      if (result.order && result.state !== 'ok') {
        toast(result.state === 'missing' ? 'Najpierw powiąż odbiór usługi.' : 'Różnica wymaga decyzji w kontroli faktury.', 'error')
        navigate(`/zobowiazania/${invoice.id}/kontrola`)
        return
      }
      store.update((d) => sendInvoiceToApproval(d, findInvoice(d, invoice.id)))
      audit(`Przekazano ${invoice.number} do akceptacji`, 'Faktura zakupu', 'Przekazano', { route: `/zobowiazania/${invoice.id}` })
      toast('Faktura przekazana do akceptacji.', 'success')
      ctx.refresh()
      openSentDialog(invoice)
    },
    'invoice:approve'(ctx) {
      const invoice = findInvoice(ctx.data, ctx.params.id)
      store.update((d) => approveInvoice(d, findInvoice(d, invoice.id)))
      audit(`Zaakceptowano ${invoice.number}`, 'Faktura zakupu', 'Zatwierdzono', { route: `/zobowiazania/${invoice.id}` })
      toast('Faktura zatwierdzona.', 'success')
      refreshKeep(ctx)
    },
    'invoice:return'(ctx) {
      const invoice = findInvoice(ctx.data, ctx.params.id)
      store.update((d) => returnInvoice(d, findInvoice(d, invoice.id)))
      audit(`Odesłano ${invoice.number} do kontroli`, 'Faktura zakupu', 'Odrzucono', { route: `/zobowiazania/${invoice.id}` })
      toast('Faktura wróciła do kontroli.')
      refreshKeep(ctx)
    },
    'invoice:add-to-batch'(ctx) {
      const invoice = findInvoice(ctx.data, ctx.params.id)
      const batchId = ctx.data.paymentBatch.id
      store.update((d) => addTransfer(d, findInvoice(d, invoice.id)))
      audit(`Dodano ${invoice.number} do paczki ${batchId}`, 'Paczka płatności', 'Zapisano', { route: `/platnosci/${slug(batchId)}` })
      toast(`Faktura dodana do paczki ${batchId}.`, 'success')
      refreshKeep(ctx)
    },
    'doc:preview'(ctx) {
      openDocumentDialog(ctx.data, findInvoice(ctx.data, ctx.params.id))
    },
    'doc:attach'(ctx) {
      ctx.root.querySelector('[data-change="doc:attached"]').click()
    },
    'doc:attached'(ctx, event, element) {
      const file = element.files?.[0]
      if (!file) return
      store.update((d) => { findInvoice(d, ctx.params.id).document = { name: file.name, pages: 1, added: d.today } })
      audit(`Dodano dokument ${file.name}`, 'Faktura zakupu', 'Zapisano', { route: `/zobowiazania/${ctx.params.id}` })
      toast('Dokument dodany.', 'success')
      refreshKeep(ctx)
    },
    'order:show'(ctx) {
      const invoice = findInvoice(ctx.data, ctx.params.id)
      const order = ctx.data.purchaseOrders.find((item) => item.id === invoice.orderId)
      if (order) openOrderDialog(ctx.data, order)
    },
  },
})

function addTransfer(d, invoice, targetBatch = d.paymentBatch) {
  if (!invoice || !targetBatch) return
  if (targetBatch.transfers.some((transfer) => transfer.invoiceId === invoice.id)) return
  targetBatch.transfers.push({ invoiceId: invoice.id, recipient: shortName(invoice.supplier), account: recipientAccount(invoice), due: invoice.dueDate, amount: invoiceOutstanding(invoice) })
}

/* ══ Invoice check (three-way match) ════════════════════════════════ */
const CONTROL_SORT = {
  description: (row) => row.line.description,
  invoice: (row) => row.invoiceTotal,
  order: (row) => row.orderTotal,
  receipt: (row) => row.receivedQty,
  diff: (row) => Math.abs(row.priceDiff) || Math.abs(row.qtyDiff),
}

function controlBanner(result, editable) {
  const right = `<div class="r"><b class="num">${result.linked} z 3</b><small>źródła powiązane</small></div>`
  if (result.state === 'missing') {
    const noOrder = !result.order
    const hint = !editable ? 'Porównanie nie zostało wykonane' : noOrder ? 'Powiąż zamówienie, aby zakończyć porównanie' : 'Powiąż odbiór, aby zakończyć porównanie'
    return `<div class="fin-banner"><div class="tx"><b>${noOrder ? 'Brakuje zamówienia' : 'Brakuje odbioru usługi'}</b><span>${hint}</span></div>${right}</div>`
  }
  if (result.state === 'ok') {
    return `<div class="fin-banner"><span class="glyph">${icon('check')}</span><div class="tx"><b>Faktura zgodna</b><span>${result.priceDiff ? 'Różnica ceny mieści się w limicie odchylenia' : 'Cena i ilość zgodne z zamówieniem i odbiorem'}</span></div>${right}</div>`
  }
  return `<div class="fin-banner"><span class="glyph warn">${icon('triangle-alert')}</span><div class="tx"><b>${result.priceOk ? 'Ilość niezgodna z odbiorem' : 'Różnica przekracza limit'}</b><span>Przekaż kierownikowi albo poproś dostawcę o korektę</span></div>${right}</div>`
}

function controlDocs(invoice, result, editable) {
  const verb = (linked) => (linked ? 'Zmień' : 'Wybierz')
  const orderTile = result.order
    ? `<div><div class="l">Zamówienie</div><div class="v">${esc(result.order.id)}</div><div class="s num">${result.orderQty} ${esc(result.unit)}, ${fmt.zl(result.orderTotal)}</div></div>`
    : `<div><div class="l">Zamówienie</div><div class="v">Nie wybrano</div></div>`
  const receiptTile = result.receipt
    ? `<div><div class="l">Odbiór usługi</div><div class="v">${esc(result.receipt.id)}</div><div class="s num">${result.qtyReceived} ${esc(result.unit)}, ${dayMonth(result.receipt.date)}</div></div>`
    : `<div><div class="l">Odbiór usługi</div><div class="v">Nie wybrano</div></div>`
  return `
    <section class="fin-section">
      <div class="fin-section-head"><h2 class="s07-h2">Dokumenty do porównania</h2></div>
      <div class="fin-doc-tiles">
        <div class="fin-doc-tile"><div><div class="l">Faktura</div><div class="v">${esc(invoice.number)}</div><div class="s num">${esc(shortName(invoice.supplier))}, ${fmt.zl(invoiceGross(invoice))}</div></div><a class="btn btn-outline" href="#/zobowiazania/${esc(invoice.id)}">Otwórz</a></div>
        <div class="fin-doc-tile">${orderTile}${editable ? `<button class="btn btn-outline" type="button" data-action="control:choose" data-kind="order">${verb(result.order)}</button>` : ''}</div>
        <div class="fin-doc-tile">${receiptTile}${editable && result.order ? `<button class="btn btn-outline" type="button" data-action="control:choose" data-kind="receipt">${verb(result.receipt)}</button>` : ''}</div>
      </div>
    </section>`
}

function controlRows(result, sort) {
  const unit = esc(result.unit)
  return sorted(result.rows, sort, CONTROL_SORT).map((row) => {
    const difference = row.priceDiff !== 0
      ? `<b>${fmt.zl(row.priceDiff, { sign: true })}</b><span class="sub">Cena</span>`
      : row.qtyDiff !== 0
        ? `<b>${row.qtyDiff > 0 ? '+' : '−'}${Math.abs(row.qtyDiff)} ${unit}</b><span class="sub">Ilość</span>`
        : `<b>0 zł</b><span class="sub">Zgodne</span>`
    return `
      <tr>
        <td><b>${esc(row.line.description)}</b><span class="sub">${row.line.qty} ${unit}</span></td>
        <td class="num"><b>${row.line.qty} × ${fmt.zl(row.line.price)}</b><span class="sub">${fmt.zl(row.invoiceTotal)}</span></td>
        <td class="num">${row.orderLine ? `<b>${row.orderLine.qty} × ${fmt.zl(row.orderLine.price)}</b><span class="sub">${fmt.zl(row.orderTotal)}</span>` : `<b>Brak pozycji</b>`}</td>
        <td class="num"><b>${row.receivedQty} ${unit}</b><span class="sub">${row.qtyDiff === 0 ? 'Potwierdzone' : 'Niezgodne'}</span></td>
        <td class="num">${difference}</td>
      </tr>`
  }).join('')
}

function controlCompare(invoice, result, sort, editable) {
  const allOk = result.differing === 0
  const linesPill = allOk
    ? pill(`${result.rows.length} z ${result.rows.length} zgodne`, 'ok', 'circle-check')
    : pill(`${result.differing} ${plural(result.differing, 'różnica', 'różnice', 'różnic')}`, 'err', 'circle-alert')
  const over = result.state === 'over'
  const field = over
    ? `<div class="fin-field"><label for="ctl-note">Uzasadnienie dla kierownika *</label><input id="ctl-note" class="fin-input native" value="${esc(invoice.justification)}" placeholder="Opisz przyczynę różnicy" data-change="control:note" data-field="justification"${editable ? '' : ' disabled'}></div>`
    : `<div class="fin-field"><label for="ctl-note">Uwaga dla akceptującego</label><input id="ctl-note" class="fin-input native" value="${esc(invoice.controlNote)}" placeholder="Dodaj uwagę, jeśli potrzebna" data-change="control:note" data-field="controlNote"${editable ? '' : ' disabled'}></div>`
  const secondary = !editable
    ? ''
    : over
      ? `<div><button class="btn btn-outline" type="button" data-action="control:correction">Poproś o korektę</button></div>`
      : `<div><button class="btn btn-outline" type="button" data-action="control:escalate">Zgłoś różnicę</button></div>`
  return `
    <div class="fin-grid-main-aside s07-grid">
      <section class="fin-section">
        <div class="fin-section-head"><h2 class="s07-h2">Pozycje faktury</h2>${linesPill}</div>
        <table class="fin-table s07-lines">
          <thead><tr>
            ${th('Pozycja', 'description', sort)}
            ${th('Faktura', 'invoice', sort)}
            ${th('Zamówienie', 'order', sort)}
            ${th('Odbiór', 'receipt', sort)}
            ${th('Różnica', 'diff', sort)}
          </tr></thead>
          <tbody>
            ${controlRows(result, sort)}
            <tr class="tot"><td>Razem</td><td class="num">${fmt.zl(result.invoiceTotal)}</td><td class="num">${fmt.zl(result.orderTotal)}</td><td class="num">${result.qtyReceived} ${esc(result.unit)}</td><td class="num">${fmt.zl(result.priceDiff)}</td></tr>
          </tbody>
        </table>
        <h3 class="s07-h3">Kontrole</h3>
        <div class="s07-checks">
          <div><div><b>Cena</b><small class="num">Limit odchylenia ${fmt.zl(result.limit)}</small></div>${result.priceOk ? pill('W normie', 'ok', 'circle-check') : pill('Poza limitem', 'err', 'circle-alert')}</div>
          <div><div><b>Ilość</b><small class="num">${result.qtyOk ? `${result.qtyInvoice} ${esc(result.unit)} na fakturze i w odbiorze` : `${result.qtyInvoice} ${esc(result.unit)} na fakturze, ${result.qtyReceived} ${esc(result.unit)} w odbiorze`}</small></div>${result.qtyOk ? pill('Zgodne', 'ok', 'circle-check') : pill('Niezgodne', 'err', 'circle-alert')}</div>
        </div>
      </section>
      <aside class="fin-section s07-aside">
        <div class="fin-result">
          <span class="s07-result-title">Wynik kontroli</span>
          <div class="big num">${fmt.zl(result.priceDiff)}</div>
          <div>Różnica ceny względem zamówienia</div>
          ${result.priceOk ? '' : `<div class="num">Przekroczenie ${fmt.zl(result.priceDiff - result.limit)}</div>`}
        </div>
        ${field}
        ${invoice.correctionRequest ? `<div class="fin-kv dense"><div><span>Prośba o korektę</span><span class="num">${fmt.money(invoice.correctionRequest.expected)}</span></div></div>` : ''}
        ${secondary}
      </aside>
    </div>`
}

function controlEmpty(result) {
  const kind = result.order ? 'receipt' : 'order'
  return `
    <section class="fin-section s07-empty">
      <div class="fin-section-title">${icon('file-text')}Brak wyniku porównania</div>
      <button class="btn btn-primary" type="button" data-action="control:choose" data-kind="${kind}">${kind === 'receipt' ? 'Wybierz odbiór' : 'Wybierz zamówienie'}</button>
    </section>`
}

function openChooser(ctx, invoice, kind) {
  const d = ctx.data
  const result = controlResult(d, invoice)
  const isReceipt = kind === 'receipt'
  const options = isReceipt
    ? d.serviceReceipts.filter((receipt) => receipt.orderId === invoice.orderId).map((receipt) => {
        const qty = sum(receipt.lines, (line) => line.qty)
        return { id: receipt.id, note: `${qty} z ${result.qtyInvoice} ${result.unit} na fakturze, ${fmt.date(receipt.date)}`, full: qty === result.qtyInvoice }
      })
    : d.purchaseOrders.filter((order) => order.supplier === invoice.supplier).map((order) => {
        const total = sum(order.lines, (line) => line.qty * line.price)
        return { id: order.id, note: `${sum(order.lines, (line) => line.qty)} ${order.lines[0]?.unit || ''}, ${fmt.zl(total)}`, full: total === result.invoiceTotal }
      })
  const currentId = isReceipt ? invoice.receiptId : invoice.orderId
  const selected = options.find((option) => option.id === currentId)?.id || options.find((option) => option.full)?.id || options[0]?.id
  const label = isReceipt ? `Odbiory dla ${invoice.orderId}` : `Zamówienia dostawcy ${shortName(invoice.supplier)}`
  openDialog({
    title: isReceipt ? 'Wybierz odbiór usługi' : 'Wybierz zamówienie',
    subtitle: `Faktura ${invoice.number}`,
    width: 440,
    body: dialogBody(`
      <label class="fin-search"><span>${icon('search')}</span><input class="plain-input" type="text" placeholder="${isReceipt ? 'Szukaj numeru odbioru' : 'Szukaj numeru zamówienia'}" data-chooser-search aria-label="${isReceipt ? 'Szukaj numeru odbioru' : 'Szukaj numeru zamówienia'}"></label>
      <div class="s07-list-label">${esc(label)}</div>
      <div class="s07-options" role="radiogroup" aria-label="${esc(label)}">
        ${options.length
          ? options.map((option) => `<div class="fin-option${option.id === selected ? ' selected' : ''}" data-option="${esc(option.id)}"><button class="fin-radio" type="button" role="radio" aria-checked="${option.id === selected}" aria-label="${esc(option.id)}"></button><div><b>${esc(option.id)}</b><small class="num">${esc(option.note)}</small></div></div>`).join('')
          : `<div class="fin-empty">${isReceipt ? 'Brak odbiorów dla tego zamówienia' : 'Brak zamówień tego dostawcy'}</div>`}
      </div>`),
    footer: `<button class="btn btn-outline" type="button" data-action="dialog:close">Anuluj</button><button class="btn btn-primary" type="button" data-primary data-action="chooser:apply"${options.length ? '' : ' disabled'}>${isReceipt ? 'Powiąż odbiór' : 'Powiąż zamówienie'}</button>`,
    mount(root) {
      const items = [...root.querySelectorAll('[data-option]')]
      items.forEach((item) => item.addEventListener('click', () => {
        items.forEach((other) => {
          other.classList.toggle('selected', other === item)
          other.querySelector('.fin-radio').setAttribute('aria-checked', String(other === item))
        })
      }))
      root.querySelector('[data-chooser-search]').addEventListener('input', (event) => {
        const query = event.target.value.trim().toLowerCase()
        items.forEach((item) => { item.hidden = Boolean(query) && !item.getAttribute('data-option').toLowerCase().includes(query) })
      })
    },
    actions: {
      'chooser:apply'(dialogCtx) {
        const picked = dialogCtx.dialog.querySelector('[data-option].selected:not([hidden])')?.getAttribute('data-option')
        if (!picked) { toast('Wybierz pozycję z listy.', 'error'); return }
        store.update((draft) => {
          const target = findInvoice(draft, invoice.id)
          if (isReceipt) target.receiptId = picked
          else {
            if (target.orderId !== picked) target.receiptId = null
            target.orderId = picked
          }
          target.controls.order = orderControlLabel(controlResult(draft, target))
        })
        audit(`Powiązano ${picked} z ${invoice.number}`, 'Kontrola faktury', 'Zapisano', { route: `/zobowiazania/${invoice.id}/kontrola` })
        toast(isReceipt ? 'Odbiór powiązany z fakturą.' : 'Zamówienie powiązane z fakturą.', 'success')
        dialogCtx.close()
        ctx.refresh()
      },
    },
  })
}

function openEscalateDialog(ctx, invoice, result) {
  const approvers = [...new Set([approverFor(invoice), 'Kontroler finansowy', 'Dyrektor finansowy'])]
  openDialog({
    title: 'Przekaż różnicę do akceptacji',
    subtitle: `${invoice.number} / różnica ${fmt.money(result.priceDiff)}`,
    body: dialogBody(`
      <div class="fin-field"><label for="esc-approver">Akceptujący *</label>${selectHtml({ model: 'approver', options: approvers, value: approvers[0] }).replace('<select', '<select id="esc-approver"')}</div>
      <div class="fin-field"><label for="esc-reason">Uzasadnienie *</label><input id="esc-reason" class="fin-input native" data-model="justification" value="${esc(invoice.justification || (result.priceOk ? '' : 'Cena faktury wyższa niż w zamówieniu'))}" placeholder="Opisz przyczynę różnicy"></div>`),
    footer: dialogFooter({ primary: 'Przekaż', primaryAction: 'escalate:confirm' }),
    actions: {
      'escalate:confirm'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const justification = String(form.justification || '').trim()
        const input = dialogCtx.dialog.querySelector('#esc-reason')
        input.classList.toggle('invalid', !justification)
        if (!justification) { toast('Uzasadnienie jest wymagane.', 'error'); input.focus(); return }
        store.update((draft) => {
          const target = findInvoice(draft, invoice.id)
          target.controls.order = orderControlLabel(controlResult(draft, target))
          sendInvoiceToApproval(draft, target, { justification, approver: form.approver })
        })
        audit(`Przekazano różnicę ${invoice.number} do akceptacji`, 'Kontrola faktury', 'Przekazano', { route: `/zobowiazania/${invoice.id}` })
        toast(`Różnica przekazana, decyduje ${form.approver}.`, 'success')
        navigate(`/zobowiazania/${invoice.id}`)
      },
    },
  })
}

function openCorrectionSaved(ctx, invoice, expected) {
  openDialog({
    title: 'Prośba o korektę zapisana',
    subtitle: invoice.number,
    body: dialogBody(`
      <div class="fin-info-tile"><b>Do przekazania dostawcy</b><small>Treść prośby jest gotowa do sprawdzenia</small></div>
      <div class="fin-info-tile"><b>Oczekiwana wartość</b><small class="num">${fmt.money(expected)}</small></div>`),
    footer: `<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button><a class="btn btn-primary" data-primary href="#/zobowiazania/${esc(invoice.id)}">Otwórz fakturę</a>`,
  })
}

function openCorrectionDialog(ctx, invoice, result) {
  const saved = invoice.correctionRequest
  const prices = [...new Set((result.order?.lines || []).map((line) => line.price))]
  const defaults = saved || {
    reason: result.priceOk ? 'Ilość na fakturze niezgodna z odbiorem' : 'Cena na fakturze niezgodna z zamówieniem',
    expected: result.orderTotal,
    notes: !result.priceOk && prices.length === 1 ? `Proszę o korektę ceny jednostkowej do ${fmt.money(prices[0])}` : '',
  }
  openDialog({
    title: 'Przygotuj prośbę o korektę',
    subtitle: `${invoice.number} / ${invoice.supplier}`,
    body: dialogBody(`
      <div class="fin-field"><label for="cor-reason">Powód *</label><input id="cor-reason" class="fin-input native" data-model="reason" value="${esc(defaults.reason)}"></div>
      <div class="fin-field"><label for="cor-expected">Oczekiwana wartość (PLN) *</label><input id="cor-expected" class="fin-input native num" data-model="expected" inputmode="decimal" value="${fmt.number(defaults.expected)}"></div>
      <div class="fin-field"><label for="cor-notes">Uwagi</label><input id="cor-notes" class="fin-input native" data-model="notes" value="${esc(defaults.notes)}"></div>`),
    footer: dialogFooter({ primary: 'Zapisz prośbę', primaryAction: 'correction:save' }),
    actions: {
      'correction:save'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const reason = String(form.reason || '').trim()
        const expected = fmt.parseNumber(form.expected)
        dialogCtx.dialog.querySelector('#cor-reason').classList.toggle('invalid', !reason)
        dialogCtx.dialog.querySelector('#cor-expected').classList.toggle('invalid', expected <= 0)
        if (!reason || expected <= 0) { toast('Uzupełnij powód i oczekiwaną wartość.', 'error'); return }
        store.update((draft) => { findInvoice(draft, invoice.id).correctionRequest = { reason, expected, notes: String(form.notes || '').trim(), date: draft.today } })
        audit(`Przygotowano prośbę o korektę ${invoice.number}`, 'Kontrola faktury', 'Zapisano', { route: `/zobowiazania/${invoice.id}/kontrola` })
        toast('Prośba o korektę zapisana.', 'success')
        ctx.refresh()
        openCorrectionSaved(ctx, invoice, expected)
      },
    },
  })
}

function openConfirmDialog(ctx, invoice, result) {
  openDialog({
    title: 'Potwierdź zgodność',
    subtitle: invoice.number,
    body: dialogBody(`
      <div class="fin-field"><label for="cnf-note">Uwaga dla akceptującego</label><input id="cnf-note" class="fin-input native" data-model="note" value="${esc(invoice.controlNote || 'Cena i ilość zgodne z dokumentami')}"></div>
      <div class="fin-info-tile"><b>${result.linked} dokumenty powiązane</b><small>Faktura, zamówienie i odbiór</small></div>`),
    footer: dialogFooter({ primary: 'Potwierdź i przekaż', primaryAction: 'confirm:send' }),
    actions: {
      'confirm:send'(dialogCtx) {
        const note = String(dialogCtx.dialogState.form.note || '').trim()
        store.update((draft) => {
          const target = findInvoice(draft, invoice.id)
          target.controls.order = 'Zgodne'
          target.controlNote = note
          sendInvoiceToApproval(draft, target, { note })
        })
        audit(`Potwierdzono zgodność ${invoice.number}`, 'Kontrola faktury', 'Przekazano', { route: `/zobowiazania/${invoice.id}` })
        toast('Zgodność potwierdzona, faktura czeka na akceptację.', 'success')
        navigate(`/zobowiazania/${invoice.id}`)
      },
    },
  })
}

defineView({
  route: '/zobowiazania/:id/kontrola',
  nav: 'payables',
  title: 'Kontrola faktury',
  crumb: 'Kontrola faktury',
  render(ctx) {
    prepare()
    const d = ctx.data
    const invoice = findInvoice(d, ctx.params.id)
    if (!invoice) return notFound('Kontrola faktury', '/zobowiazania', 'Zobowiązania')
    const state = ctx.state
    state.sort ??= { key: 'description', dir: 1 }
    const result = controlResult(d, invoice)
    const editable = invoice.status === 'control'
    let actions = ''
    if (!editable) actions = statusPill(INVOICE_STATUS, invoice.status)
    else if (result.state === 'ok') actions = `${pill('Zgodne', 'ok', 'circle-check')}<button class="btn btn-primary" type="button" data-action="control:confirm">Potwierdź zgodność</button>`
    else if (result.state === 'over') actions = `${pill('Wymaga decyzji', 'warn', 'triangle-alert')}<button class="btn btn-primary" type="button" data-action="control:escalate">Przekaż do akceptacji</button>`
    return `
      <div class="v-payables s07-control fin-stack">
        <div class="fin-head">
          <div class="fin-head-text"><div><h1>Kontrola faktury</h1><p>${esc(invoice.number)}, ${esc(invoice.supplier)}</p></div></div>
          ${actions ? `<div class="fin-head-actions">${actions}</div>` : ''}
        </div>
        ${controlBanner(result, editable)}
        ${controlDocs(invoice, result, editable)}
        ${result.state === 'missing' ? (editable ? controlEmpty(result) : '') : controlCompare(invoice, result, state.sort, editable)}
      </div>`
  },
  actions: {
    sort: sortAction,
    'control:note'(ctx, event, element) {
      const field = element.getAttribute('data-field')
      store.update((d) => { findInvoice(d, ctx.params.id)[field] = element.value.trim() })
    },
    'control:choose'(ctx, event, element) {
      openChooser(ctx, findInvoice(ctx.data, ctx.params.id), element.getAttribute('data-kind'))
    },
    'control:confirm'(ctx) {
      const invoice = findInvoice(ctx.data, ctx.params.id)
      openConfirmDialog(ctx, invoice, controlResult(ctx.data, invoice))
    },
    'control:escalate'(ctx) {
      const invoice = findInvoice(ctx.data, ctx.params.id)
      openEscalateDialog(ctx, invoice, controlResult(ctx.data, invoice))
    },
    'control:correction'(ctx) {
      const invoice = findInvoice(ctx.data, ctx.params.id)
      openCorrectionDialog(ctx, invoice, controlResult(ctx.data, invoice))
    },
  },
})

/* ══ Payment batches registry ═══════════════════════════════════════ */
const BATCH_TABS = [['all', 'Wszystkie'], ['draft', 'Do akceptacji'], ['approval', 'Czeka na skarbnika'], ['approved', 'Zrealizowane']]
const BATCH_SORT = {
  id: (batch) => batch.id,
  date: (batch) => batch.executionDate,
  count: (batch) => batch.transfers.length,
  total: (batch) => batchTotal(batch),
  approver: (batch) => batch.approver,
  status: (batch) => BATCH_STATUS[batch.status].label,
}

function batchTable(ctx) {
  const state = ctx.state
  const query = state.q.trim().toLowerCase()
  const rows = sorted(
    allBatches(ctx.data).filter((batch) => (state.tab === 'all' || batch.status === state.tab) && (!query || `${batch.id} ${batch.transfers.map((transfer) => transfer.recipient).join(' ')}`.toLowerCase().includes(query))),
    state.sort,
    BATCH_SORT,
  )
  const body = rows.length
    ? rows.map((batch) => `
      <tr>
        <td class="name"><a href="#/platnosci/${esc(slug(batch.id))}">${esc(batch.id)}</a></td>
        <td class="c3 num">${fmt.dateShortYear(batch.executionDate)}</td>
        <td class="val num">${batch.transfers.length}</td>
        <td class="val num">${fmt.number(batchTotal(batch))}</td>
        <td class="c4">${esc(batch.approver)}</td>
        <td class="c5">${statusPill(BATCH_STATUS, batch.status)}</td>
      </tr>`).join('')
    : `<tr><td colspan="6"><div class="fin-empty">Brak paczek dla wybranych kryteriów</div></td></tr>`
  return `
    <div class="reg-table" data-region="table">
      <table class="fin-table">
        <thead><tr>
          ${th('Paczka', 'id', state.sort)}
          ${th('Data realizacji', 'date', state.sort, 'c3')}
          ${th('Przelewy', 'count', state.sort, 'val')}
          ${th('Kwota PLN', 'total', state.sort, 'val')}
          ${th('Akceptujący', 'approver', state.sort, 'c4')}
          ${th('Status', 'status', state.sort, 'c5')}
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
      <div class="fin-table-foot"><span>Wyświetlono ${rows.length} ${plural(rows.length, 'paczkę', 'paczki', 'paczek')}</span><span class="num">Razem ${fmt.money(sum(rows, batchTotal))}</span></div>
    </div>`
}

function newBatchId(d) {
  const [, month, day] = d.today.split('-')
  const base = `PP/2026/${month}${day}`
  let id = base
  let index = 2
  while (findBatch(d, id)) { id = `${base}-${index}`; index += 1 }
  return id
}

defineView({
  route: '/platnosci',
  nav: 'payments',
  title: 'Płatności',
  crumb: 'Płatności',
  render(ctx) {
    prepare()
    const state = ctx.state
    state.tab ??= 'all'
    state.sort ??= { key: 'date', dir: -1 }
    state.q ??= ''
    const current = ctx.data.paymentBatch
    return `
      <div class="v-payables fin-stack">
        <div class="fin-head">
          <div class="fin-head-text"><span class="fin-head-icon" aria-hidden="true">${icon('credit-card')}</span><div><h1>Płatności</h1></div></div>
          <div class="fin-head-actions">
            ${current.status === 'approved'
              ? `<button class="btn btn-primary" type="button" data-action="batch:new">${icon('plus')} Nowa paczka</button>`
              : `<a class="btn btn-primary" href="#/platnosci/${esc(slug(current.id))}">Otwórz paczkę ${esc(current.id)}</a>`}
          </div>
        </div>
        <div class="fin-toolbar">
          ${tabsHtml(BATCH_TABS, state.tab)}
          <div class="fin-toolbar-right">${searchHtml('Szukaj paczki lub odbiorcy', state.q)}</div>
        </div>
        ${batchTable(ctx)}
      </div>`
  },
  actions: {
    sort: sortAction,
    tab(ctx, event, element) {
      ctx.state.tab = element.getAttribute('data-tab')
      ctx.refresh()
    },
    search(ctx, event, element) {
      ctx.state.q = element.value
      replaceTable(ctx, batchTable(ctx))
    },
    'batch:new'() {
      let created = null
      store.update((d) => {
        d.paymentBatches ??= []
        d.paymentBatches.unshift(d.paymentBatch)
        const bank = d.accounts.find((account) => account.number === d.paymentBatch.sourceAccount)
        created = { id: newBatchId(d), sourceAccount: d.paymentBatch.sourceAccount, executionDate: d.today, approver: 'Skarbnik', status: 'draft', transfers: [], availableFunds: bank ? bank.balance : 0 }
        d.paymentBatch = created
      })
      audit(`Utworzono paczkę ${created.id}`, 'Paczka płatności', 'Zapisano', { route: `/platnosci/${slug(created.id)}` })
      toast(`Utworzono paczkę ${created.id}.`, 'success')
      navigate(`/platnosci/${slug(created.id)}`)
    },
  },
})

/* ══ Payment batch ══════════════════════════════════════════════════ */
const TRANSFER_SORT = {
  recipient: (transfer) => transfer.recipient,
  account: (transfer) => transfer.account,
  due: (transfer) => transfer.due,
  amount: (transfer) => transfer.amount,
}

function transferLabel(d, transfer) {
  const invoice = findInvoice(d, transfer.invoiceId)
  return `${transfer.recipient} / ${invoice ? invoice.number : transfer.invoiceId.replace(/-/g, '/')}`
}

function batchHeadActions(batch) {
  const preview = `<button class="btn btn-outline" type="button" data-action="batch:preview">Pobierz podgląd</button>`
  if (batch.status === 'draft') return `${statusPill(BATCH_STATUS, 'draft')}${preview}<button class="btn btn-primary" type="button" data-action="batch:send">Przekaż do akceptacji</button>`
  if (batch.status === 'approval') return `${statusPill(BATCH_STATUS, 'approval')}<button class="btn btn-outline" type="button" data-action="batch:withdraw">Cofnij do edycji</button><button class="btn btn-primary" type="button" data-action="batch:approve">Zatwierdź paczkę</button>`
  return `${statusPill(BATCH_STATUS, 'approved')}${preview}`
}

function openAddInvoices(ctx, batch) {
  const d = ctx.data
  const candidates = d.purchaseInvoices.filter((invoice) => invoice.status === 'approved' && invoiceOutstanding(invoice) >= 0.005 && !batchFor(d, invoice.id))
  openDialog({
    title: 'Dodaj faktury do paczki',
    subtitle: batch.id,
    body: dialogBody(candidates.length
      ? `<div class="s07-options" role="group" aria-label="Zatwierdzone faktury">${candidates.map((invoice) => `<label class="fin-option"><input type="checkbox" class="fin-check native" value="${esc(invoice.id)}" checked><div><b>${esc(shortName(invoice.supplier))} / ${esc(invoice.number)}</b><small class="num">${fmt.money(invoiceOutstanding(invoice))}, termin ${fmt.dateShortYear(invoice.dueDate)}</small></div></label>`).join('')}</div>`
      : `<div class="fin-empty">Brak zatwierdzonych faktur poza paczką</div>`),
    footer: candidates.length
      ? dialogFooter({ primary: 'Dodaj do paczki', primaryAction: 'transfers:add' })
      : `<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button><a class="btn btn-primary" data-primary href="#/zobowiazania">Otwórz zobowiązania</a>`,
    actions: {
      'transfers:add'(dialogCtx) {
        const picked = [...dialogCtx.dialog.querySelectorAll('input[type="checkbox"]:checked')].map((input) => input.value)
        if (!picked.length) { toast('Zaznacz co najmniej jedną fakturę.', 'error'); return }
        store.update((draft) => {
          const targetBatch = findBatch(draft, batch.id)
          if (!targetBatch) return
          picked.forEach((id) => addTransfer(draft, findInvoice(draft, id), targetBatch))
        })
        audit(`Dodano ${picked.length} ${plural(picked.length, 'fakturę', 'faktury', 'faktur')} do paczki ${batch.id}`, 'Paczka płatności', 'Zapisano', { route: `/platnosci/${slug(batch.id)}` })
        toast('Faktury dodane do paczki.', 'success')
        dialogCtx.close()
        refreshKeep(ctx)
      },
    },
  })
}

function openApproveBatch(ctx, batch) {
  const total = batchTotal(batch)
  openDialog({
    title: 'Zatwierdź paczkę płatności',
    subtitle: `${batch.id}, ${batch.approver}`,
    body: dialogBody(`
      <div class="fin-info-tile"><b>${transfersLabel(batch.transfers.length)}</b><small class="num">${fmt.money(total)} z rachunku ${esc(batch.sourceAccount)}</small></div>
      <div class="fin-info-tile"><b>Realizacja ${fmt.date(batch.executionDate)}</b><small>Faktury z paczki zostaną oznaczone jako zapłacone</small></div>`),
    footer: dialogFooter({ primary: 'Zatwierdź i zrealizuj', primaryAction: 'batch:execute' }),
    actions: {
      'batch:execute'(dialogCtx) {
        let outcome = { ok: false, error: 'Nie znaleziono paczki płatności.' }
        store.update((draft) => {
          const target = findBatch(draft, batch.id)
          if (!target) return
          outcome = executeBatch(draft, target)
        })
        if (!outcome.ok) {
          toast(outcome.error, 'error')
          dialogCtx.close()
          ctx.refresh()
          return
        }
        audit(`Zatwierdzono paczkę ${batch.id}`, 'Paczka płatności', 'Zatwierdzono', { route: `/platnosci/${slug(batch.id)}` })
        const summary = outcome.paidCount === batch.transfers.length
          ? `${outcome.paidCount} ${plural(outcome.paidCount, 'faktura zapłacona', 'faktury zapłacone', 'faktur zapłaconych')}`
          : `${batch.transfers.length} ${plural(batch.transfers.length, 'przelew zrealizowany', 'przelewy zrealizowane', 'przelewów zrealizowanych')}, ${outcome.paidCount} rozliczone w całości`
        toast(`Paczka zrealizowana, ${summary}.`, 'success')
        dialogCtx.close()
        ctx.refresh()
      },
    },
  })
}

defineView({
  route: '/platnosci/:id',
  nav: 'payments',
  title: 'Paczka płatności',
  crumb: 'Paczka płatności',
  render(ctx) {
    prepare()
    const d = ctx.data
    const batch = findBatch(d, ctx.params.id)
    if (!batch) return notFound('Paczka płatności', '/platnosci', 'Płatności')
    const state = ctx.state
    if (state.batchId !== batch.id) { state.batchId = batch.id; state.page = 0; state.sort = null }
    const sort = state.sort || { key: null, dir: 1 }
    const editable = batch.status === 'draft'
    const disabled = editable ? '' : ' disabled'
    const transfers = state.sort ? sorted(batch.transfers, sort, TRANSFER_SORT) : batch.transfers
    const count = transfers.length
    const pages = Math.max(1, Math.ceil(count / PAGE_SIZE))
    state.page = Math.min(state.page, pages - 1)
    const start = state.page * PAGE_SIZE
    const visible = transfers.slice(start, start + PAGE_SIZE)
    const total = batchTotal(batch)
    const remaining = count - (start + visible.length)
    const bankAccounts = d.bankAccounts.map((account) => [account.id, `${account.id} ${account.name}`])
    const rows = visible.map((transfer) => {
      const invoice = findInvoice(d, transfer.invoiceId)
      const blocked = editable && invoice && invoice.status !== 'approved'
      return `
        <tr>
          <td>${invoice ? `<a class="link" href="#/zobowiazania/${esc(invoice.id)}">${esc(transferLabel(d, transfer))}</a>` : esc(transferLabel(d, transfer))}${blocked ? `<span class="sub pay-blocked">${icon('triangle-alert')}${esc(INVOICE_STATUS[invoice.status].label)}</span>` : ''}</td>
          <td class="num">${esc(transfer.account)}</td>
          <td class="num">${fmt.dateShortYear(transfer.due)}</td>
          <td class="w-in"><input class="fin-input native right num" value="${fmt.number(transfer.amount)}" inputmode="decimal" aria-label="Kwota przelewu ${esc(transfer.recipient)}" data-change="transfer:amount" data-invoice="${esc(transfer.invoiceId)}"${disabled}></td>
          <td class="act">${editable ? `<button class="btn btn-outline btn-icon-only" type="button" aria-label="Usuń przelew ${esc(transfer.recipient)}" data-action="transfer:remove" data-invoice="${esc(transfer.invoiceId)}">${icon('trash')}</button>` : ''}</td>
        </tr>`
    }).join('')
    return `
      <div class="v-payables fin-stack">
        <div class="fin-head">
          <div class="fin-head-text"><div><h1>Paczka płatności</h1><p>${esc(batch.id)}, ${transfersLabel(count)}</p></div></div>
          <div class="fin-head-actions">${batchHeadActions(batch)}</div>
        </div>

        <div class="fin-form-grid c3">
          <div class="fin-field"><label for="pb-account">Rachunek źródłowy *</label>${selectHtml({ change: 'batch:field', options: bankAccounts, value: batch.sourceAccount }).replace('<select', `<select id="pb-account" data-field="sourceAccount"${disabled}`)}</div>
          <div class="fin-field"><label for="pb-date">Data realizacji *</label>${dateButton('pb-date', batch.executionDate, 'executionDate', disabled)}</div>
          <div class="fin-field"><label for="pb-approver">Akceptujący *</label>${selectHtml({ change: 'batch:field', options: [...new Set([batch.approver, ...BATCH_APPROVERS])], value: batch.approver }).replace('<select', `<select id="pb-approver" data-field="approver"${disabled}`)}</div>
        </div>

        <section class="fin-section s10-transfers">
          <div class="fin-section-head">
            <h2 class="fin-section-title">${icon('file-text')}Przelewy</h2>
            ${editable ? `<div class="fin-section-actions"><button class="btn btn-outline" type="button" data-action="transfers:pick">Dodaj faktury</button></div>` : ''}
          </div>
          <table class="fin-table edit">
            <thead><tr>
              ${th('Odbiorca / faktura', 'recipient', sort)}
              ${th('Rachunek odbiorcy', 'account', sort)}
              ${th('Termin', 'due', sort)}
              ${th('Kwota (PLN) *', 'amount', sort, 'right w-in')}
              <th class="act"></th>
            </tr></thead>
            <tbody>${rows || `<tr><td colspan="5"><div class="fin-empty">Paczka nie zawiera przelewów</div></td></tr>`}</tbody>
          </table>
          ${count > PAGE_SIZE ? `<div class="fin-table-foot"><span class="muted num">${start + 1}–${start + visible.length} z ${count} ${plural(count, 'przelewu', 'przelewów', 'przelewów')}</span><div class="fin-section-actions">${state.page > 0 ? `<button class="btn btn-outline" type="button" data-action="page:prev">Poprzednie ${PAGE_SIZE}</button>` : ''}${remaining > 0 ? `<button class="btn btn-outline" type="button" data-action="page:next">Następne ${Math.min(PAGE_SIZE, remaining)}</button>` : ''}</div></div>` : ''}
        </section>

        <div class="fin-grid-3">
          <div class="fin-kpi"><div class="h"><span>${batch.status === 'approved' ? 'Zapłacono' : 'Do zapłaty'}</span>${icon('file-text')}</div><div class="v num">${fmt.money(total)}</div></div>
          <div class="fin-kpi"><div class="h"><span>Dostępne środki</span>${icon('landmark')}</div><div class="v num">${fmt.money(availableFundsFor(d, batch))}</div></div>
          <div class="fin-kpi"><div class="h"><span>Saldo po realizacji</span>${icon('wallet-cards')}</div><div class="v num">${fmt.money(availableFundsFor(d, batch) - total)}</div></div>
        </div>
      </div>`
  },
  actions: {
    sort: sortAction,
    'page:next'(ctx) { ctx.state.page += 1; refreshKeep(ctx) },
    'page:prev'(ctx) { ctx.state.page -= 1; refreshKeep(ctx) },
    'date:open'(ctx, event, element) {
      openDatePicker(element, element.getAttribute('data-value'), (value) => {
        store.update((d) => { findBatch(d, ctx.params.id).executionDate = value })
        toast('Zapisano ustawienia paczki.', 'success')
        refreshKeep(ctx)
      }, { min: ctx.data.today })
    },
    'batch:field'(ctx, event, element) {
      const field = element.getAttribute('data-field')
      if (!element.value) { refreshKeep(ctx); return }
      store.update((d) => { findBatch(d, ctx.params.id)[field] = element.value })
      toast('Zapisano ustawienia paczki.', 'success')
      if (field === 'sourceAccount') refreshKeep(ctx)
    },
    'transfer:amount'(ctx, event, element) {
      const invoiceId = element.getAttribute('data-invoice')
      const amount = fmt.parseNumber(element.value)
      const invoice = findInvoice(ctx.data, invoiceId)
      const max = invoice ? invoiceOutstanding(invoice) : Infinity
      if (amount <= 0 || amount > max) {
        toast(amount <= 0 ? 'Kwota przelewu musi być większa od zera.' : `Kwota nie może przekroczyć pozostałej kwoty faktury ${fmt.money(max)}.`, 'error')
        refreshKeep(ctx)
        return
      }
      store.update((d) => { findBatch(d, ctx.params.id).transfers.find((transfer) => transfer.invoiceId === invoiceId).amount = amount })
      refreshKeep(ctx)
    },
    'transfer:remove'(ctx, event, element) {
      const invoiceId = element.getAttribute('data-invoice')
      const batch = findBatch(ctx.data, ctx.params.id)
      const label = transferLabel(ctx.data, batch.transfers.find((transfer) => transfer.invoiceId === invoiceId))
      store.update((d) => {
        const target = findBatch(d, ctx.params.id)
        target.transfers = target.transfers.filter((transfer) => transfer.invoiceId !== invoiceId)
      })
      audit(`Usunięto przelew ${label} z paczki ${batch.id}`, 'Paczka płatności', 'Zapisano', { route: `/platnosci/${slug(batch.id)}` })
      toast('Przelew usunięty z paczki.')
      refreshKeep(ctx)
    },
    'transfers:pick'(ctx) {
      openAddInvoices(ctx, findBatch(ctx.data, ctx.params.id))
    },
    'batch:preview'(ctx) {
      const batch = findBatch(ctx.data, ctx.params.id)
      const lines = ['Odbiorca;Faktura;Rachunek odbiorcy;Termin;Kwota PLN', ...batch.transfers.map((transfer) => {
        const invoice = findInvoice(ctx.data, transfer.invoiceId)
        return `${transfer.recipient};${invoice ? invoice.number : transfer.invoiceId};${transfer.account};${transfer.due};${fmt.number(transfer.amount)}`
      })]
      download(`${slug(batch.id)}.csv`, lines.join('\n'))
      toast('Pobrano podgląd paczki.', 'success')
    },
    'batch:send'(ctx) {
      const batch = findBatch(ctx.data, ctx.params.id)
      if (!batch.transfers.length) { toast('Dodaj co najmniej jeden przelew.', 'error'); return }
      const blocked = batch.transfers.map((transfer) => findInvoice(ctx.data, transfer.invoiceId)).filter((invoice) => invoice && invoice.status !== 'approved')
      if (blocked.length) {
        toast(`${blocked[0].number} nie jest zatwierdzona${blocked.length > 1 ? `, podobnie ${blocked.length - 1} ${plural(blocked.length - 1, 'inna faktura', 'inne faktury', 'innych faktur')}` : ''}.`, 'error')
        return
      }
      const total = batchTotal(batch)
      if (total > availableFundsFor(ctx.data, batch)) { toast('Kwota paczki przekracza dostępne środki na wybranym rachunku.', 'error'); return }
      store.update((d) => { findBatch(d, batch.id).status = 'approval' })
      audit(`Przekazano paczkę ${batch.id} do akceptacji`, 'Paczka płatności', 'Przekazano', { route: `/platnosci/${slug(batch.id)}` })
      toast(`Paczka przekazana, decyduje ${batch.approver}.`, 'success')
      ctx.refresh()
    },
    'batch:withdraw'(ctx) {
      const batch = findBatch(ctx.data, ctx.params.id)
      store.update((d) => { findBatch(d, batch.id).status = 'draft' })
      audit(`Cofnięto paczkę ${batch.id} do edycji`, 'Paczka płatności', 'Zapisano', { route: `/platnosci/${slug(batch.id)}` })
      toast('Paczka wróciła do edycji.')
      ctx.refresh()
    },
    'batch:approve'(ctx) {
      openApproveBatch(ctx, findBatch(ctx.data, ctx.params.id))
    },
  },
})
