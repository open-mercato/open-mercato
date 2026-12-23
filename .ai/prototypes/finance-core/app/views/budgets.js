/* Budgets and approvals: budgets and limits, purchase requests checked against the cost-centre budget,
   approval rules and the queue of decisions (purchase requests and purchase invoices). */
import { audit, defineView, dialogFooter, escapeHtml, fmt, icon, navigate, openDialog, pill, selectHtml, store, toast } from '../core.js'
import { genitive, monthLocative, openPeriodPicker, periodButton } from './dashboard.js'

/* ── Constants ──────────────────────────────────────────────────── */
const BASE_PERIOD = '2026-09'
const BASE_ACTUAL = [236, 248, 260, 262, 282, 296, 318, 330, 340]
const CHART_PERIODS = BASE_ACTUAL.map((_, index) => `2026-${String(index + 1).padStart(2, '0')}`)
const EXTRA_CENTERS = ['MKT', 'HR']
const BUDGET_YEARS = [2026, 2027]
const RULE_DOCUMENTS = ['Faktura zakupu', 'Wniosek zakupowy', 'Paczka płatności', 'Korekta księgowa', 'Przekroczenie limitu']
const RULE_THRESHOLDS = ['Do 10 000', 'Powyżej 10 000', 'Do 50 000', 'Powyżej 50 000', 'Każda kwota', 'Ponad limit']
const RULE_APPROVERS = ['Kierownik działu', 'Kierownik + kontroler', 'Kontroler finansowy', 'Skarbnik', 'Dyrektor finansowy', 'Zarząd']
const RULE_STATES = ['Włączona', 'Wyłączona', 'Do aktualizacji']
const ORGANIZATIONS = ['Acme Polska', 'Acme Deutschland']
const SUBSTITUTIONS = ['Według ustawień organizacji', 'Przełożony akceptującego', 'Brak zastępstwa']
const DEFAULT_APPROVER = 'Kierownik działu'
const APPROVER_NOMINATIVE = {
  'Kierownik działu': 'kierownik działu',
  'Kierownik + kontroler': 'kierownik działu i kontroler finansowy',
  'Kontroler finansowy': 'kontroler finansowy',
  Skarbnik: 'skarbnik',
  'Dyrektor finansowy': 'dyrektor finansowy',
  Zarząd: 'zarząd',
}
const APPROVER_GENITIVE = {
  'Kierownik działu': 'kierownika działu',
  'Kierownik + kontroler': 'kierownika działu i kontrolera finansowego',
  'Kontroler finansowy': 'kontrolera finansowego',
  Skarbnik: 'skarbnika',
  'Dyrektor finansowy': 'dyrektora finansowego',
  Zarząd: 'zarządu',
}
const REQUEST_STATUS = {
  draft: ['Szkic', 'neutral', 'pencil'],
  approval: ['W akceptacji', 'info', 'clock'],
  approved: ['Zaakceptowany', 'ok', 'circle-check'],
  rejected: ['Odrzucony', 'err', 'circle-alert'],
}
const SEED_INVOICE = {
  id: 'FV-611', number: 'FV/611', supplier: 'Nordic Print', issueDate: '2026-09-22', dueDate: '2026-10-06', currency: 'PLN',
  status: 'approval',
  lines: [{ description: 'Materiały marketingowe', account: '402-10', center: 'ADM', gross: 7380 }],
  document: null, orderId: null, receiptId: null,
  controls: { duplicate: 'Nie wykryto', order: 'Brak', approval: 'Oczekuje' },
  controlNote: '', justification: '',
}

/* ── Seed and queue sync (idempotent, survives "reset data") ────── */
function expectedQueue(d) {
  return queueItems(d).map((item) => ({ id: item.key, kind: item.kind, ref: item.id, number: item.number, amount: item.amount, status: 'pending' }))
}

let syncing = false
function ensureData() {
  if (syncing) return
  const d = store.get()
  const needsSeed = !d.budgetCenters || !(d.seeded && d.seeded.budgets)
  const queue = JSON.stringify(needsSeed ? null : expectedQueue(d))
  if (!needsSeed && JSON.stringify(d.approvalQueue || []) === queue) return
  syncing = true
  try {
    store.update((data) => {
      data.budgetCenters ??= [...EXTRA_CENTERS]
      data.seeded ??= {}
      if (!data.seeded.budgets) {
        data.seeded.budgets = true
        if (!data.purchaseInvoices.some((invoice) => invoice.id === SEED_INVOICE.id)) data.purchaseInvoices.push(JSON.parse(JSON.stringify(SEED_INVOICE)))
      }
      data.approvalQueue = expectedQueue(data)
    })
  } finally {
    syncing = false
  }
}
store.subscribe(ensureData)
ensureData()

/* ── Domain helpers ─────────────────────────────────────────────── */
function periodIndex(period) {
  return Number(period.split('-')[1]) - 1
}

function enc(id) {
  return encodeURIComponent(id)
}

function requestRoute(id) {
  return `/budzety/wniosek/${enc(id)}`
}

function lowerFirst(text) {
  const value = String(text || '')
  return value.charAt(0).toLowerCase() + value.slice(1)
}

function money2(value) {
  return fmt.zl(value, { decimals: 2 })
}

function budgetCenters(d) {
  return [...d.costCenters.filter((center) => center !== 'Bez centrum'), ...(d.budgetCenters || [])]
}

function budgetFor(d, center, period) {
  const year = Number(period.split('-')[0])
  return d.budgets.find((budget) => budget.center === center && budget.year === year) || null
}

function usedIn(budget, period) {
  const extra = (budget.usedByPeriod && budget.usedByPeriod[period]) || 0
  if (period === BASE_PERIOD) return budget.used + extra
  const index = periodIndex(period)
  if (period.startsWith('2026') && index < BASE_ACTUAL.length) return Math.round((budget.used * BASE_ACTUAL[index]) / BASE_ACTUAL[8] / 100) * 100 + extra
  return extra
}

function budgetCheck(d, center, period, amount) {
  const budget = budgetFor(d, center, period)
  if (!budget) return { budget: null, over: false, amount }
  const limit = budget.monthlyLimit
  const used = usedIn(budget, period)
  const available = Math.max(limit - used, 0)
  const missing = Math.max(amount - available, 0)
  const after = used + amount
  return { budget, limit, used, available, amount, missing, after, over: missing > 0, percent: missing > 0 ? Math.max(1, Math.round((missing / limit) * 100)) : 0 }
}

function thresholdMatches(threshold, amount) {
  const number = Number(threshold.replace(/[^\d]/g, ''))
  if (threshold.startsWith('Do ')) return amount <= number
  if (threshold.startsWith('Powyżej ')) return amount > number
  return threshold === 'Każda kwota'
}

function ruleApprover(d, documentName, amount) {
  const rule = d.approvalRules.rules.find((item) => item.document === documentName && item.state !== 'Wyłączona' && thresholdMatches(item.threshold, amount))
  return rule ? rule.approver : null
}

function overLimitApprover(d) {
  const rule = d.approvalRules.rules.find((item) => item.document === 'Przekroczenie limitu' && item.state !== 'Wyłączona')
  return rule ? rule.approver : null
}

function requestApprover(d, request, check) {
  const result = check || budgetCheck(d, request.center, request.period, request.amount)
  if (result.over) return overLimitApprover(d) || DEFAULT_APPROVER
  return ruleApprover(d, 'Wniosek zakupowy', request.amount) || DEFAULT_APPROVER
}

function invoiceGross(invoice) {
  return invoice.lines.reduce((sum, line) => sum + (line.gross || 0), 0)
}

