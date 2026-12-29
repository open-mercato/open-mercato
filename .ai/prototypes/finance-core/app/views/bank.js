/* Bank reconciliation and period close.
   /bank lists statements, /bank/:id reconciles one statement, /zamkniecie/:id? runs the period close checklist.
   Period checks are derived from live data: statements, invoice lines, recurring postings and journal balance. */
import { audit, defineView, dialogFooter, escapeHtml, fmt, icon, navigate, openDialog, pill, selectHtml, store, toast } from '../core.js'
import { openPeriodPicker } from './dashboard.js'

/* ── Fixtures owned by this family, seeded idempotently so they survive a data reset ── */
const SEED_VERSION = 1
const AUGUST_OPERATIONS = [
  { id: 'BO-A1', date: '2026-08-28', title: 'LogiTrans', ref: '292518840', amount: -8400, status: 'matched', matchedEntry: 'JE-2' },
  { id: 'BO-A2', date: '2026-08-31', title: 'Opłata bankowa', ref: '292519902', amount: -38, status: 'matched', matchedEntry: 'PK/08/2026/040' },
  { id: 'BO-A3', date: '2026-08-14', title: 'Acme Polska', ref: '292511376', amount: 21500, status: 'matched', matchedEntry: 'FS/2026/071' },
]
const IMPORT_BATCHES = [
  {
    file: 'WB-09-2026-uzupelnienie.csv',
    operations: [
      { title: 'Cloud Services', ref: '292630151', amount: -48250, status: 'proposed', proposedInvoice: 'FV-219', transferTitle: 'FV/219', matchedEntry: null },
      { title: 'LogiTrans', ref: '292630152', amount: -24960, status: 'proposed', proposedInvoice: 'FV-412', transferTitle: 'Transport wrzesień', matchedEntry: null },
    ],
  },
]
const RECURRING_TEMPLATES = [
  { id: 'RC-1', name: 'Czynsz biura', account: '402-10', center: 'ADM', amount: 18500 },
  { id: 'RC-2', name: 'Leasing floty', account: '402-10', center: 'LOG', amount: 9200 },
  { id: 'RC-3', name: 'Abonament oprogramowania', account: '402-10', center: 'IT', amount: 4300 },
]
const UNBALANCED_ENTRY = {
  id: 'JE-WB-8400', number: 'PK/09/2026/041', status: 'posted', type: 'Bankowy', eventDate: '2026-09-23', postingDate: '2026-09-23', period: '2026-09',
  description: 'Wpłata od klienta Acme Polska', reference: 'FS/2026/088', currency: 'PLN', attachments: [], origin: 'seed',
  lines: [
    { account: '131-01', description: 'Rachunek operacyjny', center: 'Bez centrum', debit: 8400, credit: 0 },
    { account: '', description: 'Acme Polska', center: 'Bez centrum', debit: 0, credit: 0 },
  ],
}

function ensureSeed() {
  if (store.get().bankSeed === SEED_VERSION) return
  store.update((d) => {
    const august = d.bankStatements.find((st) => st.id === 'WB/08/2026')
    if (august && !august.operations.length) august.operations = AUGUST_OPERATIONS.map((op) => ({ ...op }))
    d.bankStatements.forEach((st) => st.operations.forEach((op) => {
      if (op.id === 'BO-2') op.transferTitle ??= 'FV/88/09/2026'
    }))
    d.bankImportBatches ??= IMPORT_BATCHES.map((batch) => ({ ...batch, operations: batch.operations.map((op) => ({ ...op })) }))
    d.recurringTemplates ??= RECURRING_TEMPLATES.map((tpl) => ({ ...tpl }))
    const augustPeriod = d.periods.find((p) => p.id === '2026-08')
    if (augustPeriod?.closing) augustPeriod.closing.recurringCount ??= 12
    if (!d.journalEntries.some((entry) => entry.id === UNBALANCED_ENTRY.id)) {
      d.journalEntries.push({ ...UNBALANCED_ENTRY, lines: UNBALANCED_ENTRY.lines.map((line) => ({ ...line })) })
    }
    d.bankSeed = SEED_VERSION
  })
}

/* ── Small helpers ── */
function plural(n, one, few, many) {
  if (n === 1) return one
  const mod10 = n % 10
  const mod100 = n % 100
  return mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many
}
const opsWord = (n) => plural(n, 'operacja', 'operacje', 'operacji')
const pln = (value) => fmt.money(value, 'PLN')
const absPln = (value) => fmt.money(Math.abs(value), 'PLN')
const signedPln = (value) => fmt.money(value, 'PLN', { sign: true })
const statementHref = (id) => `#/bank/${encodeURIComponent(id)}`
const periodOf = (iso) => iso.slice(0, 7)
const same = (a, b) => Math.abs(a - b) < 0.005
const GENITIVE = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia']

function rangeLabel(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number)
  const [ty, tm, td] = to.split('-').map(Number)
  const lastDay = new Date(ty, tm, 0).getDate()
  if (fy === ty && fm === tm && fd === 1 && td === lastDay) return fmt.period(periodOf(to))
  if (from === to) return fmt.date(to)
  if (fy === ty && fm === tm) return `${fd}-${td} ${GENITIVE[tm - 1]} ${ty}`
  return `${fmt.dateShort(from)} do ${fmt.dateShortYear(to)}`
}

function sortHeader(label, key, sort, cls = '') {
  const active = sort && sort.key === key
  const aria = active ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none'
  return `<th${cls ? ` class="${cls}"` : ''}><button class="sort" type="button" data-action="sort" data-key="${key}" aria-sort="${aria}">${escapeHtml(label)} ${icon('chevrons-up-down')}</button></th>`
}
function cycleSort(state, key) {
  const sort = state.sort
  if (!sort || sort.key !== key) state.sort = { key, dir: 'asc' }
  else if (sort.dir === 'asc') state.sort = { key, dir: 'desc' }
  else state.sort = null
}
function sortRows(rows, sort, getters) {
  if (!sort || !getters[sort.key]) return rows
  const get = getters[sort.key]
  const sorted = [...rows].sort((a, b) => {
    const x = get(a)
    const y = get(b)
    return typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'pl')
  })
  return sort.dir === 'desc' ? sorted.reverse() : sorted
}

function downloadCsv(name, rows) {
  const csv = rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(';')).join('\n')
  const url = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

/* ── Domain helpers ── */
const accountName = (d, number) => d.accounts.find((acc) => acc.number === number)?.name || number
const bankAccount = (d, id) => d.bankAccounts.find((acc) => acc.id === id) || d.bankAccounts[0]
const unmatchedOps = (st) => st.operations.filter((op) => op.status !== 'matched')
const entryDebit = (entry) => entry.lines.reduce((sum, line) => sum + (Number(line.debit) || 0), 0)
const entryCredit = (entry) => entry.lines.reduce((sum, line) => sum + (Number(line.credit) || 0), 0)
const isPeriodClosed = (d, period) => d.periods.find((p) => p.id === period)?.status === 'closed'

function findStatement(d, id) {
  return d.bankStatements.find((st) => st.id === id) || d.bankStatements.find((st) => st.status === 'open') || d.bankStatements[0]
}

/* Every document an operation can be matched with, in one shape. */
function documentCandidates(d) {
  const purchases = d.purchaseInvoices.map((inv) => ({
    id: inv.id, kind: 'Faktura zakupowa', label: inv.number, party: inv.supplier, amount: inv.lines.reduce((sum, line) => sum + line.gross, 0),
    date: inv.issueDate, route: `/zobowiazania/${inv.id}`, text: `${inv.number} ${inv.supplier} ${inv.lines.map((line) => line.description).join(' ')}`,
  }))
  const sales = d.salesInvoices.map((inv) => ({
    id: inv.id, kind: 'Faktura sprzedaży', label: inv.number, party: inv.customer, amount: inv.lines.reduce((sum, line) => sum + line.amount, 0) * (inv.rate || 1),
    date: inv.issueDate, route: `/naleznosci/faktura/${inv.id}`, text: `${inv.number} ${inv.customer} ${inv.lines.map((line) => line.description).join(' ')}`,
  }))
  const entries = d.journalEntries.filter((entry) => entry.status === 'posted').map((entry) => ({
    id: entry.id, kind: 'Zapis księgowy', label: entry.number, party: entry.description, amount: Math.max(entryDebit(entry), entryCredit(entry)),
    date: entry.postingDate, route: `/ksiega/zapis/${entry.id}`, text: `${entry.number} ${entry.description} ${entry.reference || ''} ${entry.lines.map((line) => line.description).join(' ')}`,
  }))
  return [...purchases, ...sales, ...entries]
}
function resolveDocument(d, id) {
  if (!id) return null
  return documentCandidates(d).find((doc) => doc.id === id) || { id, kind: 'Dokument', label: id, party: '', amount: null, route: null }
}

