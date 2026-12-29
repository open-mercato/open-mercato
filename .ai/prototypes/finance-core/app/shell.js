/* Application shell: sidebar, topbar, command palette, view root. */
import { allViews, escapeHtml, getCurrent, icon, navigate, openDialog, renderCurrent, resolveTitle, store, toast } from './core.js'

export const NAV = [
  { id: 'dashboard', label: 'Pulpit', icon: 'layout-grid', route: '/' },
  { id: 'ledger', label: 'Księga główna', icon: 'table', route: '/ksiega' },
  { id: 'payables', label: 'Zobowiązania', icon: 'arrow-left-right', route: '/zobowiazania' },
  { id: 'receivables', label: 'Należności', icon: 'history', route: '/naleznosci' },
  { id: 'payments', label: 'Płatności', icon: 'credit-card', route: '/platnosci' },
  { id: 'bank', label: 'Uzgodnienie banku', icon: 'landmark', route: '/bank' },
  { id: 'close', label: 'Zamknięcie okresu', icon: 'file-text', route: '/zamkniecie' },
  { id: 'reports', label: 'Raporty', icon: 'circle-dollar-sign', route: '/raporty' },
  { id: 'budgets', label: 'Budżety', icon: 'wallet-cards', route: '/budzety' },
  { id: 'approvals', label: 'Akceptacje', icon: 'clipboard-list', route: '/akceptacje' },
  { id: 'taxes', label: 'Podatki', icon: 'sticky-note', route: '/podatki' },
  { id: 'currencies', label: 'Waluty', icon: 'refresh-cw', route: '/waluty' },
]

export function renderShell() {
  const app = document.getElementById('app')
  app.innerHTML = `
    <aside class="fin-sidebar">
      <div class="fin-brand">
        <span class="fin-logo" aria-hidden="true">OM</span>
        <span class="fin-brand-text"><b>Open Mercato</b><small>Finanse</small></span>
        <button class="fin-brand-toggle" type="button" aria-label="Zmień moduł" data-action="shell:module">${icon('chevrons-up-down')}</button>
      </div>
      <div class="fin-nav-group">Główne</div>
      <nav class="fin-nav" id="main-nav" aria-label="Finanse">
        ${NAV.map((item) => `<a class="fin-nav-item" href="#${item.route}" data-nav="${item.id}">${icon(item.icon)}<span>${escapeHtml(item.label)}</span></a>`).join('')}
      </nav>
      <div class="fin-nav-group">Pozostałe</div>
      <nav class="fin-nav" aria-label="Pozostałe">
        <button class="fin-nav-item" type="button" data-action="shell:settings">${icon('settings')}<span>Ustawienia</span></button>
        <button class="fin-nav-item" type="button" data-action="shell:help">${icon('headphones')}<span>Pomoc</span></button>
      </nav>
    </aside>
    <div class="fin-main" id="app-main">
      <header class="fin-topbar">
        <div class="fin-topbar-left">
          <button class="fin-icon-btn" type="button" aria-label="Zwiń nawigację" data-action="shell:toggle-nav">${icon('panel-left')}</button>
          <nav class="fin-crumbs" id="crumbs" aria-label="Breadcrumb"></nav>
        </div>
        <div class="fin-topbar-right">
          <button class="fin-topbar-cmd" type="button" data-action="shell:ai">${icon('sparkles')}<span>AI</span><kbd>⌘L</kbd></button>
          <button class="fin-topbar-cmd" type="button" data-action="shell:search">${icon('search')}<span>Search</span><kbd>⌘K</kbd></button>
          <button class="fin-topbar-select" type="button" data-action="shell:tenant"><span>${escapeHtml(store.get().tenant)}</span>${icon('chevron-down')}</button>
          <button class="fin-topbar-select" type="button" data-action="shell:org"><span>All organizations</span>${icon('chevron-down')}</button>
          <button class="fin-icon-btn" type="button" aria-label="Integracje" data-action="shell:na">${icon('zap')}</button>
          <button class="fin-icon-btn" type="button" aria-label="Ustawienia" data-action="shell:settings">${icon('settings')}</button>
          <button class="fin-icon-btn" type="button" aria-label="Profil" data-action="shell:profile">${icon('user')}</button>
          <button class="fin-icon-btn" type="button" aria-label="Powiadomienia" data-action="shell:notifications">${icon('bell')}</button>
          <button class="fin-icon-btn" type="button" aria-label="Wiadomości" data-action="shell:na">${icon('mail')}</button>
        </div>
      </header>
      <main class="fin-page" id="view-root"></main>
    </div>
    <div id="popover-root" hidden></div>
    <div id="dialog-root" hidden></div>
    <div id="toast-root" hidden></div>`
}