function queueItems(d) {
  const requests = d.purchaseRequests
    .filter((request) => request.status === 'approval')
    .map((request) => ({
      key: `request:${request.id}`, kind: 'request', id: request.id, number: request.id, title: request.title || request.subject,
      type: 'Wniosek zakupowy', amount: request.amount, date: request.sentOn || request.date, route: requestRoute(request.id),
      approver: request.approver || requestApprover(d, request),
    }))
  const invoices = d.purchaseInvoices
    .filter((invoice) => invoice.status === 'approval')
    .map((invoice) => {
      const amount = invoiceGross(invoice)
      return {
        key: `invoice:${invoice.id}`, kind: 'invoice', id: invoice.id, number: invoice.number, title: invoice.supplier,
        type: 'Faktura zakupu', amount, date: invoice.issueDate, route: `/zobowiazania/${invoice.id}`,
        approver: ruleApprover(d, 'Faktura zakupu', amount) || DEFAULT_APPROVER,
      }
    })
  return [...requests, ...invoices]
}

function nextRequestId(d) {
  const max = d.purchaseRequests.reduce((top, request) => Math.max(top, Number(request.id.split('/').pop()) || 0), 0)
  return `ZK/2026/${max + 1}`
}

function openPeriods(d) {
  return d.periods.filter((period) => period.status === 'open').map((period) => period.id)
}

/* ── Shared markup helpers ──────────────────────────────────────── */
function sortHeader(label, key, sort, action, cls = '') {
  const state = sort && sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'
  return `<th${cls ? ` class="${cls}"` : ''}><button class="sort" type="button" data-action="${action}" data-key="${key}" aria-sort="${state}">${escapeHtml(label)} ${icon('chevrons-up-down')}</button></th>`
}

function toggleSort(current, key) {
  if (current && current.key === key) return { key, dir: current.dir === 1 ? -1 : 1 }
  return { key, dir: 1 }
}

function sortRows(rows, sort, accessors) {
  if (!sort || !accessors[sort.key]) return rows
  const read = accessors[sort.key]
  return [...rows].sort((left, right) => {
    const a = read(left)
    const b = read(right)
    const order = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'pl')
    return order * sort.dir
  })
}

function wrap(html) {
  return `<div class="v-budgets">${html}</div>`
}

function requestPill(status) {
  const [label, tone, glyph] = REQUEST_STATUS[status] || REQUEST_STATUS.draft
  return pill(label, tone, glyph)
}

function keepScroll(ctx) {
  ctx.state.keepScroll = true
}

function applyKeepScroll(ctx) {
  ctx.keepScroll = Boolean(ctx.state.keepScroll)
  ctx.state.keepScroll = false
}

/* ── /budzety ───────────────────────────────────────────────────── */
function budgetNumbers(d, period) {
  const index = Math.min(periodIndex(period), BASE_ACTUAL.length - 1)
  const plan = d.budgetSeries.plan
  const actual = d.budgetSeries.actual
  const later = actual.slice(index + 1).reduce((sum, value) => sum + value, 0) * 1000
  const spent = d.budgetTotals.spent - later
  const annual = d.budgetTotals.annual
  return {
    index, annual, spent,
    available: annual - spent,
    percent: Math.round((spent / annual) * 100),
    planToDate: plan.slice(0, index + 1).reduce((sum, value) => sum + value, 0) * 1000,
    planMonth: plan[index] * 1000,
    actualMonth: actual[index] * 1000,
  }
}

function budgetBars(d, index) {
  const plan = d.budgetSeries.plan.slice(0, index + 1)
  const actual = d.budgetSeries.actual.slice(0, index + 1)
  const top = Math.max(400, Math.ceil(Math.max(...plan, ...actual) / 100) * 100)
  const ticks = [1, 0.75, 0.5, 0.25, 0].map((part) => Math.round(top * part))
  const groups = plan.map((value, i) => `<div class="g"><i class="a" style="height:${Math.round((value / top) * 100)}%"></i><i class="b" style="height:${Math.round((actual[i] / top) * 100)}%"></i></div>`).join('')
  const labels = plan.map((_, i) => `<span${i === index ? ' class="hl"' : ''}>${fmt.monthShort(i)}</span>`).join('')
  return `
    <div class="fin-bars" style="margin-top:1.5rem" role="img" aria-label="Plan i wykonanie po miesiącach, kwoty w tys. zł">
      <div class="y">${ticks.map((tick) => `<span>${tick}</span>`).join('')}</div>
      <div class="plot">${groups}</div>
      <div class="x">${labels}</div>
    </div>
    <div class="fin-legend"><span><i class="a"></i> Plan</span><span><i class="b"></i> Wykonanie</span><span>Kwoty w tys. zł</span></div>`
}

function chartPeriod(d) {
  return CHART_PERIODS.includes(d.selectedPeriod) ? d.selectedPeriod : BASE_PERIOD
}

function pickPeriod(ctx, element) {
  openPeriodPicker(element, chartPeriod(ctx.data), (period) => {
    store.update((d) => { d.selectedPeriod = period })
    keepScroll(ctx)
    ctx.refresh()
  }, { allowed: CHART_PERIODS })
}

function openNewBudget(ctx) {
  const d = ctx.data
  const centers = budgetCenters(d)
  const free = centers.find((center) => !d.budgets.some((budget) => budget.center === center && budget.year === 2026)) || centers[0]
  openDialog({
    title: 'Nowy budżet',
    subtitle: 'Budżety i limity',
    width: 600,
    body: wrap(`
      <div class="fin-field"><label for="vb-budget-name">Nazwa *</label><input id="vb-budget-name" class="fin-input native" type="text" data-model="name" autofocus></div>
      <div class="fin-field"><label for="vb-budget-year">Rok *</label>${selectHtml({ model: 'year', options: BUDGET_YEARS.map((year) => [year, String(year)]), value: 2026 }).replace('<select', '<select id="vb-budget-year"')}</div>
      <div class="fin-field"><label for="vb-budget-center">Centrum kosztów *</label>${selectHtml({ model: 'center', options: centers, value: free }).replace('<select', '<select id="vb-budget-center"')}</div>
      <div class="fin-field"><label for="vb-budget-limit">Limit roczny (PLN) *</label><input id="vb-budget-limit" class="fin-input native right num" type="text" inputmode="decimal" data-model="limit"></div>`),
    footer: dialogFooter({ primary: 'Zapisz budżet', primaryAction: 'budget:save' }),
    actions: {
      'budget:save'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const name = String(form.name || '').trim()
        const limit = fmt.parseNumber(form.limit)
        const year = Number(form.year)
        const center = form.center
        const root = dialogCtx.dialog
        root.querySelector('#vb-budget-name').classList.toggle('invalid', !name)
        root.querySelector('#vb-budget-limit').classList.toggle('invalid', !(limit > 0))
        if (!name || !(limit > 0)) { toast('Uzupełnij nazwę i limit roczny.', 'error'); return }
        if (store.get().budgets.some((budget) => budget.center === center && budget.year === year)) {
          root.querySelector('#vb-budget-center').classList.add('invalid')
          toast(`Centrum ${center} ma już budżet na rok ${year}.`, 'error')
          return
        }
        store.update((data) => {
          data.budgets.push({ id: `B-${center}-${year}`, name, center, year, annualLimit: limit, monthlyLimit: Math.round((limit / 12) * 100) / 100, used: 0 })
          if (year === 2026) {
            data.budgetTotals.annual += limit
            data.budgetTotals.planToDate += Math.round((limit * 9) / 12)
            data.budgetSeries.plan = data.budgetSeries.plan.map((value) => Math.round((value + limit / 12 / 1000) * 10) / 10)
          }
        })
        audit(`Dodano budżet ${name}`, 'Budżet', 'Zapisano', { route: '/budzety' })
        dialogCtx.close()
        toast('Budżet zapisany.', 'success')
        keepScroll(ctx)
        ctx.refresh()
      },
    },
    mount(root) {
      const limitInput = root.querySelector('#vb-budget-limit')
      limitInput.addEventListener('blur', () => {
        const value = fmt.parseNumber(limitInput.value)
        if (value > 0) { limitInput.value = fmt.number(value); limitInput.dispatchEvent(new Event('input', { bubbles: true })) }
      })
    },
  })
}