function nextEntryRef(d, period) {
  const maxId = Math.max(0, ...d.journalEntries.map((entry) => Number((/^JE-(\d+)$/.exec(entry.id) || [])[1] || 0)), d.counters.JE || 0)
  const [year, month] = period.split('-')
  const prefix = `PK/${month}/${year}/`
  const maxSeq = Math.max(0, ...d.journalEntries.filter((entry) => String(entry.number).startsWith(prefix)).map((entry) => Number(entry.number.slice(prefix.length)) || 0))
  d.counters.JE = maxId + 1
  return { id: `JE-${maxId + 1}`, number: `${prefix}${String(maxSeq + 1).padStart(3, '0')}` }
}

function applyLinesToAccountBalances(d, lines, rate = 1) {
  lines.forEach((line) => {
    const account = d.accounts.find((acc) => acc.number === line.account)
    if (!account) return
    const delta = ((Number(line.debit) || 0) - (Number(line.credit) || 0)) * rate
    account.balance = Math.round((account.balance + (account.side === 'Winien' ? delta : -delta)) * 100) / 100
  })
}

function markMatched(d, op, doc) {
  op.status = 'matched'
  op.matchedEntry = doc.id
  const invoice = d.purchaseInvoices.find((inv) => inv.id === doc.id)
  if (invoice) {
    invoice.bankOperation = op.id
    if (invoice.status === 'approved') {
      invoice.status = 'paid'
      invoice.paidOn = op.date
      invoice.paidByBankOperation = op.id
    }
  }
}

/* ── /bank: statements registry ── */
const STATEMENT_TABS = [['all', 'Wszystkie'], ['open', 'Do uzgodnienia'], ['reconciled', 'Uzgodnione']]

function statementRows(d, state) {
  const query = (state.q || '').trim().toLowerCase()
  const rows = d.bankStatements
    .filter((st) => (state.tab && state.tab !== 'all' ? st.status === state.tab : true))
    .filter((st) => !query || `${st.id} ${bankAccount(d, st.accountId).name}`.toLowerCase().includes(query))
  return sortRows(rows, state.sort, {
    id: (st) => st.to,
    account: (st) => bankAccount(d, st.accountId).name,
    range: (st) => st.from,
    ops: (st) => st.operations.length,
    balance: (st) => st.bankBalance,
    status: (st) => (st.status === 'open' ? 0 : 1),
  })
}
function statementListBody(d, state) {
  const rows = statementRows(d, state)
  if (!rows.length) return `<tr><td colspan="7"><div class="fin-empty">Brak wyciągów dla wybranych filtrów</div></td></tr>`
  return rows.map((st) => {
    const left = unmatchedOps(st).length
    const status = st.status === 'reconciled' ? pill('Uzgodniony', 'ok', 'circle-check-solid') : pill(`${left} do uzgodnienia`, 'warn', 'triangle-alert')
    return `<tr>
      <td class="name"><a href="${statementHref(st.id)}">${escapeHtml(st.id)}</a></td>
      <td>${escapeHtml(bankAccount(d, st.accountId).name)}</td>
      <td>${escapeHtml(rangeLabel(st.from, st.to))}</td>
      <td class="val num">${st.operations.length}</td>
      <td class="val num">${fmt.number(st.bankBalance)}</td>
      <td class="c5">${status}</td>
      <td class="act"><a class="btn btn-outline" href="${statementHref(st.id)}">${st.status === 'open' ? 'Uzgodnij' : 'Otwórz'}</a></td>
    </tr>`
  }).join('')
}
function statementListFoot(d, state) {
  const count = statementRows(d, state).length
  return `Wyświetlono ${count} ${plural(count, 'wyciąg', 'wyciągi', 'wyciągów')}`
}

defineView({
  route: '/bank',
  nav: 'bank',
  title: 'Uzgodnienie banku',
  crumb: 'Uzgodnienie banku',
  render(ctx) {
    ensureSeed()
    const d = store.get()
    const state = ctx.state
    state.tab ??= 'all'
    return `<div class="v-bank vb-registry fin-stack">
      <div class="fin-head">
        <div class="fin-head-text"><span class="fin-head-icon" aria-hidden="true">${icon('landmark')}</span><div><h1>Wyciągi bankowe</h1></div></div>
        <div class="fin-head-actions">
          <button class="btn btn-primary" type="button" data-action="import:open">${icon('upload')} Importuj wyciąg</button>
        </div>
      </div>
      <div class="fin-toolbar">
        <div class="fin-tabs" role="tablist">
          ${STATEMENT_TABS.map(([id, label]) => `<button type="button" role="tab" aria-selected="${state.tab === id}" data-action="tab" data-tab="${id}">${label}</button>`).join('')}
        </div>
        <div class="fin-toolbar-right">
          <label class="fin-search w">${icon('search')}<input class="plain-input" type="search" placeholder="Szukaj wyciągu" aria-label="Szukaj wyciągu" value="${escapeHtml(state.q || '')}" data-change="search" data-live></label>
        </div>
      </div>
      <div class="reg-table">
        <table class="fin-table">
          <thead><tr>
            ${sortHeader('Wyciąg', 'id', state.sort)}
            ${sortHeader('Rachunek', 'account', state.sort)}
            ${sortHeader('Zakres operacji', 'range', state.sort)}
            ${sortHeader('Operacje', 'ops', state.sort, 'val')}
            ${sortHeader('Saldo banku (PLN)', 'balance', state.sort, 'val')}
            ${sortHeader('Status', 'status', state.sort, 'c5')}
            <th class="act"></th>
          </tr></thead>
          <tbody data-list-body>${statementListBody(d, state)}</tbody>
        </table>
        <div class="fin-table-foot"><span data-list-foot>${statementListFoot(d, state)}</span></div>
      </div>
    </div>`
  },
  actions: {
    tab(ctx, event, element) {
      ctx.state.tab = element.getAttribute('data-tab')
      ctx.refresh()
    },
    sort(ctx, event, element) {
      cycleSort(ctx.state, element.getAttribute('data-key'))
      ctx.refresh()
    },
    search(ctx, event, element) {
      ctx.state.q = element.value
      ctx.root.querySelector('[data-list-body]').innerHTML = statementListBody(store.get(), ctx.state)
      ctx.root.querySelector('[data-list-foot]').textContent = statementListFoot(store.get(), ctx.state)
    },
    'import:open'(ctx) {
      openImportDialog(ctx, null)
    },
  },
})

/* ── Dialog: import statement (s04-import) ── */
function openImportDialog(ctx, statement) {
  const d = store.get()
  const pendingBatches = d.bankImportBatches.filter((batch) => !batch.imported)
  const pending = pendingBatches[0] || null
  const accountId = statement?.accountId || d.bankAccounts[0].id
  openDialog({
    title: 'Załaduj przykładowy wyciąg',
    subtitle: bankAccount(d, accountId).name,
    body: `<div class="v-bank vb-dialog vb-strong">
      ${pending ? `<div class="fin-field"><label for="vb-import-file">Przykładowy plik wyciągu *</label><select id="vb-import-file" class="fin-select native" data-model="file">${pendingBatches.map((item) => `<option value="${escapeHtml(item.file)}">${escapeHtml(item.file)} (${item.operations.length} ${opsWord(item.operations.length)})</option>`).join('')}</select><small class="muted">Prototyp ładuje przygotowany zestaw przykładowych operacji (bez parsowania pliku lokalnego).</small></div>`
        : `<div class="fin-empty">Wszystkie przykładowe wyciągi zostały już załadowane.</div>`}
      <div class="fin-field"><label for="vb-import-account">Rachunek *</label><select id="vb-import-account" class="fin-select native" data-model="account">${d.bankAccounts.map((acc) => `<option value="${escapeHtml(acc.id)}"${acc.id === accountId ? ' selected' : ''}>${escapeHtml(acc.name)}</option>`).join('')}</select></div>
    </div>`,
    footer: pending
      ? dialogFooter({ primary: 'Załaduj przykładowy wyciąg', primaryAction: 'import:confirm' })
      : `<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button>`,
    actions: {
      'import:confirm'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        const file = String(form.file || '').trim()
        if (!file) return toast('Wybierz przykładowy plik wyciągu.', 'error')
        const data = store.get()
        if (data.bankStatements.some((st) => (st.imports || []).includes(file))) return toast('Ten przykładowy plik został już załadowany.', 'error')
        const batch = data.bankImportBatches.find((item) => !item.imported && item.file === file)
        if (!batch) return toast('Wybrany zestaw nie zawiera nowych operacji.', 'error')
        let targetId = null
        store.update((dd) => {
          const source = dd.bankImportBatches.find((item) => item.file === batch.file)
          source.imported = true
          let target = dd.bankStatements.find((st) => st.status === 'open' && st.accountId === form.account)
          const total = source.operations.reduce((sum, op) => sum + op.amount, 0)
          if (!target) {
            const last = [...dd.bankStatements].filter((st) => st.accountId === form.account).sort((a, b) => b.to.localeCompare(a.to))[0]
            const [year, month] = dd.today.split('-')
            let id = `WB/${month}/${year}`
            let suffix = 2
            while (dd.bankStatements.some((st) => st.id === id)) id = `WB/${month}/${year}-${suffix++}`
            target = { id, accountId: form.account, from: dd.today, to: dd.today, bankBalance: last ? last.bankBalance : 0, ledgerBalance: last ? last.ledgerBalance : 0, status: 'open', operations: [] }
            dd.bankStatements.unshift(target)
          }
          let counter = Math.max(0, ...dd.bankStatements.flatMap((st) => st.operations.map((op) => Number((/^BO-(\d+)$/.exec(op.id) || [])[1] || 0))))
          source.operations.forEach((op) => target.operations.push({ ...op, id: `BO-${++counter}`, date: dd.today }))
          target.bankBalance += total
          target.ledgerBalance += total
          if (dd.today > target.to) target.to = dd.today
          target.imports = [...(target.imports || []), file]
          const period = dd.periods.find((p) => p.id === periodOf(target.to))
          if (period?.closing) {
            period.closing.checks.bank = false
            period.closing.submitted = false
          }
          targetId = target.id
        })
        audit(`Załadowano przykładowy wyciąg ${file}`, 'Wyciąg bankowy', 'Zapisano', { route: `/bank/${encodeURIComponent(targetId)}` })
        toast(`Załadowano ${batch.operations.length} ${opsWord(batch.operations.length)} z przykładowego pliku ${file}.`, 'success')
        dialogCtx.close()
        navigate(`/bank/${encodeURIComponent(targetId)}`)
      },
    },
  })
}

