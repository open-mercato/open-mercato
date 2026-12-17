/* Core of the working Finance prototype: store, router, views, dialogs, popovers, toasts, formatting.
   Views register with defineView(); the shell (shell.js) renders sidebar/topbar and the current view. */

import { createInitialData } from './data.js'

const STORAGE_KEY = 'om-finance-proto:v1'

/* ── Store ──────────────────────────────────────────────────────── */
const listeners = new Set()
let data = load()

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && parsed.version === 1) return parsed.data
    }
  } catch (error) {
    /* ignore and start fresh */
  }
  return createInitialData()
}

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, data }))
  } catch (error) {
    /* storage may be unavailable; the session still works in memory */
  }
}

export const store = {
  get() {
    return data
  },
  update(mutator) {
    mutator(data)
    persist()
    listeners.forEach((listener) => listener(data))
  },
  reset() {
    data = createInitialData()
    persist()
    listeners.forEach((listener) => listener(data))
  },
  subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
}

/* ── Formatting ─────────────────────────────────────────────────── */
const MONTHS = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia']
const MONTHS_NOM = ['Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec', 'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień']
const MONTHS_SHORT = ['sty', 'lut', 'mar', 'kwi', 'maj', 'cze', 'lip', 'sie', 'wrz', 'paź', 'lis', 'gru']