function openNewRequest(ctx, presetCenter) {
  const d = ctx.data
  const centers = [...new Set(d.budgets.map((budget) => budget.center))]
  const center = presetCenter && centers.includes(presetCenter) ? presetCenter : centers[0]
  const period = openPeriods(d).includes(d.selectedPeriod) ? d.selectedPeriod : BASE_PERIOD
  const budgetName = (value) => (budgetFor(store.get(), value, period) || {}).name || `Centrum ${value}`
  openDialog({
    title: 'Nowy wniosek',
    subtitle: budgetName(center),
    width: 600,
    body: wrap(`
      <div class="fin-field"><label for="vb-req-subject">Przedmiot zakupu *</label><input id="vb-req-subject" class="fin-input native" type="text" data-model="subject" autofocus></div>
      <div class="fin-field"><label for="vb-req-amount">Kwota (PLN) *</label><input id="vb-req-amount" class="fin-input native right num" type="text" inputmode="decimal" data-model="amount"></div>
      <div class="fin-field"><label for="vb-req-center">Centrum kosztów *</label>${selectHtml({ model: 'center', options: centers, value: center }).replace('<select', '<select id="vb-req-center"')}</div>`),
    footer: dialogFooter({ primary: 'Sprawdź budżet', primaryAction: 'request:check' }),
    actions: {
      'request:check'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const subject = String(form.subject || '').trim()
        const amount = fmt.parseNumber(form.amount)
        const root = dialogCtx.dialog
        root.querySelector('#vb-req-subject').classList.toggle('invalid', !subject)
        root.querySelector('#vb-req-amount').classList.toggle('invalid', !(amount > 0))
        if (!subject || !(amount > 0)) { toast('Uzupełnij przedmiot zakupu i kwotę.', 'error'); return }
        const data = store.get()
        const id = nextRequestId(data)
        const check = budgetCheck(data, form.center, period, amount)
        const request = { id, subject, title: subject, amount, center: form.center, period, justification: '', status: 'draft', date: data.today }
        if (!check.over) {
          request.status = 'approval'
          request.sentOn = data.today
          request.approver = requestApprover(data, request, check)
        }
        store.update((draft) => { draft.purchaseRequests.unshift(request) })
        dialogCtx.close()
        if (check.over) {
          audit(`Utworzono wniosek ${id}`, 'Wniosek zakupowy', 'Zapisano', { route: requestRoute(id) })
          toast(`Wniosek ${id} przekracza budżet centrum ${form.center}.`)
          navigate(requestRoute(id))
        } else {
          audit(`Wysłano wniosek ${id} do akceptacji`, 'Wniosek zakupowy', 'Przekazano', { route: requestRoute(id) })
          toast(`Wniosek ${id} przekazany do akceptacji.`, 'success')
          navigate('/akceptacje')
        }
      },
    },
    mount(root) {
      const amountInput = root.querySelector('#vb-req-amount')
      amountInput.addEventListener('blur', () => {
        const value = fmt.parseNumber(amountInput.value)
        if (value > 0) { amountInput.value = fmt.number(value); amountInput.dispatchEvent(new Event('input', { bubbles: true })) }
      })
      const centerSelect = root.querySelector('#vb-req-center')
      centerSelect.addEventListener('change', () => {
        const small = root.querySelector('.fin-modal-head small')
        if (small) small.textContent = budgetName(centerSelect.value)
      })
    },
  })
}