/* ── Dialog: statement picker (s20-wyciagi) ── */
function openStatementPicker(ctx, statement) {
  const d = store.get()
  const list = d.bankStatements.filter((st) => st.accountId === statement.accountId)
  let selected = statement.id
  const options = () => list.map((st) => {
    const left = unmatchedOps(st).length
    const meta = st.status === 'reconciled' ? 'uzgodniono' : `${st.operations.length} ${opsWord(st.operations.length)}, ${left} do uzgodnienia`
    return `<button class="fin-option${st.id === selected ? ' selected' : ''}" type="button" data-statement="${escapeHtml(st.id)}"><span class="fin-radio" role="radio" aria-checked="${st.id === selected}"></span><span><span class="t">${escapeHtml(st.id)}</span><small>${escapeHtml(rangeLabel(st.from, st.to))} / ${meta}</small></span></button>`
  }).join('')
  openDialog({
    title: 'Wyciągi bankowe',
    subtitle: bankAccount(d, statement.accountId).name,
    body: `<div class="v-bank vb-dialog" data-picker>${options()}</div>`,
    footer: `<span class="lead"><a class="btn btn-outline" href="#/bank">Wszystkie wyciągi</a></span>${dialogFooter({ primary: 'Otwórz wyciąg', primaryAction: 'picker:open' })}`,
    mount(root) {
      const box = root.querySelector('[data-picker]')
      box.addEventListener('click', (event) => {
        const option = event.target.closest('[data-statement]')
        if (!option) return
        selected = option.getAttribute('data-statement')
        box.innerHTML = options()
      })
      box.addEventListener('dblclick', (event) => {
        if (event.target.closest('[data-statement]')) navigate(`/bank/${encodeURIComponent(selected)}`)
      })
    },
    actions: {
      'picker:open'(dialogCtx) {
        dialogCtx.close()
        navigate(`/bank/${encodeURIComponent(selected)}`)
      },
    },
  })
}

/* ── Dialog: find an existing document (s04-znajdz) ── */
function openFindDialog(ctx, statement, op) {
  const d = store.get()
  const periods = d.periods.map((p) => p.id)
  const opPeriod = periodOf(op.date)
  let selected = null
  const results = (form) => {
    const text = String(form.text || '').trim().toLowerCase()
    const amountText = String(form.amount || '').trim()
    const amount = amountText ? fmt.parseNumber(amountText) : null
    const matchedElsewhere = new Set(store.get().bankStatements.flatMap((st) => st.operations.filter((item) => item.status === 'matched').map((item) => item.matchedEntry)))
    return documentCandidates(store.get())
      .filter((doc) => !matchedElsewhere.has(doc.id))
      .filter((doc) => (form.period ? periodOf(doc.date) === form.period : true))
      .filter((doc) => !text || doc.text.toLowerCase().includes(text))
      .filter((doc) => amount === null || same(doc.amount, amount))
  }
  const resultsHtml = (form) => {
    const list = results(form)
    if (!list.some((doc) => doc.id === selected)) selected = list.length === 1 ? list[0].id : null
    if (!list.length) return `<div class="vb-empty">Nie znaleziono zapisów</div>`
    return list.map((doc) => `<button class="fin-option${doc.id === selected ? ' selected' : ''}" type="button" data-doc="${escapeHtml(doc.id)}"><span class="fin-radio" role="radio" aria-checked="${doc.id === selected}"></span><span class="grow"><span class="t">${escapeHtml(doc.label)}</span><small>${escapeHtml(doc.kind)}, ${escapeHtml(doc.party)}</small></span><span class="num">${pln(doc.amount)}</span></button>`).join('')
  }
  openDialog({
    title: 'Znajdź zapis w księdze',
    subtitle: `${op.title}, ${absPln(op.amount)}, ${fmt.date(op.date)}`,
    width: 600,
    body: `<div class="v-bank vb-dialog">
      <div class="fin-field"><label for="vb-find-text">Opis lub numer zapisu</label><input id="vb-find-text" class="fin-input native" data-model="text" value="${escapeHtml(op.title)}"></div>
      <div class="fin-form-grid c2">
        <div class="fin-field"><label for="vb-find-amount">Kwota (PLN)</label><input id="vb-find-amount" class="fin-input native right num" inputmode="decimal" data-model="amount" value="${fmt.number(Math.abs(op.amount))}"></div>
        <div class="fin-field"><label for="vb-find-period">Okres</label><select id="vb-find-period" class="fin-select native" data-model="period"><option value="">Wszystkie okresy</option>${periods.map((id) => `<option value="${id}"${id === opPeriod ? ' selected' : ''}>${fmt.period(id)}</option>`).join('')}</select></div>
      </div>
      <hr class="fin-divider" />
      <div class="vb-results" data-results></div>
    </div>`,
    footer: `<button class="btn btn-outline" type="button" data-action="dialog:close">Anuluj</button><button class="btn btn-primary" type="button" data-primary data-action="find:confirm">Dopasuj</button>`,
    mount(root, dialogCtx) {
      const form = dialogCtx.dialogState.form
      const box = root.querySelector('[data-results]')
      const primary = root.querySelector('[data-primary]')
      const paint = () => {
        box.innerHTML = resultsHtml(form)
        const empty = !box.querySelector('[data-doc]')
        primary.textContent = empty ? `Wróć do: ${op.title}` : 'Dopasuj'
        primary.disabled = !empty && !selected
      }
      root.querySelectorAll('[data-model]').forEach((field) => {
        field.addEventListener('input', paint)
        field.addEventListener('change', paint)
      })
      box.addEventListener('click', (event) => {
        const option = event.target.closest('[data-doc]')
        if (!option) return
        selected = option.getAttribute('data-doc')
        paint()
      })
      paint()
    },
    actions: {
      'find:confirm'(dialogCtx) {
        if (!selected) return dialogCtx.close()
        const doc = resolveDocument(store.get(), selected)
        if (doc.amount !== null && !same(doc.amount, Math.abs(op.amount))) return toast('Kwota zapisu różni się od kwoty operacji.', 'error')
        store.update((dd) => {
          const target = dd.bankStatements.find((st) => st.id === statement.id).operations.find((item) => item.id === op.id)
          markMatched(dd, target, doc)
        })
        audit(`Dopasowano operację ${op.ref} do ${doc.label}`, 'Wyciąg bankowy', 'Zapisano', { route: `/bank/${encodeURIComponent(statement.id)}` })
        toast(`Operacja dopasowana do ${doc.label}.`, 'success')
        dialogCtx.close()
        afterMatch(ctx, statement.id, op.id)
      },
    },
  })
}

/* After any match: move the selection on, and when nothing is left show the result dialog (s20-uzgodniony). */
function afterMatch(ctx, statementId, opId) {
  const st = store.get().bankStatements.find((item) => item.id === statementId)
  const next = unmatchedOps(st)[0]
  ctx.state.selected = next ? next.id : opId
  ctx.refresh()
  if (!next) openReconciledDialog(st)
}

function openReconciledDialog(st) {
  const total = st.operations.length
  const difference = st.ledgerBalance - st.bankBalance
  const posted = st.operations.filter((op) => op.postedEntry).length
  openDialog({
    title: 'Wyciąg uzgodniony',
    subtitle: st.id,
    body: `<div class="v-bank vb-dialog">
      <div class="fin-option"><div><span class="t">${total} z ${total} operacji ${plural(total, 'uzgodniona', 'uzgodnione', 'uzgodnionych')}</span><small>Saldo banku i księgi: <span class="num">${pln(st.bankBalance)}</span></small></div></div>
      <div class="fin-option"><div><span class="t">Różnica: <span class="num">${pln(difference)}</span></span><small>${posted ? 'Opłata bankowa została ujęta w zapisie' : 'Wszystkie operacje mają dokument w księdze'}</small></div></div>
    </div>`,
    footer: `<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button><a class="btn btn-primary" data-primary href="#/ksiega/saldo/${escapeHtml(st.accountId)}">Otwórz saldo rachunku</a>`,
  })
}

