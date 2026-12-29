#!/usr/bin/env node
/* Assembles index.html from partials/*.html.
 * Each partial starts with a JSON meta block:
 *
 *   <!--meta
 *   { "id": "s02", "order": 2, "label": "2 Nowy zapis księgowy", "title": "Nowy zapis księgowy",
 *     "task": "…", "nav": "ledger", "crumb": "Nowy zapis księgowy", "url": "/backend/finance/journal/new",
 *     "refs": ["SPEC-024 §GL"], "notes": ["…"], "height": 1040,
 *     "base": "s02", "overlay": "modal", "icons": { "name": "<path d=…/>" } }
 *   meta-->
 *   …page HTML (inside <main class="fin-page">) or, when "base" is set, overlay HTML placed over the base page…
 *
 * Run: node build.mjs
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ICONS } from './icons.mjs'

const ROOT = dirname(fileURLToPath(import.meta.url))
const PARTIALS = join(ROOT, 'partials')

const NAV_DEFAULT = ['dashboard', 'ledger', 'payables', 'bank', 'close', 'reports']
const NAV_ITEMS = {
  dashboard: { label: 'Pulpit', icon: 'layout-grid', goto: 's01', chevron: true },
  ledger: { label: 'Księga główna', icon: 'table', goto: 's06' },
  payables: { label: 'Zobowiązania', icon: 'arrow-left-right', goto: 's03' },
  receivables: { label: 'Należności', icon: 'history', goto: 's09', slot: 2 },
  bank: { label: 'Uzgodnienie banku', icon: 'history', goto: 's04' },
  close: { label: 'Zamknięcie okresu', icon: 'file-text', goto: 's05' },
  reports: { label: 'Raporty', icon: 'circle-dollar-sign', goto: 's11' },
  payments: { label: 'Płatności', icon: 'file-text', goto: 's10', slot: 4 },
  taxes: { label: 'Podatki', icon: 'table', goto: 's13', slot: 1 },
  currencies: { label: 'Waluty', icon: 'table', goto: 's15', slot: 1 },
  budgets: { label: 'Budżety', icon: 'circle-dollar-sign', goto: 's16', slot: 5 },
  approvals: { label: 'Akceptacje', icon: 'file-text', goto: 's17', slot: 4 },
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function icon(name, cls = '') {
  return `<svg class="${cls}" aria-hidden="true"><use href="#ic-${name}"/></svg>`
}

function readPartials() {
  return readdirSync(PARTIALS)
    .filter((f) => f.endsWith('.html'))
    .map((file) => {
      const raw = readFileSync(join(PARTIALS, file), 'utf8')
      const match = raw.match(/^\s*<!--meta\s*([\s\S]*?)\s*meta-->\s*/)
      if (!match) throw new Error(`${file}: missing <!--meta … meta--> block`)
      let meta
      try {
        meta = JSON.parse(match[1])
      } catch (error) {
        throw new Error(`${file}: invalid meta JSON: ${error.message}`)
      }
      if (!meta.id || meta.order === undefined) throw new Error(`${file}: meta.id and meta.order are required`)
      return { file, meta, body: raw.slice(match[0].length).trim() }
    })
    .sort((a, b) => a.meta.order - b.meta.order)
}

function sidebar(active) {
  const slots = [...NAV_DEFAULT]
  const activeItem = NAV_ITEMS[active]
  if (activeItem && activeItem.slot !== undefined && !slots.includes(active)) slots[activeItem.slot] = active
  const items = slots
    .map((id) => {
      const item = NAV_ITEMS[id]
      const isActive = id === active
      const tag = isActive ? 'span' : 'a'
      const attrs = isActive ? ' aria-current="page"' : ` href="#${item.goto}" data-goto="${item.goto}"`
      return `<${tag} class="fin-nav-item${isActive ? ' active' : ''}"${attrs}>${icon(item.icon)}<span>${escapeHtml(item.label)}</span>${item.chevron ? icon('chevron-right', 'trail') : ''}</${tag}>`
    })
    .join('\n          ')
  return `<aside class="fin-sidebar">
        <div class="fin-brand">
          <span class="fin-logo" aria-hidden="true">OM</span>
          <span class="fin-brand-text"><b>Open Mercato</b><small>Finanse</small></span>
          <button class="fin-brand-toggle" type="button" aria-label="Zmień moduł">${icon('chevrons-up-down')}</button>
        </div>
        <div class="fin-nav-group">Główne</div>
        <nav class="fin-nav" aria-label="Finanse">
          ${items}
        </nav>
        <div class="fin-nav-group">Pozostałe</div>
        <nav class="fin-nav" aria-label="Pozostałe">
          <span class="fin-nav-item">${icon('settings')}<span>Ustawienia</span></span>
          <span class="fin-nav-item">${icon('headphones')}<span>Pomoc</span></span>
        </nav>
      </aside>`
}