defineView({
  route: '/budzety',
  nav: 'budgets',
  title: 'Budżety i limity',
  crumb: 'Budżety i limity',
  render(ctx) {
    ensureData()
    applyKeepScroll(ctx)
    const d = ctx.data
    const period = chartPeriod(d)
    const n = budgetNumbers(d, period)
    const diff = n.actualMonth - n.planMonth
    const firstBudget = d.budgets[0]
    const sort = ctx.state.budgetSort
    const rows = sortRows(
      d.budgets.map((budget) => {
        const rowPeriod = `${budget.year}-${period.split('-')[1]}`
        const used = usedIn(budget, rowPeriod)
        return { budget, used, available: budget.monthlyLimit - used }
      }),
      sort,
      {
        name: (row) => row.budget.name,
        center: (row) => row.budget.center,
        year: (row) => row.budget.year,
        limit: (row) => row.budget.monthlyLimit,
        used: (row) => row.used,
        available: (row) => row.available,
      },
    )
    const requests = [...d.purchaseRequests].sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)).slice(0, 6)
    return wrap(`
      <div class="fin-head">
        <div class="fin-head-text"><div><h1>Budżety i limity</h1><p>Rok 2026</p></div></div>
        <div class="fin-head-actions">
          ${periodButton(period, 'period:open')}
          <button class="btn btn-primary" type="button" data-action="budget:new">Nowy budżet</button>
        </div>
      </div>
      <section class="fin-hero">
        <div class="fin-hero-wave" aria-hidden="true">
          <svg viewBox="0 0 1168 112" preserveAspectRatio="none">
            <path class="fill" d="M0 112 L0 96 C120 92 240 84 360 78 C480 72 600 68 720 60 C840 52 960 40 1080 28 L1168 20 L1168 112 Z"/>
            <path class="line" d="M0 96 C120 92 240 84 360 78 C480 72 600 68 720 60 C840 52 960 40 1080 28 L1168 20"/>
          </svg>
        </div>
        <div class="fin-hero-main">
          <div class="fin-hero-label">Dostępny budżet <small>rok 2026</small></div>
          <div class="fin-hero-value num">${fmt.zl(n.available)}</div>
          <div class="fin-hero-delta"><span class="hl num">${n.percent}%</span>budżetu wykorzystane</div>
          <div class="fin-hero-stats">
            <div class="fin-stat"><span class="l">Budżet roczny</span><span class="v num">${fmt.zl(n.annual)}</span></div>
            <div class="fin-stat"><span class="l">Wydatki</span><span class="v num">${fmt.zl(n.spent)}</span></div>
            <div class="fin-stat"><span class="l">Plan do ${escapeHtml(genitive(period))}</span><span class="v num">${fmt.zl(n.planToDate)}</span></div>
          </div>
        </div>
        <aside class="fin-hero-aside">
          <h2>Zarządzaj budżetem</h2>
          <a class="fin-todo" href="#/budzety" data-action="request:new">${icon('file-text', 't-icon')}<span class="tx">Nowy wniosek</span>${icon('chevron-right', 'trail')}</a>
          ${firstBudget ? `<a class="fin-todo" href="#/budzety" data-action="budget:open" data-center="${escapeHtml(firstBudget.center)}">${icon('wallet-cards', 't-icon')}<span class="tx">${escapeHtml(firstBudget.name)}</span>${icon('chevron-right', 'trail')}</a>` : ''}
          <a class="fin-todo" href="#/akceptacje">${icon('landmark', 't-icon')}<span class="tx">Wnioski do akceptacji</span>${icon('chevron-right', 'trail')}</a>
        </aside>
      </section>
      <div class="fin-grid-main-aside">
        <div>
          <div class="fin-chart-head">
            <h2>Plan i wykonanie</h2>
            <button class="fin-select" type="button" style="width:auto;min-width:11.5rem" data-action="period:open"><span>2026 do ${escapeHtml(genitive(period))}</span>${icon('chevron-down')}</button>
          </div>
          <div class="fin-stats" style="margin-top:1rem">
            <div class="fin-stat"><span class="l">Plan ${escapeHtml(monthLocative(period))}</span><span class="v num">${fmt.zl(n.planMonth)}</span></div>
            <div class="fin-stat"><span class="l">Wykonanie ${escapeHtml(monthLocative(period))}</span><span class="v num">${fmt.zl(n.actualMonth)}</span></div>
            <div class="fin-stat"><span class="l">${diff > 0 ? 'Powyżej planu' : 'Poniżej planu'}</span><span class="v num accent">${fmt.zl(Math.abs(diff))}</span></div>
          </div>
          ${budgetBars(d, n.index)}
        </div>
        <aside class="fin-rail">
          <h2>Ostatnie wnioski</h2>
          <div class="fin-list">
            ${requests.map((request) => `<div><div><a class="t link" href="#${requestRoute(request.id)}">${escapeHtml(request.title || request.subject)}</a><div class="s">${escapeHtml(request.id)}, centrum ${escapeHtml(request.center)}</div><div class="vb-state">${requestPill(request.status)}</div></div><div class="r"><span class="a num">${fmt.zl(request.amount)}</span><small>${fmt.dateShort(request.date)}</small></div></div>`).join('')}
          </div>
        </aside>
      </div>
      <section class="fin-section">
        <div class="fin-section-head"><h2 class="fin-section-title plain">${icon('wallet-cards')}Budżety centrów kosztów</h2><span class="fin-note">${escapeHtml(fmt.period(period))}</span></div>
        <table class="fin-table vb-budgets">
          <thead><tr>
            ${sortHeader('Budżet', 'name', sort, 'budgets:sort')}
            ${sortHeader('Centrum', 'center', sort, 'budgets:sort')}
            ${sortHeader('Rok', 'year', sort, 'budgets:sort')}
            ${sortHeader('Limit miesięczny', 'limit', sort, 'budgets:sort', 'right')}
            ${sortHeader('Wykorzystano', 'used', sort, 'budgets:sort', 'right')}
            ${sortHeader('Dostępne', 'available', sort, 'budgets:sort', 'right')}
            <th class="act"></th>
          </tr></thead>
          <tbody>
            ${rows.map(({ budget, used, available }) => `<tr>
              <td>${escapeHtml(budget.name)}</td>
              <td>${escapeHtml(budget.center)}</td>
              <td class="num">${budget.year}</td>
              <td class="right num">${money2(budget.monthlyLimit)}</td>
              <td class="right num">${money2(used)}</td>
              <td class="right num">${money2(available)}</td>
              <td class="act"><button class="btn btn-outline btn-sm" type="button" data-action="request:new" data-center="${escapeHtml(budget.center)}">Nowy wniosek</button></td>
            </tr>`).join('')}
          </tbody>
        </table>
      </section>`)
  },
  actions: {
    'period:open'(ctx, event, element) { pickPeriod(ctx, element) },
    'budget:new'(ctx) { openNewBudget(ctx) },
    'request:new'(ctx, event, element) { openNewRequest(ctx, element.getAttribute('data-center')) },
    'budget:open'(ctx, event, element) {
      const center = element.getAttribute('data-center')
      const draft = ctx.data.purchaseRequests.find((request) => request.center === center && request.status === 'draft')
      if (draft) navigate(requestRoute(draft.id))
      else openNewRequest(ctx, center)
    },
    'budgets:sort'(ctx, event, element) {
      ctx.state.budgetSort = toggleSort(ctx.state.budgetSort, element.getAttribute('data-key'))
      keepScroll(ctx)
      ctx.refresh()
    },
  },
})

/* ── /budzety/wniosek/:id ───────────────────────────────────────── */
function findRequest(d, id) {
  return d.purchaseRequests.find((request) => request.id === id) || null
}

function formCheck(d, form) {
  return budgetCheck(d, form.center, form.period, fmt.parseNumber(form.amount))
}

function budgetCardHtml(check, period, { showRequest = true } = {}) {
  if (!check.budget) {
    return `<section class="fin-section"><h2 class="fin-section-title">Budżet</h2><span class="fin-note">${escapeHtml(fmt.period(period))}</span><div class="fin-empty">Brak budżetu dla tego centrum kosztów</div></section>`
  }
  const head = `<h2 class="fin-section-title">${escapeHtml(check.budget.name)}</h2><span class="fin-note">${escapeHtml(fmt.period(period))}</span>`
  if (!showRequest) {
    return `<section class="fin-section">${head}
      <div class="fin-kv vb-kv">
        <div><span>Limit budżetu</span><span class="num">${money2(check.limit)}</span></div>
        <div><span>Wykorzystano</span><span class="num">${money2(check.used)}</span></div>
        <div><span>Dostępne na zakup</span><span class="num">${money2(check.limit - check.used)}</span></div>
      </div></section>`
  }
  const share = check.after > 0 ? Math.min(100, Math.round((check.limit / check.after) * 100)) : 100
  const usage = check.limit > 0 ? Math.round((check.after / check.limit) * 100) : 0
  const bar = check.over
    ? `<i style="width:${share}%"></i><i class="over" style="width:${100 - share}%"></i>`
    : `<i class="solo" style="width:${Math.min(100, usage)}%"></i>`
  return `<section class="fin-section">${head}
    <div class="fin-kv vb-kv">
      <div><span>Limit budżetu</span><span class="num">${money2(check.limit)}</span></div>
      <div><span>Wykorzystano</span><span class="num">${money2(check.used)}</span></div>
    </div>
    <hr class="fin-divider">
    <div class="fin-kv vb-kv">
      <div><span>Dostępne na zakup</span><span class="num">${money2(check.available)}</span></div>
      <div><span>Kwota tego wniosku</span><span class="num">${money2(check.amount)}</span></div>
    </div>
    <div class="fin-result info vb-result">
      <span class="t">${check.over ? 'Brakujące środki' : 'Pozostanie po zakupie'}</span>
      <span class="big num">${money2(check.over ? check.missing : check.available - check.amount)}</span>
      <small>${check.over ? `Zakup przekroczy limit budżetu o ${check.percent}%.` : 'Zakup mieści się w limicie budżetu.'}</small>
    </div>
    <div class="vb-after">
      <span class="fin-note">Po zakupie: <span class="num">${fmt.zl(check.after)} / ${fmt.zl(check.limit)}</span></span>
      <div class="fin-bar lg vb-bar" role="img" aria-label="Wykorzystanie budżetu po zakupie: ${usage}%">${bar}</div>
    </div>
  </section>`
}

function draftAsideHtml(d, form) {
  const check = formCheck(d, form)
  const extra = check.over && overLimitApprover(d)
    ? `<section class="fin-section">
        <h2 class="fin-section-title">Wymagana dodatkowa akceptacja</h2>
        <div class="fin-kv vb-kv"><div><span>Reguła</span><span>Przekroczenie limitu</span></div></div>
        <div><a class="btn btn-outline btn-sm" href="#/akceptacje?widok=zasady">Zasady akceptacji</a></div>
      </section>`
    : ''
  return budgetCardHtml(check, form.period) + extra
}