/* ── /bank/:id: reconciliation of one statement (s04, s20) ── */
const OP_FILTERS = [['all', 'Wszystkie'], ['open', 'Do uzgodnienia'], ['matched', 'Uzgodnione']]
const OP_STATUS_ORDER = { missing: 0, proposed: 1, matched: 2 }

function opStatusPill(op) {
  if (op.status === 'matched') return pill('Uzgodniono', 'ok', 'circle-check')
  if (op.status === 'proposed') return pill('Do potwierdzenia', 'neutral')
  return pill('Brak zapisu', 'warn', 'triangle-alert')
}
function visibleOps(st, state) {
  const query = (state.q || '').trim().toLowerCase()
  const rows = st.operations
    .filter((op) => (state.filter === 'open' ? op.status !== 'matched' : state.filter === 'matched' ? op.status === 'matched' : true))
    .filter((op) => !query || `${op.title} ${op.ref}`.toLowerCase().includes(query))
  return sortRows(rows, state.sort, {
    date: (op) => op.date,
    title: (op) => op.title,
    amount: (op) => op.amount,
    status: (op) => OP_STATUS_ORDER[op.status],
  })
}
function opsBody(st, state) {
  const rows = visibleOps(st, state)
  if (!rows.length) return `<tr><td colspan="4"><div class="fin-empty">Brak operacji dla wybranych filtrów</div></td></tr>`
  return rows.map((op) => `<tr class="clickable${op.id === state.selected ? ' selected' : ''}" data-action="op:select" data-id="${escapeHtml(op.id)}" tabindex="0">
      <td class="w-0 muted">${fmt.dateShort(op.date)}</td>
      <td>${escapeHtml(op.title)}<span class="sub">Ref. ${escapeHtml(op.ref)}</span></td>
      <td class="right amt num${op.id === state.selected && op.status === 'missing' ? ' accent' : ''}">${fmt.number(op.amount).replace(/^(?=\d)/, op.amount > 0 ? '+' : '')}</td>
      <td>${opStatusPill(op)}</td>
    </tr>`).join('')
}
function opsFoot(st, state) {
  const shown = visibleOps(st, state).length
  return `Wyświetlono ${shown} z ${st.operations.length} operacji`
}

function proposedPanel(d, st, op, readOnly) {
  const doc = resolveDocument(d, op.proposedInvoice)
  const others = unmatchedOps(st).filter((item) => item.id !== op.id)
  const next = others[0]
  const amountOk = doc && doc.amount !== null && same(doc.amount, Math.abs(op.amount))
  const partyOk = doc && doc.party && doc.party.toLowerCase().includes(op.title.toLowerCase().split(' ')[0])
  const titleOk = doc && String(op.transferTitle || '').toLowerCase().includes(String(doc.label).toLowerCase())
  const check = (ok, yes, no) => `<li class="${ok ? 'ok' : 'no'}">${icon(ok ? 'circle-check' : 'circle-alert')}${ok ? yes : no}</li>`
  return `<aside class="fin-section vb-match">
      <h2 class="fin-section-title">${icon('landmark')}Proponowane dopasowanie</h2>
      <div class="big num">${signedPln(op.amount)}</div>
      ${doc ? `<div class="vb-tile">
        <span class="l">${escapeHtml(doc.kind)}</span>
        ${doc.route ? `<a class="fin-link u" href="#${doc.route}">${escapeHtml(doc.label)}</a>` : `<span>${escapeHtml(doc.label)}</span>`}
        ${doc.amount !== null ? `<span class="a num">${pln(doc.amount)}</span>` : ''}
        <span class="l">${escapeHtml(doc.party)}</span>
      </div>
      <ul class="vb-checks">
        ${check(amountOk, 'Kwota zgodna', 'Kwota różni się od dokumentu')}
        ${check(partyOk, 'Kontrahent zgodny', 'Inny kontrahent na dokumencie')}
        ${check(titleOk, 'Numer faktury w tytule przelewu', 'Brak numeru faktury w tytule przelewu')}
      </ul>` : ''}
      ${readOnly ? '' : `<div class="fin-stack-sm">
        <button class="btn btn-outline btn-block" type="button" data-action="find:open">Wybierz inny zapis</button>
        <button class="btn btn-primary btn-block" type="button" data-action="match:confirm">Potwierdź dopasowanie</button>
        ${next ? `<button class="btn btn-outline btn-block" type="button" data-action="op:select" data-id="${escapeHtml(next.id)}">Przejdź do: ${escapeHtml(next.title)}, ${absPln(next.amount)}</button>` : ''}
      </div>`}
    </aside>`
}

function feeForm(d, st, op, state) {
  const outflow = op.amount < 0
  const accounts = d.accounts.filter((acc) => acc.type === (outflow ? 'Koszty' : 'Przychody'))
  const fallback = outflow ? (accounts.find((acc) => acc.number === '403-01') || accounts[0]) : accounts[0]
  const account = state.form?.[`account_${op.id}`] || fallback?.number
  const date = state.form?.[`date_${op.id}`] || op.date
  return { outflow, accounts, account, date, amount: Math.abs(op.amount), bank: bankAccount(d, st.accountId) }
}

function missingPanel(d, st, op, state, readOnly) {
  const form = feeForm(d, st, op, state)
  const counterName = accountName(d, form.account).toLowerCase()
  const bankName = form.bank.name.replace(/ [A-Z]{3}$/, '').toLowerCase()
  const debit = form.outflow ? counterName : bankName
  const credit = form.outflow ? bankName : counterName
  return `<aside class="fin-section vb-match">
      <h2 class="fin-section-title plain">${escapeHtml(op.title)}</h2>
      <div class="big num">${signedPln(op.amount)}</div>
      ${readOnly ? '' : `<button class="btn btn-outline btn-block" type="button" data-action="find:open">Znajdź istniejący zapis</button>
      <h3 class="vb-sub">${form.outflow ? 'Nowy zapis opłaty' : 'Nowy zapis wpływu'}</h3>
      <div class="fin-form-grid c2">
        <div class="fin-field">
          <label for="vb-fee-account">${form.outflow ? 'Konto kosztowe' : 'Konto przychodowe'} *</label>
          <select id="vb-fee-account" class="fin-select native" data-model="account_${escapeHtml(op.id)}" data-change="fee:change">${form.accounts.map((acc) => `<option value="${escapeHtml(acc.number)}"${acc.number === form.account ? ' selected' : ''}>${escapeHtml(acc.name)}</option>`).join('')}</select>
        </div>
        <div class="fin-field">
          <label for="vb-fee-date">Data księgowania *</label>
          <input id="vb-fee-date" class="fin-input native" type="date" data-model="date_${escapeHtml(op.id)}" value="${escapeHtml(form.date)}">
        </div>
      </div>
      <div class="fin-kv vb-kv">
        <div><span>Winien: ${escapeHtml(debit)}</span><span class="num">${pln(form.amount)}</span></div>
        <div><span>Ma: ${escapeHtml(credit)}</span><span class="num">${pln(form.amount)}</span></div>
        <div class="total"><span>Saldo księgi po zapisie</span><span class="num">${pln(st.ledgerBalance + op.amount)}</span></div>
      </div>
      <button class="btn btn-primary btn-block" type="button" data-action="fee:post">Zaksięguj i uzgodnij</button>`}
    </aside>`
}

function matchedPanel(d, st, op, readOnly) {
  const doc = resolveDocument(d, op.matchedEntry)
  const next = unmatchedOps(st)[0]
  return `<aside class="fin-section vb-match">
      <h2 class="fin-section-title">${icon('circle-check')}Dopasowanie</h2>
      <div class="big num">${signedPln(op.amount)}</div>
      ${doc ? `<div class="vb-tile">
        <span class="l">${escapeHtml(doc.kind)}</span>
        ${doc.route ? `<a class="fin-link u" href="#${doc.route}">${escapeHtml(doc.label)}</a>` : `<span>${escapeHtml(doc.label)}</span>`}
        ${doc.amount !== null ? `<span class="a num">${pln(doc.amount)}</span>` : ''}
        ${doc.party ? `<span class="l">${escapeHtml(doc.party)}</span>` : ''}
      </div>` : ''}
      ${readOnly ? '' : `<div class="fin-stack-sm">
        ${op.postedEntry ? '' : `<button class="btn btn-outline btn-block" type="button" data-action="match:undo">Cofnij dopasowanie</button>`}
        ${next ? `<button class="btn btn-outline btn-block" type="button" data-action="op:select" data-id="${escapeHtml(next.id)}">Przejdź do: ${escapeHtml(next.title)}, ${absPln(next.amount)}</button>` : ''}
      </div>`}
    </aside>`
}

