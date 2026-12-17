/* Dashboard: period selection drives all numbers; to-do cards, quick actions and recent operations navigate. */
import { defineView, escapeHtml, fmt, icon, navigate, openPopover, store, toast } from '../core.js'

const MONTH_SCALE = [0.74, 0.8, 0.86, 0.82, 0.88, 0.93, 0.98, 1.02, 1]

/* To-do rail derives from live data: invoices awaiting control, pending approvals, unmatched bank operations. */
export function computeTodos(d) {
  const todos = []
  const toControl = d.purchaseInvoices.filter((inv) => inv.status === 'control')
  if (toControl.length) todos.push({ id: 'todo-control', label: 'Sprawdź faktury', count: toControl.length, route: `/zobowiazania/${toControl[0].id}/kontrola` })
  const pendingApprovals = (d.approvalQueue || []).filter((item) => item.status === 'pending')
  const batchPending = ['draft', 'approval'].includes(d.paymentBatch.status) ? 1 : 0
  const approvals = pendingApprovals.length + batchPending
  if (approvals) todos.push({ id: 'todo-approvals', label: batchPending && !pendingApprovals.length ? 'Zaakceptuj płatności' : 'Zaakceptuj dokumenty', count: approvals, route: batchPending && !pendingApprovals.length ? '/platnosci' : '/akceptacje' })
  const openStatements = d.bankStatements.filter((st) => st.status === 'open')
  const unmatched = openStatements.reduce((sum, st) => sum + st.operations.filter((op) => op.status !== 'matched').length, 0)
  if (unmatched) todos.push({ id: 'todo-bank', label: unmatched === 1 ? 'Uzgodnij operację' : 'Uzgodnij operacje', count: unmatched, route: `/bank/${encodeURIComponent(openStatements[0].id)}` })
  const periodsToClose = d.periods.filter((p) => p.status === 'open' && p.closing && p.closing.submitted)
  if (periodsToClose.length) todos.push({ id: 'todo-close', label: 'Zatwierdź zamknięcie okresu', count: periodsToClose.length, route: `/zamkniecie/${periodsToClose[0].id}` })
  return todos
}

function periodIndex(period) {
  return Number(period.split('-')[1]) - 1
}

function dashboardNumbers(d, period) {
  const index = periodIndex(period)
  const upTo = Math.min(index, 8)
  const inflow = d.cashflow.inflow[upTo] * 1000
  const outflow = d.cashflow.outflow[upTo] * 1000
  const scale = MONTH_SCALE[upTo] ?? 1
  return {
    index: upTo,
    funds: Math.round(d.bankBalances.total * scale),
    overdue: Math.round(d.bankBalances.overdue * scale),
    due7: Math.round(d.bankBalances.due7 * scale),
    inflow,
    outflow,
    balance: inflow - outflow,
  }
}

export function barsHtml({ seriesA, seriesB, highlight, maxValue, yTicks, labelA, labelB, unit = 'Kwoty w tys. zł' }) {
  const n = seriesA.length
  const groups = seriesA
    .map((a, i) => `<div class="g"><i class="a" style="height:${Math.round((a / maxValue) * 100)}%"></i><i class="b" style="height:${Math.round((seriesB[i] / maxValue) * 100)}%"></i></div>`)
    .join('')
  const labels = Array.from({ length: n }, (_, i) => (i === highlight ? `<b>${fmt.monthShort(i)}</b>` : `<span>${fmt.monthShort(i)}</span>`)).join('')
  return `
    <div class="fin-bars" role="img" aria-label="${escapeHtml(labelA)} i ${escapeHtml(labelB)} po miesiącach">
      <div class="y">${yTicks.map((t) => `<span>${t}</span>`).join('')}</div>
      <div class="plot">${groups}</div>
      <div class="x">${labels}</div>
    </div>
    <div class="fin-legend"><span><i class="a"></i> ${escapeHtml(labelA)}</span><span><i class="b"></i> ${escapeHtml(labelB)}</span><span>${escapeHtml(unit)}</span></div>`
}