function draftApprover(d, form) {
  const check = formCheck(d, form)
  return requestApprover(d, { amount: check.amount, center: form.center, period: form.period }, check)
}

function draftFootLead(d, form) {
  return `Do akceptacji: ${escapeHtml(APPROVER_NOMINATIVE[draftApprover(d, form)] || lowerFirst(draftApprover(d, form)))}`
}

function justificationLabel(d, form) {
  return formCheck(d, form).over ? 'Dlaczego zakup wymaga dodatkowych środków? *' : 'Uzasadnienie'
}

function updateDraft(ctx) {
  const d = store.get()
  const form = ctx.state.form
  const root = ctx.root
  if (!root) return
  const aside = root.querySelector('[data-vb-aside]')
  if (aside) aside.innerHTML = draftAsideHtml(d, form)
  const lead = root.querySelector('[data-vb-lead]')
  if (lead) lead.innerHTML = draftFootLead(d, form)
  const label = root.querySelector('[data-vb-justification]')
  if (label) label.textContent = justificationLabel(d, form)
}

function saveDraftFields(ctx, request) {
  const form = ctx.state.form
  const subject = String(form.subject || '').trim()
  store.update((d) => {
    const target = findRequest(d, request.id)
    target.subject = subject
    target.title = subject
    target.amount = fmt.parseNumber(form.amount)
    target.center = form.center
    target.period = form.period
    target.justification = String(form.justification || '').trim()
  })
}

function markInvalid(ctx, fields) {
  ctx.root.querySelectorAll('[data-model]').forEach((element) => {
    element.classList.toggle('invalid', fields.includes(element.getAttribute('data-model')))
  })
}

function decisionCardHtml(request) {
  if (request.status === 'approval') {
    return `<section class="fin-section">
      <h2 class="fin-section-title">Przekazano do akceptacji</h2>
      <div class="fin-kv vb-kv"><div><span>Wysłano</span><span>${fmt.date(request.sentOn || request.date)}</span></div></div>
      <div><a class="btn btn-outline btn-sm" href="#/akceptacje?widok=zasady">Zasady akceptacji</a></div>
    </section>`
  }
  const decision = request.decision
  if (!decision) return ''
  return `<section class="fin-section">
    <h2 class="fin-section-title">Decyzja</h2>
    <div class="fin-kv vb-kv">
      <div><span>${request.status === 'approved' ? 'Zaakceptował' : 'Odrzucił'}</span><span>${escapeHtml(decision.by)}</span></div>
      <div><span>Data</span><span>${fmt.date(decision.date)}</span></div>
      ${decision.note ? `<div><span>${request.status === 'approved' ? 'Komentarz' : 'Powód'}</span><span class="vb-note">${escapeHtml(decision.note)}</span></div>` : ''}
    </div>
  </section>`
}

function staticFootHtml(request) {
  const back = `<a class="btn btn-outline" href="#/budzety">Wróć do budżetów</a>`
  if (request.status === 'approval') {
    const who = APPROVER_GENITIVE[request.approver] || lowerFirst(request.approver || DEFAULT_APPROVER)
    return `<div><span class="t">Wniosek wysłany do ${escapeHtml(who)}</span></div><div class="fin-row"><a class="btn btn-outline" href="#/akceptacje">Kolejka decyzji</a>${back}</div>`
  }
  if (request.status === 'rejected') {
    return `<div><span class="t">Wniosek odrzucony</span></div><div class="fin-row">${back}<button class="btn btn-primary" type="button" data-action="req:reopen">Popraw wniosek</button></div>`
  }
  return `<div><span class="t">Wniosek zaakceptowany</span></div>${back}`
}