function statementState(ctx) {
  ensureSeed()
  const d = store.get()
  const st = findStatement(d, ctx.params.id)
  const state = ctx.state
  if (state.statementId !== st.id) {
    Object.keys(state).forEach((key) => delete state[key])
    state.statementId = st.id
    state.filter = 'all'
  } else {
    ctx.keepScroll = true
  }
  if (!st.operations.some((op) => op.id === state.selected)) {
    const first = st.operations.find((op) => op.status === 'proposed') || st.operations.find((op) => op.status === 'missing') || st.operations[0]
    state.selected = first ? first.id : null
  }
  return { d, st, state, op: st.operations.find((item) => item.id === state.selected) || null }
}

defineView({
  route: '/bank/:id',
  nav: 'bank',
  title: 'Uzgodnienie bankowe',
  crumb: (ctx) => (ctx && ctx.params && ctx.params.id ? findStatement(store.get(), ctx.params.id).id : 'Uzgodnienie bankowe'),
  render(ctx) {
    const { d, st, state, op } = statementState(ctx)
    const readOnly = st.status !== 'open'
    const left = unmatchedOps(st)
    const leftSum = left.reduce((sum, item) => sum + Math.abs(item.amount), 0)
    const difference = st.ledgerBalance - st.bankBalance
    const counts = { all: st.operations.length, open: left.length, matched: st.operations.length - left.length }
    const account = bankAccount(d, st.accountId)
    const headPill = readOnly ? pill('Uzgodniony', 'ok', 'circle-check') : left.length ? pill(`${left.length} do uzgodnienia`, 'warn', 'triangle-alert') : pill('Wszystkie uzgodnione', 'ok', 'circle-check')
    const panel = !op ? `<aside class="fin-section vb-match"><div class="fin-empty">Wyciąg nie ma operacji</div></aside>`
      : op.status === 'matched' ? matchedPanel(d, st, op, readOnly)
        : op.status === 'proposed' ? proposedPanel(d, st, op, readOnly)
          : missingPanel(d, st, op, state, readOnly)
    return `<div class="v-bank vb-statement fin-stack">
      <div class="fin-head">
        <div class="fin-head-text"><div><h1>Uzgodnienie bankowe</h1></div></div>
        <div class="fin-head-actions">
          <button class="btn btn-outline" type="button" data-action="statements:open">Wróć do wyciągów</button>
          <button class="btn btn-outline" type="button" data-action="import:open">Importuj wyciąg</button>
          ${readOnly
            ? `<a class="btn btn-primary" href="#/zamkniecie/${periodOf(st.to)}">Zamknięcie okresu</a>`
            : `<button class="btn btn-primary" type="button" data-action="statement:finish"${left.length ? ' disabled' : ''}>Zakończ uzgodnienie</button>`}
        </div>
      </div>

      <div class="vb-fields">
        <div class="fin-field">
          <label for="vb-account">Rachunek bankowy</label>
          ${selectHtml({ change: 'account:change', options: d.bankAccounts.map((acc) => [acc.id, acc.name]), value: st.accountId }).replace('<select ', '<select id="vb-account" ')}
        </div>
        <div class="fin-field"><span class="label">Wyciąg</span><div class="static">${escapeHtml(st.id)}</div></div>
        <div class="fin-field"><span class="label">Zakres operacji</span><div class="static">${escapeHtml(rangeLabel(st.from, st.to))}</div></div>
      </div>

      <div class="fin-grid-3">
        <div class="fin-kpi"><div class="h"><span>Saldo banku</span>${icon('landmark')}</div><div class="v num">${pln(st.bankBalance)}</div></div>
        <div class="fin-kpi"><div class="h"><span>Saldo księgi</span>${icon('file-text')}</div><div class="v num">${pln(st.ledgerBalance)}</div></div>
        <div class="fin-kpi"><div class="h"><span>${left.length ? 'Nieuzgodnione operacje' : 'Różnica sald'}</span>${icon('clock')}</div><div class="v num">${pln(left.length ? leftSum : difference)}</div></div>
      </div>

      <div class="fin-grid-main-aside">
        <section class="fin-section vb-ops">
          <div class="fin-section-head">
            <h2 class="fin-section-title plain">Operacje na wyciągu</h2>
            ${headPill}
          </div>
          <div class="fin-toolbar">
            <label class="fin-search">${icon('search')}<input class="plain-input" type="search" placeholder="Szukaj opisu lub referencji" aria-label="Szukaj opisu lub referencji" value="${escapeHtml(state.q || '')}" data-change="ops:search" data-live></label>
            ${selectHtml({ change: 'ops:filter', options: OP_FILTERS.map(([id, label]) => [id, `${label} (${counts[id]})`]), value: state.filter }).replace('<select ', '<select aria-label="Filtr statusu" ')}
          </div>
          <table class="fin-table">
            <thead><tr>
              ${sortHeader('Data', 'date', state.sort)}
              ${sortHeader('Operacja', 'title', state.sort)}
              ${sortHeader('Kwota (PLN)', 'amount', state.sort, 'right')}
              ${sortHeader('Status', 'status', state.sort)}
            </tr></thead>
            <tbody data-ops-body>${opsBody(st, state)}</tbody>
          </table>
          <div class="fin-table-foot"><span data-ops-foot>${opsFoot(st, state)}</span></div>
        </section>
        ${panel}
      </div>
    </div>`
  },
  mount(root, ctx) {
    root.querySelectorAll('tr[data-action="op:select"]').forEach((row) => row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); row.click() }
    }))
  },
  actions: {
    sort(ctx, event, element) {
      cycleSort(ctx.state, element.getAttribute('data-key'))
      ctx.refresh()
    },
    'ops:search'(ctx, event, element) {
      const { st, state } = statementState(ctx)
      state.q = element.value
      ctx.root.querySelector('[data-ops-body]').innerHTML = opsBody(st, state)
      ctx.root.querySelector('[data-ops-foot]').textContent = opsFoot(st, state)
    },
    'ops:filter'(ctx, event, element) {
      ctx.state.filter = element.value
      ctx.refresh()
    },
    'op:select'(ctx, event, element) {
      ctx.state.selected = element.getAttribute('data-id')
      ctx.refresh()
    },
    'account:change'(ctx, event, element) {
      const target = store.get().bankStatements.find((st) => st.accountId === element.value)
      if (target) navigate(`/bank/${encodeURIComponent(target.id)}`)
    },
    'fee:change'(ctx) {
      ctx.refresh()
    },
    'statements:open'(ctx) {
      openStatementPicker(ctx, statementState(ctx).st)
    },
    'import:open'(ctx) {
      openImportDialog(ctx, statementState(ctx).st)
    },
    'find:open'(ctx) {
      const { st, op } = statementState(ctx)
      if (op) openFindDialog(ctx, st, op)
    },
    'match:confirm'(ctx) {
      const { d, st, op } = statementState(ctx)
      const doc = resolveDocument(d, op.proposedInvoice)
      if (!doc) return toast('Brak dokumentu do dopasowania.', 'error')
      store.update((dd) => {
        const target = dd.bankStatements.find((item) => item.id === st.id).operations.find((item) => item.id === op.id)
        markMatched(dd, target, doc)
      })
      audit(`Potwierdzono dopasowanie ${doc.label} do operacji ${op.ref}`, 'Wyciąg bankowy', 'Zapisano', { route: `/bank/${encodeURIComponent(st.id)}` })
      toast(`Dopasowano ${doc.label} do przelewu.`, 'success')
      afterMatch(ctx, st.id, op.id)
    },
    'match:undo'(ctx) {
      const { st, op } = statementState(ctx)
      const label = resolveDocument(store.get(), op.matchedEntry)?.label || op.matchedEntry
      store.update((dd) => {
        const target = dd.bankStatements.find((item) => item.id === st.id).operations.find((item) => item.id === op.id)
        const invoice = dd.purchaseInvoices.find((inv) => inv.id === target.matchedEntry)
        if (invoice && invoice.bankOperation === target.id) {
          if (invoice.paidByBankOperation === target.id) {
            if (invoice.status === 'paid') invoice.status = 'approved'
            delete invoice.paidOn
            delete invoice.paidByBankOperation
          }
          delete invoice.bankOperation
        }
        target.status = target.proposedInvoice ? 'proposed' : 'missing'
        target.matchedEntry = null
      })
      audit(`Cofnięto dopasowanie ${label} do operacji ${op.ref}`, 'Wyciąg bankowy', 'Zapisano', { route: `/bank/${encodeURIComponent(st.id)}` })
      toast('Dopasowanie cofnięte.')
      ctx.refresh()
    },
    'fee:post'(ctx) {
      const { d, st, op, state } = statementState(ctx)
      const form = feeForm(d, st, op, state)
      if (!form.account) return toast('Wybierz konto zapisu.', 'error')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return toast('Podaj datę księgowania.', 'error')
      const period = periodOf(form.date)
      if (!d.periods.some((p) => p.id === period)) return toast('Data księgowania jest poza okresami księgowymi.', 'error')
      if (isPeriodClosed(d, period)) return toast(`Okres ${fmt.periodLower(period)} jest zamknięty.`, 'error')
      const counterName = accountName(d, form.account).toLowerCase()
      const bankName = form.bank.name.replace(/ [A-Z]{3}$/, '').toLowerCase()
      const debitName = form.outflow ? counterName : bankName
      const creditName = form.outflow ? bankName : counterName
      openDialog({
        title: form.outflow ? 'Zaksięguj opłatę i uzgodnij' : 'Zaksięguj wpływ i uzgodnij',
        subtitle: `Wyciąg ${st.id}`,
        body: `<div class="v-bank vb-dialog">
          <div class="fin-option"><div><span class="t">Winien: ${escapeHtml(debitName)}</span><small class="num">${pln(form.amount)}</small></div></div>
          <div class="fin-option"><div><span class="t">Ma: ${escapeHtml(creditName)}</span><small class="num">${pln(form.amount)}</small></div></div>
        </div>`,
        footer: dialogFooter({ primary: 'Zaksięguj i uzgodnij', primaryAction: 'fee:confirm' }),
        actions: {
          'fee:confirm'(dialogCtx) {
            let created = null
            store.update((dd) => {
              const statement = dd.bankStatements.find((item) => item.id === st.id)
              const target = statement.operations.find((item) => item.id === op.id)
              const ref = nextEntryRef(dd, period)
              const counterLine = { account: form.account, description: accountName(dd, form.account), center: 'Bez centrum', debit: form.outflow ? form.amount : 0, credit: form.outflow ? 0 : form.amount }
              const bankLine = { account: statement.accountId, description: form.bank.name, center: 'Bez centrum', debit: form.outflow ? 0 : form.amount, credit: form.outflow ? form.amount : 0 }
              created = {
                id: ref.id, number: ref.number, status: 'posted', postedInApp: true, postingRate: 1, type: 'Bankowy', eventDate: target.date, postingDate: form.date, period,
                description: `${target.title}, wyciąg ${statement.id}`, reference: `Ref. ${target.ref}`, currency: 'PLN', attachments: [], origin: 'bank',
                lines: form.outflow ? [counterLine, bankLine] : [bankLine, counterLine],
              }
              dd.journalEntries.push(created)
              applyLinesToAccountBalances(dd, created.lines, 1)
              statement.ledgerBalance += target.amount
              target.status = 'matched'
              target.matchedEntry = created.id
              target.postedEntry = created.id
            })
            audit(`Zaksięgowano ${created.number}`, 'Zapis księgowy', 'Zapisano', { route: `/ksiega/zapis/${created.id}` })
            toast(`Zapis ${created.number} zaksięgowany, operacja uzgodniona.`, 'success')
            dialogCtx.close()
            afterMatch(ctx, st.id, op.id)
          },
        },
      })
    },
    'statement:finish'(ctx) {
      const { st } = statementState(ctx)
      if (unmatchedOps(st).length) return toast('Najpierw uzgodnij wszystkie operacje.', 'error')
      if (!same(st.ledgerBalance, st.bankBalance)) return toast(`Salda różnią się o ${absPln(st.ledgerBalance - st.bankBalance)}.`, 'error')
      store.update((dd) => {
        const target = dd.bankStatements.find((item) => item.id === st.id)
        target.status = 'reconciled'
        target.reconciledBy = dd.user.name
        target.reconciledOn = dd.today
        const period = dd.periods.find((p) => p.id === periodOf(target.to))
        if (period?.closing) period.closing.checks.bank = dd.bankStatements.filter((item) => periodOf(item.to) === period.id).every((item) => item.status === 'reconciled')
      })
      audit(`Uzgodniono wyciąg ${st.id}`, 'Wyciąg bankowy', 'Zapisano', { route: `/bank/${encodeURIComponent(st.id)}` })
      toast(`Wyciąg ${st.id} uzgodniony.`, 'success')
      ctx.refresh()
    },
  },
})

