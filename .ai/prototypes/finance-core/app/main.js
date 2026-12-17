/* Entry point: sprite, shell, views, router. Add new view modules in views/index.js. */
import { registerActions, renderCurrent } from './core.js'
import { renderShell, shellActions } from './shell.js'
import { ICONS } from '../icons.mjs'
import './views/dashboard.js'
import './views/settings.js'
import './views/index.js'

function injectSprite() {
  const symbols = Object.entries(ICONS)
    .map(([name, path]) => `<symbol id="ic-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</symbol>`)
    .join('')
  const holder = document.createElement('div')
  holder.innerHTML = `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>${symbols}</defs></svg>`
  document.body.prepend(holder.firstElementChild)
}

injectSprite()
registerActions(shellActions)
renderShell()
renderCurrent()