defineView({
  route: '/budzety/wniosek/:id',
  nav: 'budgets',
  title: 'Wniosek zakupowy',
  crumb: 'Wniosek zakupowy',
  render(ctx) {
    ensureData()
    applyKeepScroll(ctx)
    const d = ctx.data
    const request = findRequest(d, ctx.params.id)
    if (!request) {
      return wrap(`<div class="fin-head"><div class="fin-head-text"><div><h1>Wniosek zakupowy</h1><p>${escapeHtml(ctx.params.id || '')}</p></div></div></div>
        <div class="fin-empty">Nie znaleziono wniosku</div>
        <div><a class="btn btn-outline" href="#/budzety">Wróć do budżetów</a></div>`)
    }
    const stamp = `${request.id}|${request.status}`
    if (ctx.state.stamp !== stamp) {
      ctx.state.stamp = stamp
      ctx.state.form = { subject: request.subject, amount: fmt.number(request.amount), center: request.center, period: request.period, justification: request.justification || '' }
    }
    const form = ctx.state.form
    const head = `
      <div class="fin-head vb-head">
        <div class="fin-head-text"><div><h1>Wniosek zakupowy</h1><p>${escapeHtml(request.id)}, ${escapeHtml(lowerFirst(request.subject))}</p></div></div>
        <div class="fin-head-actions">${requestPill(request.status)}</div>
      </div>`
    if (request.status !== 'draft') {
      const base = budgetCheck(d, request.center, request.period, request.amount)
      const card = budgetCardHtml(base, request.period, { showRequest: request.status === 'approval' })
      return wrap(`${head}
        <div class="fin-grid-main-aside wide vb-request vb-static">
          <section class="fin-section">
            <div class="fin-section-head"><h2 class="fin-section-title">${icon('file-text')}Dane zakupu</h2></div>
            <div class="fin-form-grid">
              <div class="fin-field"><span class="label">Przedmiot zakupu</span><span class="static">${escapeHtml(request.subject)}</span></div>
              <div class="fin-field"><span class="label">Kwota zakupu</span><span class="static num">${money2(request.amount)}</span></div>
              <div class="fin-field"><span class="label">Centrum kosztów</span><span class="static">${escapeHtml(request.center)}</span></div>
              <div class="fin-field"><span class="label">Okres budżetowy</span><span class="static">${escapeHtml(fmt.period(request.period))}</span></div>
              ${request.justification ? `<div class="fin-field"><span class="label">Uzasadnienie</span><span class="static">${escapeHtml(request.justification)}</span></div>` : ''}
            </div>
          </section>
          <aside class="fin-stack">${card}${decisionCardHtml(request)}</aside>
        </div>
        <div class="fin-foot-card">${staticFootHtml(request)}</div>`)
    }
    const centers = [...new Set([...d.budgets.map((budget) => budget.center), request.center])]
    const periods = [...new Set([...openPeriods(d), request.period])].sort()
    return wrap(`${head}
      <div class="fin-grid-main-aside wide vb-request">
        <section class="fin-section">
          <div class="fin-section-head"><h2 class="fin-section-title">${icon('file-text')}Dane zakupu</h2></div>
          <div class="fin-form-grid vb-form">
            <div class="fin-field"><label for="vb-subject">Przedmiot zakupu *</label><input id="vb-subject" class="fin-input native" type="text" data-model="subject"></div>
            <div class="fin-form-grid c2">
              <div class="fin-field"><label for="vb-amount">Kwota wniosku (PLN) *</label><input id="vb-amount" class="fin-input native right num" type="text" inputmode="decimal" data-model="amount" data-change="req:recalc" data-live></div>
              <div class="fin-field"><label for="vb-center">Centrum kosztów *</label>${selectHtml({ model: 'center', change: 'req:recalc', options: centers, value: form.center }).replace('<select', '<select id="vb-center"')}</div>
            </div>
            <div class="fin-field"><label for="vb-period">Okres budżetowy *</label>${selectHtml({ model: 'period', change: 'req:recalc', options: periods.map((id) => [id, fmt.period(id)]), value: form.period }).replace('<select', '<select id="vb-period"')}</div>
            <div class="fin-field">
              <label for="vb-justification" data-vb-justification>${escapeHtml(justificationLabel(d, form))}</label>
              <textarea id="vb-justification" class="fin-textarea native" data-model="justification"></textarea>
            </div>
          </div>
        </section>
        <aside class="fin-stack" data-vb-aside>${draftAsideHtml(d, form)}</aside>
      </div>
      <div class="fin-foot-card">
        <div><span class="t" data-vb-lead>${draftFootLead(d, form)}</span></div>
        <div class="fin-row">
          <button class="btn btn-outline" type="button" data-action="req:save-draft">Zapisz szkic</button>
          <button class="btn btn-primary" type="button" data-action="req:send">Wyślij do akceptacji</button>
        </div>
      </div>`)
  },
  actions: {
    'req:recalc'(ctx, event, element) {
      if (element.getAttribute('data-model') === 'amount' && event.type === 'change') {
        const value = fmt.parseNumber(element.value)
        element.value = fmt.number(value)
        ctx.state.form.amount = element.value
      }
      updateDraft(ctx)
    },
    'req:save-draft'(ctx) {
      const request = findRequest(ctx.data, ctx.params.id)
      if (!request) return
      if (!String(ctx.state.form.subject || '').trim()) { markInvalid(ctx, ['subject']); toast('Podaj przedmiot zakupu.', 'error'); return }
      saveDraftFields(ctx, request)
      audit(`Zapisano szkic wniosku ${request.id}`, 'Wniosek zakupowy', 'Zapisano', { route: requestRoute(request.id) })
      keepScroll(ctx)
      ctx.refresh()
      openDialog({
        title: 'Szkic zapisany',
        subtitle: `Wniosek ${request.id}`,
        body: wrap('<p>Wniosek nie został wysłany do akceptacji. Możesz wrócić do edycji i przesłać go później.</p>'),
        footer: `<button class="btn btn-primary" type="button" data-primary data-action="dialog:close">Wróć do wniosku</button>`,
      })
    },
    'req:send'(ctx) {
      const request = findRequest(ctx.data, ctx.params.id)
      if (!request) return
      const form = ctx.state.form
      const check = formCheck(ctx.data, form)
      const invalid = []
      if (!String(form.subject || '').trim()) invalid.push('subject')
      if (!(check.amount > 0)) invalid.push('amount')
      if (check.over && !String(form.justification || '').trim()) invalid.push('justification')
      markInvalid(ctx, invalid)
      if (invalid.length) { toast(invalid.includes('justification') && invalid.length === 1 ? 'Uzasadnij zakup ponad budżet.' : 'Uzupełnij wymagane pola wniosku.', 'error'); return }
      const approver = draftApprover(ctx.data, form)
      saveDraftFields(ctx, request)
      store.update((d) => {
        const target = findRequest(d, request.id)
        target.status = 'approval'
        target.sentOn = d.today
        target.approver = approver
      })
      audit(`Wysłano wniosek ${request.id} do akceptacji`, 'Wniosek zakupowy', 'Przekazano', { route: requestRoute(request.id) })
      toast(`Wniosek ${request.id} wysłany do akceptacji.`, 'success')
      ctx.refresh()
    },
    'req:reopen'(ctx) {
      const request = findRequest(ctx.data, ctx.params.id)
      if (!request) return
      store.update((d) => {
        const target = findRequest(d, request.id)
        target.status = 'draft'
        delete target.decision
      })
      audit(`Przywrócono wniosek ${request.id} do szkicu`, 'Wniosek zakupowy', 'Zapisano', { route: requestRoute(request.id) })
      toast('Wniosek wrócił do szkicu.')
      ctx.refresh()
    },
  },
})

/* ── /akceptacje ────────────────────────────────────────────────── */
function cloneRules(rules) {
  return JSON.parse(JSON.stringify(rules))
}

function rulesDraft(ctx) {
  if (!ctx.state.draft) {
    ctx.state.draft = cloneRules(ctx.data.approvalRules)
    ctx.state.dirty = false
  }
  return ctx.state.draft
}

function pathSteps(rule) {
  const names = { Kierownik: 'Kierownik działu', kontroler: 'Kontroler finansowy' }
  const approvers = rule.approver.split(' + ').map((part) => names[part] || part)
  return [
    ['Zgłoszenie', 'Autor dokumentu'],
    ...approvers.map((who, index) => [approvers.length > 1 ? `Akceptacja ${index + 1}` : 'Akceptacja', who]),
    ['Wynik', 'Dokument zatwierdzony'],
  ]
}

function ruleCaption(rule) {
  const amount = /\d/.test(rule.threshold) ? `${lowerFirst(rule.threshold)} PLN` : lowerFirst(rule.threshold)
  return `${rule.document}, ${amount}`
}

function plural(count, one, few, many) {
  const mod10 = count % 10
  const mod100 = count % 100
  if (count === 1) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
  return many
}

function rulesTabHtml(ctx) {
  const draft = rulesDraft(ctx)
  const sort = ctx.state.rulesSort
  const rules = sortRows(draft.rules, sort, {
    document: (rule) => rule.document,
    threshold: (rule) => rule.threshold,
    approver: (rule) => rule.approver,
    state: (rule) => rule.state,
  })
  const selected = draft.rules.find((rule) => rule.id === ctx.state.selectedRule) || draft.rules.find((rule) => rule.id === 'AR-2') || draft.rules[0]
  const active = draft.rules.filter((rule) => rule.state === 'Włączona').length
  const stale = draft.rules.filter((rule) => rule.state === 'Do aktualizacji').length
  const steps = selected ? pathSteps(selected) : []
  const ruleSelect = (rule, field, options) => {
    const list = options.includes(rule[field]) ? options : [rule[field], ...options]
    return `<select class="fin-select native" data-change="rule:set" data-id="${rule.id}" data-field="${field}" aria-label="${field === 'threshold' ? 'Próg' : field === 'approver' ? 'Akceptujący' : 'Stan'}">${list.map((option) => `<option${option === rule[field] ? ' selected' : ''}>${escapeHtml(option)}</option>`).join('')}</select>`
  }
  return `
    <div class="fin-form-grid c3 vb-filters">
      <div class="fin-field"><label for="vb-org">Organizacja *</label><select id="vb-org" class="fin-select native" data-change="rules:meta" data-field="organization">${ORGANIZATIONS.map((name) => `<option${name === draft.organization ? ' selected' : ''}>${escapeHtml(name)}</option>`).join('')}</select></div>
      <div class="fin-field vb-date"><label for="vb-from">Obowiązują od *</label><button id="vb-from" class="fin-select" type="button" data-action="rules:date"><span>${fmt.date(draft.validFrom)}</span>${icon('calendar')}</button><input class="vb-date-native" type="date" tabindex="-1" aria-hidden="true" data-change="rules:meta" data-field="validFrom" value="${escapeHtml(draft.validFrom)}"></div>
      <div class="fin-field"><label for="vb-sub">Zastępstwo akceptującego</label><select id="vb-sub" class="fin-select native" data-change="rules:meta" data-field="substitution">${SUBSTITUTIONS.map((name) => `<option${name === draft.substitution ? ' selected' : ''}>${escapeHtml(name)}</option>`).join('')}</select></div>
    </div>
    <section class="fin-section">
      <div class="fin-section-head"><h2 class="fin-section-title plain">${icon('file-text')}Reguły akceptacji</h2></div>
      <table class="fin-table vb-rules">
        <colgroup><col class="c-doc"><col class="c-limit"><col class="c-who"><col class="c-state"></colgroup>
        <thead><tr>
          ${sortHeader('Dokument', 'document', sort, 'rules:sort')}
          ${sortHeader('Próg (PLN) *', 'threshold', sort, 'rules:sort')}
          ${sortHeader('Akceptujący *', 'approver', sort, 'rules:sort')}
          ${sortHeader('Stan', 'state', sort, 'rules:sort', 'right')}
        </tr></thead>
        <tbody>
          ${rules.map((rule) => `<tr class="clickable${selected && rule.id === selected.id ? ' is-current' : ''}" data-action="rule:select" data-id="${rule.id}">
            <td>${escapeHtml(rule.document)}</td>
            <td>${ruleSelect(rule, 'threshold', RULE_THRESHOLDS)}</td>
            <td>${ruleSelect(rule, 'approver', RULE_APPROVERS)}</td>
            <td>${ruleSelect(rule, 'state', RULE_STATES)}</td>
          </tr>`).join('')}
        </tbody>
      </table>
      <div class="fin-table-foot vb-foot">
        <span class="fin-note">${active} ${plural(active, 'aktywna reguła', 'aktywne reguły', 'aktywnych reguł')}${stale ? `<i>/</i>${stale} ${plural(stale, 'reguła wymaga', 'reguły wymagają', 'reguł wymaga')} aktualizacji` : ''}</span>
        <button class="btn btn-outline" type="button" data-action="rule:add">Dodaj regułę</button>
      </div>
    </section>
    ${selected ? `<section class="fin-section">
      <div class="fin-section-head">
        <h2 class="fin-section-title plain">${icon('file-text')}Ścieżka akceptacji</h2>
        <span class="fin-note">${escapeHtml(ruleCaption(selected))}</span>
      </div>
      <div class="fin-path vb-path" style="grid-template-columns:repeat(${steps.length}, minmax(0, 1fr))">
        ${steps.map(([label, who], index) => `<div><span class="n"><i>${index + 1}</i>${escapeHtml(label)}</span><span class="who">${escapeHtml(who)}</span></div>`).join('')}
      </div>
    </section>` : ''}`
}