function topbar(crumb) {
  return `<header class="fin-topbar">
          <div class="fin-topbar-left">
            <button class="fin-icon-btn" type="button" aria-label="Zwiń nawigację">${icon('panel-left')}</button>
            <nav class="fin-crumbs" aria-label="Breadcrumb"><a href="#s01" data-goto="s01">Pulpit</a><i>/</i><span>Finanse</span><i>/</i><b>${escapeHtml(crumb)}</b></nav>
          </div>
          <div class="fin-topbar-right">
            <button class="fin-topbar-cmd" type="button">${icon('sparkles')}<span>AI</span><kbd>⌘L</kbd></button>
            <button class="fin-topbar-cmd" type="button">${icon('search')}<span>Search</span><kbd>⌘K</kbd></button>
            <button class="fin-topbar-select" type="button"><span>Acme Corp Tenant</span>${icon('chevron-down')}</button>
            <button class="fin-topbar-select" type="button"><span>All organizations</span>${icon('chevron-down')}</button>
            <button class="fin-icon-btn" type="button" aria-label="Integracje">${icon('zap')}</button>
            <button class="fin-icon-btn" type="button" aria-label="Ustawienia">${icon('settings')}</button>
            <button class="fin-icon-btn" type="button" aria-label="Profil">${icon('user')}</button>
            <button class="fin-icon-btn" type="button" aria-label="Powiadomienia">${icon('bell')}</button>
            <button class="fin-icon-btn" type="button" aria-label="Wiadomości">${icon('mail')}</button>
          </div>
        </header>`
}

function screenSection(partial, byId) {
  const { meta } = partial
  const base = meta.base ? byId.get(meta.base) : null
  if (meta.base && !base) throw new Error(`${partial.file}: base "${meta.base}" not found`)
  const pageMeta = base ? base.meta : meta
  const pageBody = base ? base.body : partial.body
  const overlay = base ? `\n      <div class="fin-overlay fin-overlay-${meta.overlay || 'modal'}">\n${partial.body}\n      </div>` : ''
  const height = meta.height || pageMeta.height || 964
  const refs = (meta.refs || []).map((r) => `<span class="ref">${escapeHtml(r)}</span>`).join('')
  const notes = (meta.notes || [])
    .map((n, i) => `<div class="note"><b>${i + 1}</b><span>${escapeHtml(n)}</span></div>`)
    .join('\n    ')
  return `<section class="screen" id="${meta.id}">
  <div class="screen-meta">
    <h2>${escapeHtml(meta.label)}</h2>
    ${refs ? `<div class="screen-refs">${refs}</div>` : ''}
  </div>
  <div class="frame">
    <div class="frame-bar">
      <div class="frame-dots"><i></i><i></i><i></i></div>
      <span class="frame-url">${escapeHtml(meta.url || pageMeta.url || '/backend/finance')}</span>
    </div>
    <div class="fin-app" style="min-height:${height}px">
      ${sidebar(pageMeta.nav)}
      <div class="fin-main">
        ${topbar(meta.crumb || pageMeta.crumb || '')}
        <main class="fin-page">
${pageBody}
        </main>
      </div>${overlay}
    </div>
  </div>
</section>`
}

function sprite(partials) {
  const extra = {}
  for (const p of partials) Object.assign(extra, p.meta.icons || {})
  const all = { ...ICONS, ...extra }
  return Object.entries(all)
    .map(([name, path]) => `<symbol id="ic-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</symbol>`)
    .join('\n')
}