export function heroWave(caption = '') {
  return `<div class="fin-hero-wave" aria-hidden="true">
    <svg viewBox="0 0 1168 112" preserveAspectRatio="none">
      <path class="fill" d="M0 112 L0 96 C120 92 240 84 360 78 C480 72 600 68 720 60 C840 52 960 40 1080 28 L1168 20 L1168 112 Z"/>
      <path class="line" d="M0 96 C120 92 240 84 360 78 C480 72 600 68 720 60 C840 52 960 40 1080 28 L1168 20"/>
    </svg>${caption ? `<span class="caption">${escapeHtml(caption)}</span>` : ''}</div>`
}

export function periodButton(period, action = 'period:open') {
  return `<button class="btn btn-outline" type="button" data-action="${action}"><span>${escapeHtml(fmt.period(period))}</span>${icon('chevron-down')}</button>`
}

export function openPeriodPicker(anchor, selected, onPick, { allowed } = {}) {
  const year = selected.split('-')[0]
  const months = fmt.monthNames
    .map((name, i) => {
      const id = `${year}-${String(i + 1).padStart(2, '0')}`
      const disabled = allowed && !allowed.includes(id)
      return `<button type="button" data-period="${id}" ${id === selected ? 'aria-selected="true"' : ''} ${disabled ? 'disabled' : ''}>${name}</button>`
    })
    .join('')
  openPopover({
    anchor,
    align: 'right',
    width: '22.5rem',
    body: `<div class="fin-month-nav"><button type="button" aria-label="Poprzedni rok" data-year="-1">${icon('chevron-left')}</button><span>${year}</span><button type="button" aria-label="Następny rok" data-year="1">${icon('chevron-right')}</button></div><div class="fin-month-grid">${months}</div>`,
    mount(box, ctx) {
      box.querySelectorAll('[data-period]').forEach((button) => button.addEventListener('click', () => { ctx.close(); onPick(button.getAttribute('data-period')) }))
      box.querySelectorAll('[data-year]').forEach((button) => button.addEventListener('click', () => toast('Prototyp zawiera dane tylko dla roku 2026.')))
    },
  })
}