function queueTabHtml(ctx) {
  const d = ctx.data
  const sort = ctx.state.queueSort
  const items = sortRows(queueItems(d), sort, {
    number: (item) => item.number,
    type: (item) => item.type,
    amount: (item) => item.amount,
    approver: (item) => item.approver,
    date: (item) => item.date,
  })
  const total = items.reduce((sum, item) => sum + item.amount, 0)
  return `
    <section class="fin-section">
      <div class="fin-section-head"><h2 class="fin-section-title plain">${icon('clipboard-list')}Kolejka decyzji</h2>${items.length ? `<span class="fin-note">Razem <span class="num">${money2(total)}</span></span>` : ''}</div>
      ${items.length ? `<table class="fin-table vb-queue">
        <thead><tr>
          ${sortHeader('Dokument', 'number', sort, 'queue:sort')}
          ${sortHeader('Rodzaj', 'type', sort, 'queue:sort')}
          ${sortHeader('Kwota', 'amount', sort, 'queue:sort', 'right')}
          ${sortHeader('Akceptujący', 'approver', sort, 'queue:sort')}
          ${sortHeader('Data', 'date', sort, 'queue:sort')}
          <th class="act"></th>
        </tr></thead>
        <tbody>
          ${items.map((item) => `<tr>
            <td><a class="link u" href="#${item.route}">${escapeHtml(item.number)}</a><span class="sub">${escapeHtml(item.title)}</span></td>
            <td>${escapeHtml(item.type)}</td>
            <td class="right num">${money2(item.amount)}</td>
            <td>${escapeHtml(item.approver)}</td>
            <td>${fmt.dateShortYear(item.date)}</td>
            <td class="act"><div class="fin-row">
              <button class="btn btn-outline btn-sm" type="button" data-action="queue:reject" data-key="${escapeHtml(item.key)}">Odrzuć</button>
              <button class="btn btn-primary btn-sm" type="button" data-action="queue:approve" data-key="${escapeHtml(item.key)}">Akceptuj</button>
            </div></td>
          </tr>`).join('')}
        </tbody>
      </table>` : `<div class="fin-empty">Brak dokumentów do decyzji</div>`}
    </section>`
}

function applyDecision(item, approved, note) {
  const who = store.get().user.name
  store.update((d) => {
    const decision = { result: approved ? 'approved' : 'rejected', by: who, date: d.today, note }
    if (item.kind === 'request') {
      const request = findRequest(d, item.id)
      if (!request) return
      request.status = approved ? 'approved' : 'rejected'
      request.decision = decision
      if (approved) {
        const budget = budgetFor(d, request.center, request.period)
        if (budget) {
          if (request.period === BASE_PERIOD) budget.used += request.amount
          else {
            budget.usedByPeriod ??= {}
            budget.usedByPeriod[request.period] = (budget.usedByPeriod[request.period] || 0) + request.amount
          }
        }
        if (request.period.startsWith('2026')) {
          d.budgetTotals.spent += request.amount
          const index = periodIndex(request.period)
          if (index < d.budgetSeries.actual.length) d.budgetSeries.actual[index] = Math.round((d.budgetSeries.actual[index] + request.amount / 1000) * 10) / 10
        }
      }
    } else {
      const invoice = d.purchaseInvoices.find((entry) => entry.id === item.id)
      if (!invoice) return
      invoice.status = approved ? 'approved' : 'control'
      invoice.controls = { ...(invoice.controls || {}), approval: approved ? 'Zatwierdzono' : 'Odrzucono' }
      invoice.approvalDecision = decision
    }
  })
  audit(`${approved ? 'Zaakceptowano' : 'Odrzucono'} ${item.number}`, item.type, approved ? 'Zatwierdzono' : 'Odrzucono', { route: item.route })
}

function openDecision(ctx, key, approved) {
  const item = queueItems(ctx.data).find((entry) => entry.key === key)
  if (!item) return
  openDialog({
    title: approved ? 'Zaakceptuj dokument' : 'Odrzuć dokument',
    subtitle: `${item.number}, ${item.title}`,
    width: 440,
    body: wrap(`
      <div class="fin-kv vb-kv">
        <div><span>Rodzaj</span><span>${escapeHtml(item.type)}</span></div>
        <div><span>Kwota</span><span class="num">${money2(item.amount)}</span></div>
      </div>
      <div class="fin-field"><label for="vb-decision-note">${approved ? 'Komentarz' : 'Powód odrzucenia *'}</label><textarea id="vb-decision-note" class="fin-textarea native vb-short" data-model="note" autofocus></textarea></div>`),
    footer: dialogFooter({ primary: approved ? 'Akceptuj' : 'Odrzuć', primaryAction: 'decision:confirm', destructive: !approved }),
    actions: {
      'decision:confirm'(dialogCtx) {
        const note = String(dialogCtx.dialogState.form.note || '').trim()
        if (!approved && !note) {
          dialogCtx.dialog.querySelector('#vb-decision-note').classList.add('invalid')
          toast('Podaj powód odrzucenia.', 'error')
          return
        }
        applyDecision(item, approved, note)
        dialogCtx.close()
        toast(`${item.number}: ${approved ? 'zaakceptowano' : 'odrzucono'}.`, approved ? 'success' : 'neutral')
        keepScroll(ctx)
        ctx.refresh()
      },
    },
  })
}