function collectCss() {
  const files = readdirSync(PARTIALS).filter((f) => f.endsWith('.css')).sort()
  const css = files.map((f) => `/* ── ${f} ── */\n${readFileSync(join(PARTIALS, f), 'utf8').trim()}`).join('\n\n')
  writeFileSync(join(ROOT, 'partials.css'), `/* GENERATED by build.mjs from partials/*.css — edit the partials. */\n${css}\n`)
  return files.length
}

function build() {
  const cssCount = collectCss()
  const partials = readPartials()
  const byId = new Map(partials.map((p) => [p.meta.id, p]))
  const groups = []
  for (const p of partials) {
    if (p.meta.base) {
      const group = groups.find((g) => g.page.meta.id === p.meta.base) || groups[groups.length - 1]
      group.children.push(p)
    } else {
      groups.push({ page: p, children: [] })
    }
  }
  const jumpOptions = groups
    .map((g) => {
      const options = [g.page, ...g.children]
        .map((p) => `      <option value="${p.meta.id}">${escapeHtml(p.meta.label)}</option>`)
        .join('\n')
      return `    <optgroup label="${escapeHtml(g.page.meta.label)}">\n${options}\n    </optgroup>`
    })
    .join('\n')
  const sections = partials.map((p) => screenSection(p, byId)).join('\n\n')
  const html = `<!doctype html>
<html lang="pl" data-prototype-id="finance-core">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Finanse — prototyp interaktywny</title>
<link rel="stylesheet" href="tokens.css" />
<link rel="stylesheet" href="components.css" />
<link rel="stylesheet" href="screens.css" />
<link rel="stylesheet" href="finance.css" />
<link rel="stylesheet" href="partials.css" />
<link rel="stylesheet" href="prototype.css" />
</head>
<body>
<!-- GENERATED by build.mjs from partials/*.html — edit the partials, then run: node build.mjs -->
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
${sprite(partials)}
</defs></svg>

<div class="doc-toolbar">
  <strong class="doc-toolbar-title">Finanse — prototyp</strong>
  <nav class="screen-jump" aria-label="Ekrany">
    <button class="btn btn-outline btn-sm btn-icon" type="button" data-jump="prev" aria-label="Poprzedni ekran"><svg><use href="#ic-chevron-left"/></svg></button>
    <select class="screen-jump-select" aria-label="Przejdź do ekranu">
${jumpOptions}
    </select>
    <button class="btn btn-outline btn-sm btn-icon" type="button" data-jump="next" aria-label="Następny ekran"><svg><use href="#ic-chevron-right"/></svg></button>
    <span class="screen-jump-pos muted"></span>
  </nav>
  <button class="btn btn-outline btn-sm" id="theme-toggle" type="button"><svg><use href="#ic-sun"/></svg> Motyw</button>
</div>

<div class="doc">
<header class="doc-head">
  <h1>Finanse — klikalny prototyp rdzenia modułu</h1>
  <p class="muted doc-lead">
    Odwzorowanie HTML projektu Figma <code class="t-mono">Open Mercato finance</code> (plik <code class="t-mono">0Kcw9ACqDzXdTQsuVCkEJu</code>)
    na tokenach systemu projektowego i anatomii <code class="t-mono">packages/ui/src/backend/</code>.
    Ekrany 01–27 + 22a i ich dialogi tworzą ścieżkę: pulpit → zapis księgowy → faktura → uzgodnienie banku → zamknięcie okresu → raporty → budżety → obieg akceptacji.
    Wymagania: <code class="t-mono">.ai/specs/SPEC-024-2026-02-11-financial-module.md</code>.
  </p>
</header>

${sections}
</div>

<script>
(function () {
  var btn = document.getElementById('theme-toggle');
  btn.addEventListener('click', function () { document.documentElement.classList.toggle('dark'); });
})();
</script>
<script src="comments.js"></script>
<script src="prototype.js"></script>
<script src="nav.js"></script>
</body>
</html>
`
  writeFileSync(join(ROOT, 'storyboard.html'), html)
  console.log(`storyboard.html: ${partials.length} screens, partials.css: ${cssCount} files`)
}

build()