export function syncShell() {
  const { match, ctx } = getCurrent()
  if (!match) return
  const navId = typeof match.view.nav === 'function' ? match.view.nav(ctx) : match.view.nav
  document.querySelectorAll('#main-nav .fin-nav-item').forEach((item) => {
    const active = item.getAttribute('data-nav') === navId
    item.classList.toggle('active', active)
    if (active) item.setAttribute('aria-current', 'page')
    else item.removeAttribute('aria-current')
  })
  const crumbs = document.getElementById('crumbs')
  const crumb = typeof match.view.crumb === 'function' ? match.view.crumb(ctx) : match.view.crumb || resolveTitle(match.view, ctx)
  const parent = NAV.find((item) => item.id === navId)
  const nested = parent && parent.id !== 'dashboard' && parent.label !== crumb
  const trail = [`<a href="#/">Pulpit</a>`, nested ? `<a href="#${parent.route}">${escapeHtml(parent.label)}</a>` : `<span>Finanse</span>`]
  trail.push(`<b>${escapeHtml(crumb)}</b>`)
  crumbs.innerHTML = trail.join('<i>/</i>')
}

export const shellActions = {
  'shell:search': () => openCommandPalette(),
  'shell:ai': () => toast('Asystent AI nie jest częścią tego prototypu.'),
  'shell:tenant': () => toast('Zmiana tenanta nie jest częścią tego prototypu.'),
  'shell:org': () => toast('Zmiana organizacji nie jest częścią tego prototypu.'),
  'shell:module': () => toast('Przełączanie modułów nie jest częścią tego prototypu.'),
  'shell:na': () => toast('Ta funkcja nie jest częścią tego prototypu.'),
  'shell:settings': () => navigate('/ustawienia'),
  'shell:help': () => toast('Pomoc: użyj ⌘K, aby przejść do dowolnego ekranu.'),
  'shell:profile': () => toast(`Zalogowano jako ${store.get().user.name} (${store.get().user.role}).`),
  'shell:notifications': () => openNotifications(),
  'shell:toggle-nav': () => document.getElementById('app').classList.toggle('nav-collapsed'),
}

function openCommandPalette() {
  const items = allViews().filter((view) => !view.hidden && !view.keys.length)
  openDialog({
    title: 'Przejdź do',
    subtitle: 'Wpisz nazwę ekranu i naciśnij Enter',
    width: 600,
    body: `
      <div class="fin-search"><span>${icon('search')}</span><input class="plain-input" id="palette-input" placeholder="Szukaj ekranu" autofocus></div>
      <div class="palette-list" id="palette-list">${items.map((view) => `<button type="button" class="palette-item" data-route="${escapeHtml(view.route)}">${escapeHtml(resolveTitle(view, {}))}<small>${escapeHtml(view.route)}</small></button>`).join('')}</div>`,
    mount(root, ctx) {
      const input = root.querySelector('#palette-input')
      const list = root.querySelector('#palette-list')
      const filter = () => {
        const q = input.value.trim().toLowerCase()
        list.querySelectorAll('.palette-item').forEach((item) => { item.hidden = q && !item.textContent.toLowerCase().includes(q) })
      }
      input.addEventListener('input', filter)
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          const first = [...list.querySelectorAll('.palette-item')].find((item) => !item.hidden)
          if (first) { ctx.close(); navigate(first.getAttribute('data-route')) }
        }
      })
      list.addEventListener('click', (event) => {
        const item = event.target.closest('.palette-item')
        if (item) { ctx.close(); navigate(item.getAttribute('data-route')) }
      })
    },
  })
}

function openNotifications() {
  const d = store.get()
  const items = d.auditLog.slice(0, 5)
  openDialog({
    title: 'Powiadomienia',
    subtitle: `${items.length} ostatnich zdarzeń`,
    body: `<div class="fin-list">${items.map((item) => `<div><div><div class="t">${escapeHtml(item.event)}</div><div class="s">${escapeHtml(item.user)}, ${escapeHtml(item.object)}</div></div><div class="r"><small>${escapeHtml(item.time)}</small></div></div>`).join('')}</div>`,
    footer: `<button class="btn btn-outline" type="button" data-action="dialog:close">Zamknij</button><a class="btn btn-primary" href="#/ksiega/dziennik" data-action="dialog:goto-audit">Dziennik audytu</a>`,
    actions: { 'dialog:goto-audit': (ctx) => { ctx.close(); navigate('/ksiega/dziennik') } },
  })
}

document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    openCommandPalette()
  }
})

document.addEventListener('view:rendered', syncShell)
window.addEventListener('hashchange', renderCurrent)