function openHistory(ctx) {
  const entries = ctx.data.auditLog.filter((entry) => ['Zatwierdzono', 'Odrzucono'].includes(entry.result) && ['Wniosek zakupowy', 'Faktura zakupu'].includes(entry.object))
  openDialog({
    title: 'Historia decyzji',
    subtitle: 'Obieg akceptacji',
    width: 600,
    body: wrap(entries.length
      ? `<div class="fin-list vb-history">${entries.map((entry) => `<div><div>${entry.route ? `<a class="t link" href="#${entry.route}">${escapeHtml(entry.event)}</a>` : `<span class="t">${escapeHtml(entry.event)}</span>`}<div class="s">${escapeHtml(entry.user)}</div></div><div class="r"><span class="a">${escapeHtml(entry.result)}</span><small>${fmt.dateShort(entry.date)}, ${escapeHtml(entry.time)}</small></div></div>`).join('')}</div>`
      : `<div class="fin-empty">Brak decyzji</div>`),
    footer: `<button class="btn btn-outline" type="button" data-primary data-action="dialog:close">Zamknij</button>`,
  })
}

function openAddRule(ctx) {
  openDialog({
    title: 'Dodaj regułę',
    subtitle: 'Obieg akceptacji',
    width: 600,
    body: wrap(`
      <div class="fin-field"><label for="vb-rule-doc">Dokument *</label>${selectHtml({ model: 'document', options: RULE_DOCUMENTS, value: 'Wniosek zakupowy' }).replace('<select', '<select id="vb-rule-doc"')}</div>
      <div class="fin-field"><label for="vb-rule-threshold">Próg (PLN) *</label>${selectHtml({ model: 'threshold', options: RULE_THRESHOLDS, value: 'Każda kwota' }).replace('<select', '<select id="vb-rule-threshold"')}</div>
      <div class="fin-field"><label for="vb-rule-approver">Akceptujący *</label>${selectHtml({ model: 'approver', options: RULE_APPROVERS, value: DEFAULT_APPROVER }).replace('<select', '<select id="vb-rule-approver"')}</div>`),
    footer: dialogFooter({ primary: 'Dodaj regułę', primaryAction: 'rule:add-confirm' }),
    actions: {
      'rule:add-confirm'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const draft = rulesDraft(ctx)
        if (draft.rules.some((rule) => rule.document === form.document && rule.threshold === form.threshold)) {
          toast('Taka reguła już istnieje.', 'error')
          return
        }
        const top = draft.rules.reduce((max, rule) => Math.max(max, Number(rule.id.split('-')[1]) || 0), 0)
        const rule = { id: `AR-${top + 1}`, document: form.document, threshold: form.threshold, approver: form.approver, state: 'Włączona' }
        draft.rules.push(rule)
        ctx.state.dirty = true
        ctx.state.selectedRule = rule.id
        dialogCtx.close()
        keepScroll(ctx)
        ctx.refresh()
      },
    },
  })
}

defineView({
  route: '/akceptacje',
  nav: 'approvals',
  title: 'Obieg akceptacji',
  crumb: 'Obieg akceptacji',
  render(ctx) {
    ensureData()
    applyKeepScroll(ctx)
    const d = ctx.data
    const tab = ctx.query.widok === 'zasady' ? 'rules' : 'queue'
    const draft = rulesDraft(ctx)
    const pending = queueItems(d).length
    const stale = draft.rules.some((rule) => rule.state === 'Do aktualizacji')
    const status = ctx.state.dirty
      ? pill('Niezapisane zmiany', 'warn', 'pencil')
      : stale ? pill('Do aktualizacji', 'warn', 'triangle-alert') : pill('Zasady aktualne', 'ok', 'circle-check')
    return wrap(`
      <div class="fin-head">
        <div class="fin-head-text"><div><h1>Obieg akceptacji</h1></div></div>
        <div class="fin-head-actions">
          ${tab === 'rules' ? status : ''}
          <button class="btn btn-outline" type="button" data-action="history:open">Historia decyzji</button>
          ${tab === 'rules' ? `<button class="btn btn-primary" type="button" data-action="rules:save"${ctx.state.dirty ? '' : ' disabled'}>Zapisz zasady</button>` : ''}
        </div>
      </div>
      <div class="fin-tabs vb-tabs" role="tablist">
        <button type="button" role="tab" aria-selected="${tab === 'queue'}" data-action="tab:set" data-tab="queue">Do decyzji<span class="fin-count">${pending}</span></button>
        <button type="button" role="tab" aria-selected="${tab === 'rules'}" data-action="tab:set" data-tab="rules">Zasady akceptacji</button>
      </div>
      ${tab === 'rules' ? rulesTabHtml(ctx) : queueTabHtml(ctx)}`)
  },
  actions: {
    'tab:set'(ctx, event, element) {
      navigate(element.getAttribute('data-tab') === 'rules' ? '/akceptacje?widok=zasady' : '/akceptacje')
    },
    'history:open'(ctx) { openHistory(ctx) },
    'queue:sort'(ctx, event, element) {
      ctx.state.queueSort = toggleSort(ctx.state.queueSort, element.getAttribute('data-key'))
      keepScroll(ctx)
      ctx.refresh()
    },
    'queue:approve'(ctx, event, element) { openDecision(ctx, element.getAttribute('data-key'), true) },
    'queue:reject'(ctx, event, element) { openDecision(ctx, element.getAttribute('data-key'), false) },
    'rules:sort'(ctx, event, element) {
      ctx.state.rulesSort = toggleSort(ctx.state.rulesSort, element.getAttribute('data-key'))
      keepScroll(ctx)
      ctx.refresh()
    },
    'rules:meta'(ctx, event, element) {
      const draft = rulesDraft(ctx)
      const field = element.getAttribute('data-field')
      if (!element.value) { element.value = draft[field]; return }
      draft[field] = element.value
      ctx.state.dirty = true
      keepScroll(ctx)
      ctx.refresh()
    },
    'rules:date'(ctx, event, element) {
      const input = element.parentElement.querySelector('.vb-date-native')
      if (!input) return
      if (typeof input.showPicker === 'function') input.showPicker()
      else input.focus()
    },
    'rule:select'(ctx, event, element) {
      if (event.target.closest('select')) return
      ctx.state.selectedRule = element.getAttribute('data-id')
      keepScroll(ctx)
      ctx.refresh()
    },
    'rule:set'(ctx, event, element) {
      const draft = rulesDraft(ctx)
      const rule = draft.rules.find((entry) => entry.id === element.getAttribute('data-id'))
      if (!rule) return
      rule[element.getAttribute('data-field')] = element.value
      ctx.state.dirty = true
      ctx.state.selectedRule = rule.id
      keepScroll(ctx)
      ctx.refresh()
    },
    'rule:add'(ctx) { openAddRule(ctx) },
    'rules:save'(ctx) {
      const draft = rulesDraft(ctx)
      const saved = cloneRules(draft)
      saved.status = saved.rules.some((rule) => rule.state === 'Do aktualizacji') ? 'needs_update' : 'current'
      store.update((d) => { d.approvalRules = saved })
      audit('Zapisano zasady akceptacji', 'Obieg akceptacji', 'Zapisano', { route: '/akceptacje?widok=zasady' })
      ctx.state.draft = cloneRules(saved)
      ctx.state.dirty = false
      toast('Zasady akceptacji zapisane.', 'success')
      keepScroll(ctx)
      ctx.refresh()
    },
  },
})
