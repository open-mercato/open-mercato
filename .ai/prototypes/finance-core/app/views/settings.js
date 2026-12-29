/* Settings: reset of the prototype state and a few switches, so the "Ustawienia" entry does something. */
import { defineView, store, toast, navigate } from '../core.js'

defineView({
  route: '/ustawienia',
  nav: 'settings',
  title: 'Ustawienia',
  crumb: 'Ustawienia',
  render(ctx) {
    const d = ctx.data
    return `
      <div class="fin-head"><div class="fin-head-text"><div><h1>Ustawienia</h1></div></div></div>
      <div class="settings-grid">
        <section class="fin-section">
          <div class="fin-section-title plain">Organizacja</div>
          <div class="fin-kv lined">
            <div><span>Tenant</span><span>${d.tenant}</span></div>
            <div><span>Organizacja</span><span>${d.organization}</span></div>
            <div><span>Użytkownik</span><span>${d.user.name}, ${d.user.role}</span></div>
            <div><span>Dzień roboczy prototypu</span><span>${d.today}</span></div>
          </div>
        </section>
        <section class="fin-section">
          <div class="fin-section-title plain">Dane prototypu</div>
          <p class="muted">Wszystkie zmiany (zaksięgowane zapisy, uzgodnienia, akceptacje) są trzymane lokalnie. Reset przywraca stan wyjściowy z projektu Figma.</p>
          <div><button class="btn btn-outline" type="button" data-action="settings:reset">Przywróć dane wyjściowe</button></div>
        </section>
      </div>`
  },
  actions: {
    'settings:reset'() {
      store.reset()
      toast('Przywrócono dane wyjściowe prototypu.', 'success')
      navigate('/')
    },
  },
})