/* ── Period close (s05, s21) ── */
function defaultPeriod(d) {
  return d.periods.find((p) => p.status === 'open') || d.periods[d.periods.length - 1]
}
function findPeriod(d, id) {
  return d.periods.find((p) => p.id === id) || defaultPeriod(d)
}
function unbalancedEntries(d, periodId) {
  return d.journalEntries
    .filter((entry) => entry.status === 'posted' && entry.period === periodId)
    .map((entry) => ({ entry, gap: entryDebit(entry) - entryCredit(entry) }))
    .filter((item) => !same(item.gap, 0))
}
function balanceDifference(d, period) {
  const stored = Math.abs(period.closing?.difference || 0)
  return stored + unbalancedEntries(d, period.id).reduce((sum, item) => sum + Math.abs(item.gap), 0)
}
function periodResult(d, periodId) {
  const index = Number(periodId.split('-')[1]) - 1
  const revenue = (d.revenueCost.revenue[index] || 0) * 1000
  const extraCost = d.journalEntries
    .filter((entry) => entry.origin === 'bank' && entry.period === periodId && entry.status === 'posted')
    .reduce((sum, entry) => sum + entry.lines.reduce((acc, line) => acc + (d.accounts.find((a) => a.number === line.account)?.type === 'Koszty' ? Number(line.debit) || 0 : 0), 0), 0)
  const cost = (d.revenueCost.cost[index] || 0) * 1000 + extraCost
  return { revenue, cost, result: revenue - cost }
}

/* The five controls of a period. Four are derived from data, the fifth is the controller's decision. */
function periodChecks(d, period) {
  const closed = period.status === 'closed'
  const closing = period.closing || { checks: {}, submitted: true, approved: true }
  const statements = d.bankStatements.filter((st) => periodOf(st.to) === period.id)
  const openStatements = statements.filter((st) => st.status === 'open')
  const undecreed = d.purchaseInvoices.filter((inv) => periodOf(inv.issueDate) === period.id && inv.lines.some((line) => !line.account))
  const difference = closed ? 0 : balanceDifference(d, period)
  const recurringDone = closed || Boolean(closing.checks.recurring)
  const templates = d.recurringTemplates || []

  let bank
  if (closed || (statements.length && !openStatements.length)) {
    bank = { done: true, sub: statements.length ? `${statements.length} ${plural(statements.length, 'wyciąg uzgodniony', 'wyciągi uzgodnione', 'wyciągów uzgodnionych')}` : 'Rachunki uzgodnione', label: 'Zobacz', href: statements.length ? statementHref(statements[0].id) : '#/bank' }
  } else if (openStatements.length) {
    const left = openStatements.reduce((sum, st) => sum + unmatchedOps(st).length, 0)
    bank = { done: false, sub: left ? `${openStatements[0].id}: ${left} ${opsWord(left)} do uzgodnienia` : `${openStatements[0].id}: do zakończenia`, label: 'Uzgodnij', href: statementHref(openStatements[0].id) }
  } else {
    bank = { done: Boolean(closing.checks.bank), sub: closing.checks.bank ? 'Rachunki uzgodnione' : 'Brak wyciągów w okresie', label: 'Zobacz', href: '#/bank' }
  }

  const invoices = undecreed.length && !closed
    ? { done: false, sub: `${undecreed.length} ${plural(undecreed.length, 'dokument', 'dokumenty', 'dokumentów')} bez dekretacji`, label: 'Zobacz', href: `#/zobowiazania/${undecreed[0].id}` }
    : { done: true, sub: 'Brak dokumentów bez dekretacji', label: 'Zobacz', href: '#/zobowiazania' }

  const recurringCount = closing.recurringCount ?? templates.length
  const recurring = recurringDone
    ? { done: true, sub: `${recurringCount} ${plural(recurringCount, 'zapis zaksięgowany', 'zapisy zaksięgowane', 'zapisów zaksięgowanych')}`, label: 'Zobacz', href: '#/ksiega' }
    : { done: false, sub: `${templates.length} ${plural(templates.length, 'zapis', 'zapisy', 'zapisów')} do zaksięgowania`, label: 'Zaksięguj zapisy', action: 'recurring:open' }

  const balances = difference
    ? { done: false, blocked: true, sub: 'Winien ≠ Ma', accent: true, label: 'Sprawdź różnicę', action: 'difference:open' }
    : { done: true, sub: 'Winien = Ma', label: 'Zobacz', href: '#/ksiega/plan-kont' }

  const autoDone = bank.done && invoices.done && recurring.done && balances.done
  const approvalSub = closed || closing.approved ? 'Zatwierdzono'
    : closing.submitted ? `Czeka na decyzję: ${closing.approver || 'Kontroler finansowy'}`
      : difference ? 'Dostępna po usunięciu różnicy'
        : autoDone ? 'Gotowe do przekazania' : 'Dostępna po zakończeniu kontroli'
  const approval = { done: closed || Boolean(closing.approved), sub: approvalSub, label: 'Otwórz obieg', href: '#/akceptacje' }

  const list = [
    { key: 'bank', icon: 'landmark', title: 'Rachunki bankowe', ...bank },
    { key: 'invoices', icon: 'file-text', title: 'Faktury i rozrachunki', ...invoices },
    { key: 'recurring', icon: 'arrow-left-right', title: 'Zapisy cykliczne', ...recurring },
    { key: 'balances', icon: 'chart-no-axes-combined', title: 'Obroty i salda', ...balances },
    { key: 'approval', icon: 'history', title: 'Akceptacja kontrolera', ...approval },
  ]
  const status = closed ? 'closed' : difference ? 'blocked' : closing.submitted ? 'submitted' : 'open'
  return { list, difference, autoDone, status, closing, doneCount: list.filter((item) => item.done).length }
}