export const fmt = {
  number(value, decimals = 2) {
    const fixed = Math.abs(Number(value) || 0).toFixed(decimals)
    const [int, frac] = fixed.split('.')
    const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
    const sign = Number(value) < 0 ? '−' : ''
    return sign + (decimals > 0 ? `${grouped},${frac}` : grouped)
  },
  money(value, currency = 'PLN', options = {}) {
    const decimals = options.decimals ?? 2
    const unit = options.unit ?? (currency === 'PLN' && options.zl ? 'zł' : currency)
    const body = fmt.number(value, decimals)
    const sign = options.sign && Number(value) > 0 ? '+' : ''
    return `${sign}${body} ${unit}`
  },
  zl(value, options = {}) {
    return fmt.money(value, 'PLN', { ...options, zl: true, decimals: options.decimals ?? 0 })
  },
  rate(value) {
    return Number(value).toFixed(6).replace('.', ',')
  },
  date(iso) {
    const [y, m, d] = iso.split('-').map(Number)
    return `${d} ${MONTHS[m - 1]} ${y}`
  },
  dateShort(iso) {
    const [, m, d] = iso.split('-').map(Number)
    return `${d} ${MONTHS_SHORT[m - 1]}`
  },
  dateShortYear(iso) {
    const [y, m, d] = iso.split('-').map(Number)
    return `${d} ${MONTHS_SHORT[m - 1]} ${y}`
  },
  period(id) {
    const [y, m] = id.split('-').map(Number)
    return `${MONTHS_NOM[m - 1]} ${y}`
  },
  periodLower(id) {
    return fmt.period(id).toLowerCase()
  },
  monthShort(index) {
    return MONTHS_SHORT[index]
  },
  monthNames: MONTHS_NOM,
  parseNumber(text) {
    const cleaned = String(text ?? '').replace(/\s/g, '').replace(/ /g, '').replace(',', '.').replace('−', '-')
    const value = Number(cleaned)
    return Number.isFinite(value) ? value : 0
  },
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

export function icon(name, cls = '') {
  return `<svg class="${cls}" aria-hidden="true"><use href="#ic-${name}"/></svg>`
}

export function todayIso() {
  return store.get().today
}

export function nextId(prefix) {
  const counters = store.get().counters
  counters[prefix] = (counters[prefix] || 0) + 1
  return `${prefix}-${counters[prefix]}`
}

/* ── Views and routing ──────────────────────────────────────────── */
const views = []
let current = null
let currentCtx = null
let routeTick = 0

export function defineView(definition) {
  const pattern = definition.route.replace(/\/$/, '') || '/'
  const keys = []
  const regex = new RegExp(
    '^' +
      pattern.replace(/:([a-zA-Z]+)\??/g, (match, key) => {
        keys.push(key)
        return match.endsWith('?') ? '(?:/?([^/]+))?' : '([^/]+)'
      }).replace(/\/\(\?:\/\?/g, '(?:/') +
      '/?$',
  )
  views.push({ ...definition, pattern, regex, keys })
  return definition
}

export function matchRoute(path) {
  for (const view of views) {
    const match = path.match(view.regex)
    if (match) {
      const params = {}
      view.keys.forEach((key, index) => { params[key] = match[index + 1] ? decodeURIComponent(match[index + 1]) : undefined })
      return { view, params }
    }
  }
  return null
}

export function allViews() {
  return views.filter((view) => view.title)
}

export function currentPath() {
  const hash = location.hash.replace(/^#/, '')
  return hash.startsWith('/') ? hash : '/'
}

export function navigate(path, options = {}) {
  closeDialog()
  closePopover()
  if (currentPath() === path) {
    if (options.refresh !== false) renderCurrent()
    return
  }
  location.hash = path
}

export function refresh() {
  renderCurrent()
}

function buildCtx(match, path) {
  const tick = ++routeTick
  const ctx = {
    path,
    params: match.params,
    query: parseQuery(path),
    data: store.get(),
    view: match.view,
    state: current && current.view === match.view && currentCtx ? currentCtx.state : {},
    refresh() {
      if (tick === routeTick) renderCurrent()
    },
    root: null,
  }
  return ctx
}

function parseQuery(path) {
  const index = path.indexOf('?')
  if (index === -1) return {}
  return Object.fromEntries(new URLSearchParams(path.slice(index + 1)))
}

export function renderCurrent() {
  closeDialog()
  closePopover()
  const path = currentPath().split('?')[0]
  const match = matchRoute(path) || matchRoute('/')
  const ctx = buildCtx(match, currentPath())
  ctx.data = store.get()
  current = match
  currentCtx = ctx
  const main = document.getElementById('view-root')
  if (!main) return
  const scrollTop = document.getElementById('app-main')?.scrollTop ?? 0
  main.innerHTML = match.view.render(ctx)
  ctx.root = main
  bindModels(main, ctx)
  if (match.view.mount) match.view.mount(main, ctx)
  document.dispatchEvent(new CustomEvent('view:rendered', { detail: { view: match.view, ctx } }))
  const container = document.getElementById('app-main')
  if (container) container.scrollTop = ctx.keepScroll ? scrollTop : 0
  document.title = `${resolveTitle(match.view, ctx)} — Finanse`
}

export function resolveTitle(view, ctx) {
  return typeof view.title === 'function' ? view.title(ctx) : view.title
}

export function getCurrent() {
  return { match: current, ctx: currentCtx }
}

/* Two-way binding: elements with data-model="key" write to ctx.form[key] (form is ctx.state.form). */
function bindModels(root, ctx) {
  ctx.state.form = ctx.state.form || {}
  root.querySelectorAll('[data-model]').forEach((element) => {
    const key = element.getAttribute('data-model')
    const form = ctx.state.form
    if (form[key] !== undefined) {
      if (element.type === 'checkbox') element.checked = Boolean(form[key])
      else element.value = form[key]
    } else {
      form[key] = element.type === 'checkbox' ? element.checked : element.value
    }
    element.addEventListener('input', () => { form[key] = element.type === 'checkbox' ? element.checked : element.value })
    element.addEventListener('change', () => { form[key] = element.type === 'checkbox' ? element.checked : element.value })
  })
}

/* Global actions (shell) used as a fallback for every view. */
const globalActions = {}
export function registerActions(map) {
  Object.assign(globalActions, map)
}

/* Action delegation: [data-action="name"] on click, [data-change="name"] on change/input. Dialog actions win over view actions. */
function dispatchAction(kind, event) {
  const attr = kind === 'click' ? 'data-action' : 'data-change'
  const element = event.target.closest(`[${attr}]`)
  if (!element) return
  const name = element.getAttribute(attr)
  const inDialog = element.closest('#dialog-root') !== null
  const inPopover = element.closest('#popover-root') !== null
  const handlers = inDialog && activeDialog?.actions?.[name]
    ? activeDialog.actions
    : inPopover && activePopover?.actions?.[name]
      ? activePopover.actions
      : current?.view.actions || {}
  const handler = handlers[name] || globalActions[name]
  if (!handler) {
    if (kind === 'click') toast(`Ta akcja nie jest jeszcze w prototypie: ${name}`)
    return
  }
  if (kind === 'click' && element.tagName === 'A') event.preventDefault()
  handler(currentCtx, event, element)
}

document.addEventListener('click', (event) => {
  const link = event.target.closest('a[href^="#/"]')
  if (link && !link.hasAttribute('data-action')) {
    event.preventDefault()
    navigate(link.getAttribute('href').slice(1))
    return
  }
  dispatchAction('click', event)
})
document.addEventListener('change', (event) => dispatchAction('change', event))
document.addEventListener('input', (event) => {
  if (event.target.closest('[data-change][data-live]')) dispatchAction('change', event)
})

/* ── Dialogs ────────────────────────────────────────────────────── */
let activeDialog = null
let previousDialogFocus = null

const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function openDialog(options) {
  closePopover()
  if (!activeDialog) {
    previousDialogFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  const root = document.getElementById('dialog-root')
  activeDialog = options
  const width = options.width ? `fin-modal w-${options.width}` : 'fin-modal'
  root.innerHTML = `
    <div class="fin-overlay fin-overlay-modal center" data-dialog-scrim>
      <div class="${width}" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
        <div class="fin-modal-head">
          <div><b id="dialog-title">${escapeHtml(options.title)}</b>${options.subtitle ? `<small>${escapeHtml(options.subtitle)}</small>` : ''}</div>
          <button class="fin-modal-close" type="button" aria-label="Zamknij" data-action="dialog:close">${icon('x')}</button>
        </div>
        <div class="fin-modal-body">${options.body || ''}</div>
        ${options.footer ? `<div class="fin-modal-foot">${options.footer}</div>` : ''}
      </div>
    </div>`
  root.hidden = false
  const dialogState = { form: {} }
  const ctx = { ...currentCtx, dialog: root, dialogState }
  bindModels(root, { state: dialogState })
  options.ctx = ctx
  options.actions = { 'dialog:close': () => closeDialog(), ...(options.actions || {}) }
  const wrapped = {}
  Object.entries(options.actions).forEach(([name, handler]) => {
    wrapped[name] = (viewCtx, event, element) => handler({ ...viewCtx, dialog: root, dialogState, close: closeDialog }, event, element)
  })
  options.actions = wrapped
  if (options.mount) options.mount(root, { ...ctx, close: closeDialog })
  const focusTarget = root.querySelector('[autofocus], input, select, textarea, button[data-primary], .fin-modal-close')
  if (focusTarget) focusTarget.focus()
  document.body.classList.add('has-dialog')
}

export function closeDialog() {
  const root = document.getElementById('dialog-root')
  if (!root || root.hidden) return
  root.hidden = true
  root.innerHTML = ''
  activeDialog = null
  document.body.classList.remove('has-dialog')
  const restoreTarget = previousDialogFocus
  previousDialogFocus = null
  if (restoreTarget && restoreTarget.isConnected) restoreTarget.focus()
}

export function dialogOpen() {
  return activeDialog !== null
}

/* Standard footer: cancel + primary. */
export function dialogFooter({ cancel = 'Anuluj', primary, primaryAction, destructive = false, lead = '' } = {}) {
  return `${lead ? `<span class="lead">${escapeHtml(lead)}</span>` : ''}
    <button class="btn btn-outline" type="button" data-action="dialog:close">${escapeHtml(cancel)}</button>
    ${primary ? `<button class="btn ${destructive ? 'btn-destructive' : 'btn-primary'}" type="button" data-primary data-action="${primaryAction}">${escapeHtml(primary)}</button>` : ''}`
}

/* ── Popovers ───────────────────────────────────────────────────── */
let activePopover = null

export function openPopover(options) {
  closePopover()
  const root = document.getElementById('popover-root')
  const anchor = options.anchor
  const rect = anchor.getBoundingClientRect()
  const appRect = document.getElementById('app').getBoundingClientRect()
  root.innerHTML = `<div class="fin-popover app-popover" style="${options.width ? `width:${options.width}` : ''}">${options.body}</div>`
  root.hidden = false
  const box = root.firstElementChild
  const top = rect.bottom - appRect.top + 8
  let left = options.align === 'right' ? rect.right - appRect.left - box.offsetWidth : rect.left - appRect.left
  left = Math.max(8, Math.min(left, appRect.width - box.offsetWidth - 8))
  box.style.top = `${top}px`
  box.style.left = `${left}px`
  activePopover = { ...options, actions: options.actions || {} }
  if (options.mount) options.mount(box, { ...currentCtx, close: closePopover })
  setTimeout(() => document.addEventListener('click', onOutsidePopover, true), 0)
}

function onOutsidePopover(event) {
  const root = document.getElementById('popover-root')
  if (root && !root.contains(event.target)) closePopover()
}

export function closePopover() {
  const root = document.getElementById('popover-root')
  if (!root || root.hidden) return
  root.hidden = true
  root.innerHTML = ''
  activePopover = null
  document.removeEventListener('click', onOutsidePopover, true)
}

/* ── Toasts ─────────────────────────────────────────────────────── */
let toastTimer = null
export function toast(message, tone = 'neutral') {
  let root = document.getElementById('toast-root')
  if (!root) return
  root.innerHTML = `<div class="app-toast ${tone}">${tone === 'success' ? icon('circle-check') : tone === 'error' ? icon('circle-alert') : icon('info')}<span>${escapeHtml(message)}</span></div>`
  root.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { root.hidden = true; root.innerHTML = '' }, 3200)
}

/* ── Keyboard: Escape closes, Tab traps focus in dialog, Cmd/Ctrl+Enter submits ─ */
document.addEventListener('keydown', (event) => {
  if (event.key === 'Tab' && activeDialog) {
    const dialogEl = document.querySelector('#dialog-root [role="dialog"]')
    if (dialogEl) {
      const focusables = [...dialogEl.querySelectorAll(FOCUSABLE_SELECTOR)].filter((el) => el.offsetParent !== null)
      if (!focusables.length) {
        event.preventDefault()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (event.shiftKey) {
        if (document.activeElement === first || !dialogEl.contains(document.activeElement)) {
          event.preventDefault()
          last.focus()
        }
      } else if (document.activeElement === last || !dialogEl.contains(document.activeElement)) {
        event.preventDefault()
        first.focus()
      }
    }
    return
  }
  if (event.key === 'Escape') {
    if (activePopover) { closePopover(); return }
    if (activeDialog) { closeDialog(); return }
  }
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && activeDialog) {
    const primary = document.querySelector('#dialog-root [data-primary]')
    if (primary && !primary.disabled) primary.click()
  }
})

/* ── Audit helper used by every mutating action ─────────────────── */
export function audit(event, object, result = 'Zapisano', extra = {}) {
  store.update((d) => {
    d.auditLog.unshift({
      id: nextId('audit'),
      date: d.today,
      time: d.clock,
      event,
      object,
      user: d.user.name,
      result,
      ...extra,
    })
    d.clock = tickClock(d.clock)
  })
}

function tickClock(clock) {
  const [h, m] = clock.split(':').map(Number)
  const total = h * 60 + m + 3
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/* Shared: pill helper */
export function pill(text, tone = 'neutral', glyph = 'dot') {
  const glyphHtml = glyph === 'dot' ? '<span class="dot"></span>' : icon(glyph)
  return `<span class="fin-pill ${tone}">${glyphHtml}${escapeHtml(text)}</span>`
}

export function sortIcon() {
  return icon('chevrons-up-down')
}

export function selectHtml({ model, change, options, value, cls = 'fin-select', name = '' }) {
  const opts = options
    .map((option) => {
      const [val, label] = Array.isArray(option) ? option : [option, option]
      return `<option value="${escapeHtml(val)}"${String(val) === String(value) ? ' selected' : ''}>${escapeHtml(label)}</option>`
    })
    .join('')
  return `<select class="${cls} native" ${model ? `data-model="${model}"` : ''} ${change ? `data-change="${change}"` : ''} ${name ? `name="${name}"` : ''}>${opts}</select>`
}