defineView({
  route: '/',
  nav: 'dashboard',
  title: 'Pulpit finansowy',
  crumb: 'Pulpit finansowy',
  render(ctx) {
    const d = ctx.data
    const period = d.selectedPeriod
    const n = dashboardNumbers(d, period)
    const todos = computeTodos(d)
    const todoCount = todos.reduce((sum, t) => sum + t.count, 0)
    const ops = d.accountOperations
    return `
      <div class="fin-head">
        <div class="fin-head-text"><div><h1>Pulpit finansowy</h1><p>Stan na ${fmt.date(d.today)}</p></div></div>
        <div class="fin-head-actions">
          ${periodButton(period)}
          <a class="btn btn-outline" href="#/ksiega/nowy-zapis">Nowy zapis</a>
        </div>
      </div>
      <section class="fin-hero">
        ${heroWave('Saldo rachunków od stycznia')}
        <div class="fin-hero-main">
          <div class="fin-hero-label">Środki na rachunkach <small>${fmt.dateShortYear(d.today)}</small></div>
          <div class="fin-hero-value num">${fmt.zl(n.funds)}</div>
          <div class="fin-hero-delta"><b class="num">${fmt.zl(n.balance, { sign: true })}</b> ${escapeHtml(monthLocative(period))}</div>
          <div class="fin-hero-stats">
            <div class="fin-stat"><span class="l">Zaległe zobowiązania</span><span class="v num">${fmt.zl(n.overdue)}</span></div>
            <div class="fin-stat"><span class="l">Do zapłaty w 7 dni</span><span class="v num">${fmt.zl(n.due7)}</span></div>
            <div class="fin-stat"><span class="l">Wpływy ${escapeHtml(monthLocative(period))}</span><span class="v num">${fmt.zl(n.inflow)}</span></div>
          </div>
          <a class="fin-link u" href="#/ksiega/saldo/131-01">Rachunki i salda ${icon('arrow-up-right')}</a>
        </div>
        <aside class="fin-hero-aside">
          <h2>Do zrobienia <span class="fin-count">${todoCount}</span></h2>
          ${todos.length ? todos.map((todo) => `<a class="fin-todo" href="#${todo.route}"><span class="n">${todo.count}</span><span class="tx">${escapeHtml(todo.label)}</span>${icon('chevron-right', 'trail')}</a>`).join('') : `<div class="fin-todo"><span class="n ok">${icon('check')}</span><span class="tx">Wszystko załatwione</span></div>`}
        </aside>
      </section>
      <div class="fin-quick">
        <a class="btn btn-primary" href="#/ksiega/nowy-zapis">${icon('file-plus')} Nowy zapis</a>
        <a class="btn btn-outline" href="#/zobowiazania">${icon('file-text')} Faktury KSeF</a>
        <a class="btn btn-outline" href="#/platnosci">${icon('credit-card')} Płatności</a>
        <a class="btn btn-outline" href="#/bank">${icon('landmark')} Uzgodnij bank</a>
        <a class="btn btn-outline" href="#/raporty">${icon('chart-no-axes-combined')} Raporty</a>
      </div>
      <div class="fin-grid-main-aside">
        <div>
          <div class="fin-chart-head">
            <h2>Przepływy pieniężne</h2>
            <button class="fin-select" type="button" style="width:auto;min-width:11.5rem" data-action="period:open"><span>2026 do ${escapeHtml(fmt.periodLower(period).split(' ')[0] === 'wrzesień' ? 'września' : genitive(period))}</span>${icon('chevron-down')}</button>
          </div>
          <div class="fin-stats" style="margin-top:1rem">
            <div class="fin-stat"><span class="l">Wpływy ${escapeHtml(monthLocative(period))}</span><span class="v num">${fmt.zl(n.inflow)}</span></div>
            <div class="fin-stat"><span class="l">Wydatki ${escapeHtml(monthLocative(period))}</span><span class="v num">${fmt.zl(n.outflow)}</span></div>
            <div class="fin-stat"><span class="l">Bilans ${escapeHtml(genitive(period))}</span><span class="v num accent">${fmt.zl(n.balance, { sign: true })}</span></div>
          </div>
          <div style="margin-top:1.5rem">
            ${barsHtml({ seriesA: d.cashflow.inflow.slice(0, n.index + 1), seriesB: d.cashflow.outflow.slice(0, n.index + 1), highlight: n.index, maxValue: 340, yTicks: [300, 200, 100, 0], labelA: 'Wpływy', labelB: 'Wydatki' })}
          </div>
        </div>
        <aside class="fin-rail">
          <div class="fin-between"><h2>Ostatnie operacje</h2><a class="fin-link u" href="#/bank">Zobacz bank ${icon('arrow-up-right')}</a></div>
          <div class="fin-list">
            ${ops.map((op) => `<div><div><a class="t link" href="#${op.route}">${escapeHtml(op.title)}</a><div class="s">${escapeHtml(op.ref)}</div></div><div class="r"><b class="num">${fmt.zl(op.amount, { sign: true })}</b><small>${fmt.dateShort(op.date)}</small></div></div>`).join('')}
          </div>
        </aside>
      </div>`
  },
  actions: {
    'period:open'(ctx, event, element) {
      openPeriodPicker(element, ctx.data.selectedPeriod, (period) => {
        store.update((d) => { d.selectedPeriod = period })
        ctx.refresh()
        toast(`Pulpit pokazuje ${fmt.periodLower(period)}.`)
      })
    },
  },
})

const LOCATIVE = ['w styczniu', 'w lutym', 'w marcu', 'w kwietniu', 'w maju', 'w czerwcu', 'w lipcu', 'w sierpniu', 'we wrześniu', 'w październiku', 'w listopadzie', 'w grudniu']
const GENITIVE = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia']
export function monthLocative(period) {
  return LOCATIVE[periodIndex(period)]
}
export function genitive(period) {
  return GENITIVE[periodIndex(period)]
}