function closeState(ctx) {
  ensureSeed()
  const d = store.get()
  const period = findPeriod(d, ctx.params.id)
  if (ctx.state.periodId === period.id) ctx.keepScroll = true
  ctx.state.periodId = period.id
  return { d, period, checks: periodChecks(d, period) }
}

function syncChecks(period, checks) {
  checks.list.forEach((item) => { period.closing.checks[item.key] = item.done })
}

function openDifferenceDialog(ctx) {
  const { d, period, checks } = closeState(ctx)
  const items = unbalancedEntries(d, period.id)
  const first = items[0]
  const side = first && first.gap > 0 ? 'Ma' : 'Winien'
  const blank = first ? first.entry.lines.find((line) => !Number(line.debit) && !Number(line.credit)) : null
  const settlement = d.accounts.filter((acc) => ['201-01', '201-02', '202-01', '202-04'].includes(acc.number))
  openDialog({
    title: 'Różnica obrotów i sald',
    subtitle: `${fmt.period(period.id)} / ${pln(checks.difference)}`,
    body: `<div class="v-bank vb-dialog">
      ${first ? `<div class="fin-option"><div><span class="t">Zapis ${escapeHtml(first.entry.number)}</span><small>Brak <span class="num">${absPln(first.gap)}</span> po stronie ${side}</small></div></div>
      <div class="fin-field"><label for="vb-diff-account">Konto rozrachunkowe</label><select id="vb-diff-account" class="fin-select native" data-model="account">${settlement.map((acc) => `<option value="${escapeHtml(acc.number)}"${acc.number === (blank?.account || '201-01') ? ' selected' : ''}>${escapeHtml(acc.number)} ${escapeHtml(acc.name)}</option>`).join('')}</select></div>`
        : `<div class="fin-option"><div><span class="t">Różnica z kontroli okresu</span><small class="num">${pln(checks.difference)}</small></div></div>`}
    </div>`,
    footer: first
      ? `<button class="btn btn-outline" type="button" data-action="dialog:close">Anuluj</button><a class="btn btn-outline" href="#/ksiega/zapis/${escapeHtml(first.entry.id)}">Otwórz zapis</a><button class="btn btn-primary" type="button" data-primary data-action="difference:fix">Uzupełnij dekret</button>`
      : `<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button>`,
    actions: {
      'difference:fix'(dialogCtx) {
        const account = dialogCtx.dialogState.form.account
        store.update((dd) => {
          const entry = dd.journalEntries.find((item) => item.id === first.entry.id)
          const gap = entryDebit(entry) - entryCredit(entry)
          const empty = entry.lines.find((line) => !Number(line.debit) && !Number(line.credit))
          const line = empty || { description: accountName(dd, account), center: 'Bez centrum', debit: 0, credit: 0 }
          line.account = account
          if (gap > 0) line.credit = gap
          else line.debit = -gap
          if (!empty) entry.lines.push(line)
          const target = dd.periods.find((p) => p.id === period.id)
          if (target.closing) target.closing.checks.balances = !balanceDifference(dd, target)
        })
        audit(`Uzupełniono dekret ${first.entry.number}`, 'Zapis księgowy', 'Zapisano', { route: `/ksiega/zapis/${first.entry.id}` })
        toast(`Zapis ${first.entry.number} bilansuje się.`, 'success')
        dialogCtx.close()
        ctx.refresh()
      },
    },
  })
}

function openRecurringDialog(ctx) {
  const { d, period } = closeState(ctx)
  const templates = d.recurringTemplates || []
  const periodEnd = `${period.id}-${String(new Date(Number(period.id.slice(0, 4)), Number(period.id.slice(5)), 0).getDate()).padStart(2, '0')}`
  const postingDate = d.today < `${period.id}-01` ? `${period.id}-01` : d.today > periodEnd ? periodEnd : d.today
  const total = templates.reduce((sum, tpl) => sum + tpl.amount, 0)
  openDialog({
    title: 'Zaksięguj zapisy cykliczne',
    subtitle: `${fmt.period(period.id)} / ${pln(total)}`,
    body: `<div class="v-bank vb-dialog">${templates.map((tpl) => `<div class="fin-option"><div class="grow"><span class="t">${escapeHtml(tpl.name)}</span><small>${escapeHtml(tpl.account)} ${escapeHtml(accountName(d, tpl.account))}, ${escapeHtml(tpl.center)}</small></div><span class="num">${pln(tpl.amount)}</span></div>`).join('')}</div>`,
    footer: dialogFooter({ primary: 'Zaksięguj', primaryAction: 'recurring:post' }),
    actions: {
      'recurring:post'(dialogCtx) {
        const numbers = []
        store.update((dd) => {
          dd.recurringTemplates.forEach((tpl) => {
            const ref = nextEntryRef(dd, period.id)
            numbers.push(ref.number)
            const recurringEntry = {
              id: ref.id, number: ref.number, status: 'posted', postedInApp: true, postingRate: 1, type: 'Cykliczny', eventDate: postingDate, postingDate, period: period.id,
              description: `${tpl.name}, ${fmt.periodLower(period.id)}`, reference: tpl.id, currency: 'PLN', attachments: [], origin: 'recurring',
              lines: [
                { account: tpl.account, description: tpl.name, center: tpl.center, debit: tpl.amount, credit: 0 },
                { account: '202-01', description: 'Dostawcy', center: 'Bez centrum', debit: 0, credit: tpl.amount },
              ],
            }
            dd.journalEntries.push(recurringEntry)
            applyLinesToAccountBalances(dd, recurringEntry.lines, 1)
          })
          const target = dd.periods.find((p) => p.id === period.id)
          target.closing.checks.recurring = true
          target.closing.recurringCount = dd.recurringTemplates.length
        })
        audit(`Zaksięgowano zapisy cykliczne ${numbers[0]} do ${numbers[numbers.length - 1]}`, 'Zapis księgowy', 'Zapisano', { route: `/zamkniecie/${period.id}` })
        toast(`Zaksięgowano ${numbers.length} ${plural(numbers.length, 'zapis cykliczny', 'zapisy cykliczne', 'zapisów cyklicznych')}.`, 'success')
        dialogCtx.close()
        ctx.refresh()
      },
    },
  })
}

function openSubmitDialog(ctx) {
  const { d, period, checks } = closeState(ctx)
  const approvers = [...new Set(['Kontroler finansowy', ...d.approvalRules.rules.map((rule) => rule.approver)])]
  openDialog({
    title: 'Przekaż okres do akceptacji',
    subtitle: `${fmt.period(period.id)} / ${checks.doneCount} z ${checks.list.length} kontroli`,
    body: `<div class="v-bank vb-dialog vb-strong">
      <div class="fin-field"><label for="vb-submit-approver">Akceptujący *</label><select id="vb-submit-approver" class="fin-select native" data-model="approver">${approvers.map((name) => `<option>${escapeHtml(name)}</option>`).join('')}</select></div>
      <div class="fin-field"><label for="vb-submit-note">Uwaga</label><input id="vb-submit-note" class="fin-input native" data-model="note" value="Kontrole zakończone, proszę o zatwierdzenie"></div>
    </div>`,
    footer: dialogFooter({ primary: 'Przekaż', primaryAction: 'submit:confirm' }),
    actions: {
      'submit:confirm'(dialogCtx) {
        const form = dialogCtx.dialogState.form
        store.update((dd) => {
          const target = dd.periods.find((p) => p.id === period.id)
          syncChecks(target, periodChecks(dd, target))
          Object.assign(target.closing, { submitted: true, approver: form.approver, note: String(form.note || '').trim(), submittedBy: dd.user.name, submittedOn: dd.today })
        })
        audit(`Przekazano okres ${fmt.periodLower(period.id)} do akceptacji`, 'Okres księgowy', 'Przekazano', { route: `/zamkniecie/${period.id}` })
        toast('Okres przekazany do akceptacji.', 'success')
        dialogCtx.close()
        ctx.refresh()
        openDialog({
          title: 'Okres czeka na akceptację',
          subtitle: fmt.period(period.id),
          body: `<div class="v-bank vb-dialog">
            <div class="fin-option"><div><span class="t">${escapeHtml(form.approver)}</span><small>Wymagana decyzja przed zamknięciem</small></div></div>
            <div class="fin-option"><div><span class="t">Wynik okresu</span><small class="num">${pln(periodResult(store.get(), period.id).result)}</small></div></div>
          </div>`,
          footer: `<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button><a class="btn btn-primary" data-primary href="#/akceptacje">Otwórz obieg</a>`,
        })
      },
    },
  })
}

function openApproveDialog(ctx) {
  const { d, period, checks } = closeState(ctx)
  openDialog({
    title: 'Zatwierdź zamknięcie okresu',
    subtitle: fmt.period(period.id),
    width: 440,
    body: `<div class="v-bank vb-dialog">
      <div class="fin-option"><div><span class="t">${escapeHtml(checks.closing.approver || 'Kontroler finansowy')}</span><small>${escapeHtml(checks.closing.note || 'Bez uwag')}</small></div></div>
      <div class="fin-option"><div><span class="t">Wynik okresu</span><small class="num">${pln(periodResult(d, period.id).result)}</small></div></div>
    </div>`,
    footer: dialogFooter({ primary: 'Zamknij okres', primaryAction: 'approve:confirm' }),
    actions: {
      'approve:confirm'(dialogCtx) {
        let closedOk = false
        store.update((dd) => {
          const target = dd.periods.find((p) => p.id === period.id)
          const liveChecks = periodChecks(dd, target)
          syncChecks(target, liveChecks)
          if (!liveChecks.autoDone) {
            target.closing.submitted = false
            return
          }
          target.closing.approved = true
          target.closing.checks.approval = true
          target.status = 'closed'
          target.closedBy = dd.user.name
          target.closedOn = dd.today
          closedOk = true
        })
        if (!closedOk) {
          toast('Zamknięcie zablokowane — jedna z kontroli nie jest już zakończona. Przekazanie cofnięto.', 'error')
          dialogCtx.close()
          ctx.refresh()
          return
        }
        audit(`Zamknięto okres ${fmt.periodLower(period.id)}`, 'Okres księgowy', 'Zatwierdzono', { route: `/zamkniecie/${period.id}` })
        toast(`Okres ${fmt.periodLower(period.id)} zamknięty.`, 'success')
        dialogCtx.close()
        ctx.refresh()
      },
    },
  })
}

function progressNote(period, checks) {
  if (checks.status === 'closed') return `<p class="muted">${period.closedBy ? `Zamknięcie: ${escapeHtml(period.closedBy)}, ${fmt.date(period.closedOn)}` : 'Okres zamknięty'}</p>`
  const missing = checks.list.filter((item) => !item.done)
  if (checks.status === 'blocked') return `<p class="accent">Do rozwiązania: ${missing.filter((item) => item.blocked).map((item) => item.title.toLowerCase()).join(', ')}</p>`
  if (missing.length === 1 && missing[0].key === 'approval') return `<p class="muted">Pozostała akceptacja kontrolera</p>`
  return `<p class="muted">Pozostało: ${missing.map((item) => item.title.toLowerCase()).join(', ')}</p>`
}

defineView({
  route: '/zamkniecie/:id?',
  nav: 'close',
  title: 'Zamknięcie okresu',
  crumb: (ctx) => {
    if (!ctx || !ctx.params) return 'Zamknięcie okresu'
    const d = store.get()
    const period = findPeriod(d, ctx.params.id)
    return period.status !== 'closed' && balanceDifference(d, period) ? 'Blokada zamknięcia' : 'Zamknięcie okresu'
  },
  render(ctx) {
    const { d, period, checks } = closeState(ctx)
    const result = periodResult(d, period.id)
    const blocked = checks.status === 'blocked'
    const statusPill = { closed: pill('Zamknięty', 'ok'), blocked: pill('Zablokowane', 'err'), submitted: pill('Czeka na akceptację', 'info'), open: pill('W toku', 'warn') }[checks.status]
    const actions = {
      closed: '',
      blocked: `<button class="btn btn-outline" type="button" data-action="difference:export">Eksportuj raport</button><button class="btn btn-primary" type="button" data-action="difference:open">Otwórz raport różnic</button>`,
      submitted: `<button class="btn btn-outline" type="button" data-action="submit:withdraw">Cofnij przekazanie</button><button class="btn btn-primary" type="button" data-action="approve:open">Zatwierdź zamknięcie</button>`,
      open: `<a class="btn btn-outline" href="#/raporty">Raport próbny</a><button class="btn btn-primary" type="button" data-action="submit:open"${checks.autoDone ? '' : ' disabled'}>Przekaż do akceptacji</button>`,
    }[checks.status]
    const rowState = (item) => (item.done ? pill('Gotowe', 'ok', 'circle-check') : item.blocked ? pill('Różnica', 'err', 'circle-alert') : item.key === 'approval' && checks.status === 'submitted' ? pill('Czeka', 'info', 'clock') : pill('Do zrobienia', 'warn', 'triangle-alert'))
    const rowControl = (item) => (item.action
      ? `<button class="btn btn-outline btn-wide" type="button" data-action="${item.action}">${item.label}</button>`
      : `<a class="btn btn-outline btn-wide" href="${item.href}">${item.label}</a>`)
    return `<div class="v-bank vb-close fin-stack">
      <div class="fin-head">
        <div class="fin-head-text"><div><h1>${blocked ? 'Blokada zamknięcia' : 'Zamknięcie okresu'}</h1></div></div>
        <div class="fin-head-actions">${statusPill}${actions}</div>
      </div>

      <section class="fin-card vb-progress">
        <div class="fin-between">
          <h2>${checks.doneCount} z ${checks.list.length} kontroli zakończonych</h2>
          <div class="fin-section-actions">
            <button class="btn btn-outline btn-wide" type="button" data-action="period:open"><span>${fmt.period(period.id)}</span>${icon('chevron-down')}</button>
            ${checks.status === 'open' ? '' : `<a class="btn btn-outline btn-wide" href="#/raporty">Raport okresu</a>`}
          </div>
        </div>
        <div class="fin-steps">${checks.list.map((item) => `<i${item.done ? ' class="done"' : ''}></i>`).join('')}</div>
        ${progressNote(period, checks)}
      </section>

      <div class="fin-grid-main-aside">
        <section class="fin-section">
          <h2 class="fin-section-title">${icon('chart-no-axes-combined')}Kontrole okresu</h2>
          <div class="fin-checklist">
            ${checks.list.map((item) => `<div><span class="ico">${icon(item.icon)}</span><div class="tx"><span class="t">${item.title}</span><small${item.accent ? ' class="accent"' : ''}>${escapeHtml(item.sub)}</small></div>${rowState(item)}${rowControl(item)}</div>`).join('')}
          </div>
        </section>

        <aside class="fin-section vb-result">
          <h2 class="fin-section-title">${icon('chart-no-axes-combined')}${blocked ? 'Różnica do wyjaśnienia' : 'Wynik okresu'}</h2>
          <div class="big num">${pln(blocked ? checks.difference : result.result)}</div>
          <div class="vb-bars">
            <div class="vb-row"><div class="fin-between"><small>Przychody</small><span class="num">${pln(result.revenue)}</span></div><div class="fin-bar"><i style="width:100%"></i></div></div>
            <div class="vb-row"><div class="fin-between"><small>Koszty</small><span class="num">${pln(result.cost)}</span></div><div class="fin-bar"><i class="soft" style="width:${result.revenue ? Math.min(100, Math.round((result.cost / result.revenue) * 100)) : 0}%"></i></div></div>
          </div>
          <a class="btn btn-outline vb-cta" href="#/ksiega/dziennik">Dziennik audytu</a>
        </aside>
      </div>
    </div>`
  },
  actions: {
    'period:open'(ctx, event, element) {
      const { d, period } = closeState(ctx)
      openPeriodPicker(element, period.id, (id) => navigate(`/zamkniecie/${id}`), { allowed: d.periods.map((p) => p.id) })
    },
    'difference:open'(ctx) {
      openDifferenceDialog(ctx)
    },
    'difference:export'(ctx) {
      const { d, period, checks } = closeState(ctx)
      const rows = [['Okres', 'Zapis', 'Opis', 'Winien', 'Ma', 'Różnica']]
      unbalancedEntries(d, period.id).forEach(({ entry, gap }) => rows.push([fmt.period(period.id), entry.number, entry.description, fmt.number(entryDebit(entry)), fmt.number(entryCredit(entry)), fmt.number(gap)]))
      if (rows.length === 1) rows.push([fmt.period(period.id), '', 'Różnica z kontroli okresu', '', '', fmt.number(checks.difference)])
      downloadCsv(`raport-roznic-${period.id}.csv`, rows)
      audit(`Wyeksportowano raport różnic, ${fmt.periodLower(period.id)}`, 'Okres księgowy', 'Pobrano', { route: `/zamkniecie/${period.id}` })
      toast('Raport różnic pobrany jako CSV.', 'success')
    },
    'recurring:open'(ctx) {
      openRecurringDialog(ctx)
    },
    'submit:open'(ctx) {
      const { checks } = closeState(ctx)
      if (!checks.autoDone) return toast('Najpierw zakończ kontrole okresu.', 'error')
      openSubmitDialog(ctx)
    },
    'submit:withdraw'(ctx) {
      const { period } = closeState(ctx)
      store.update((dd) => {
        const target = dd.periods.find((p) => p.id === period.id)
        target.closing.submitted = false
      })
      audit(`Cofnięto przekazanie okresu ${fmt.periodLower(period.id)}`, 'Okres księgowy', 'Zapisano', { route: `/zamkniecie/${period.id}` })
      toast('Przekazanie cofnięte, okres wrócił do kontroli.')
      ctx.refresh()
    },
    'approve:open'(ctx) {
      openApproveDialog(ctx)
    },
  },
})
