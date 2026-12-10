<<<<<<< HEAD
import { buildWebSearchSettingsPatch } from '../settingsPatch'

describe('web-search settings partial saves', () => {
  it('preserves another operator’s unrelated policy update from a stale screen', () => {
    const opened = { concurrency: 2, minResults: 5, content: { maxPages: 3, enabledByDefault: false } }
    const otherOperatorSaved = { ...opened, concurrency: 3 }
    const patch = buildWebSearchSettingsPatch({ ...opened, minResults: 8 }, opened)
    expect({ ...otherOperatorSaved, ...patch }).toEqual({ ...opened, concurrency: 3, minResults: 8 })
  })

  it('does not resend unchanged adapters or instance-only guardrails', () => {
    const current = { adapters: [{ id: 'exa', enabled: false, order: 0 }], guardrails: { maxFetchBytes: 1000 } }
    const opened = { adapters: [{ order: 0, enabled: false, id: 'exa' }], guardrails: { maxFetchBytes: 1000, allowPrivateHosts: ['localhost'] } }
    expect(buildWebSearchSettingsPatch(current, opened)).toEqual({})
  })

  it('preserves a deny-list update when a stale screen saves a different guardrail', () => {
    const opened = { guardrails: { denyDomains: [], maxFetchBytes: 1024, allowPrivateHosts: ['localhost'] } }
    const saved = { denyDomains: ['blocked.example'], maxFetchBytes: 1024 }
    const draft = { guardrails: { denyDomains: [], maxFetchBytes: 4096 } }
    const patch = buildWebSearchSettingsPatch(draft, opened)

    expect(patch.guardrails).toEqual({ maxFetchBytes: 4096 })
    expect({ ...saved, ...(patch.guardrails as Record<string, unknown>) }).toEqual({
      denyDomains: ['blocked.example'],
      maxFetchBytes: 4096,
    })
  })

  it('submits the edited credential card without replaying another adapter’s stale options', () => {
    const opened = { adapterOptions: { exa: { apiKey: '__om_secret_unchanged__' }, tavily: { apiKey: '__om_secret_unchanged__' } } }
    const current = { adapterOptions: { ...opened.adapterOptions, exa: { apiKey: 'replacement-fixture' } } }
    expect(buildWebSearchSettingsPatch(current, opened)).toEqual({ adapterOptions: { exa: { apiKey: 'replacement-fixture' } } })
=======
import type { InstalledAdapter } from '../AdapterRow'
import { buildSettingsPatch, reconcileSavedAdapterSecrets } from '../settingsPatch'

const baseline = {
  concurrency: 2,
  minResults: 5,
  adapters: [{ id: 'exa', enabled: true, order: 0, weight: 1 }],
  adapterOptions: {
    exa: { apiKey: '__om_secret_unchanged__', baseUrl: 'https://exa.example' },
    firecrawl: { apiKey: '__om_secret_unchanged__', baseUrl: 'https://firecrawl.example' },
  },
  guardrails: { allowDomains: [], denyDomains: [], searchesPerRun: 20 },
}

describe('web-search settings edited-field submission', () => {
  it('omits stale fields and credentials when only concurrency changes', () => {
    expect(buildSettingsPatch({ ...baseline, concurrency: 4 }, baseline)).toEqual({ concurrency: 4 })
  })

  it('does not replace untouched guardrails or another adapter when saving credentials', () => {
    const updated = {
      ...baseline,
      adapterOptions: { ...baseline.adapterOptions, exa: { apiKey: 'replacement', baseUrl: 'https://new.example' } },
      guardrails: { ...baseline.guardrails, denyDomains: ['blocked.example'] },
    }
    expect(buildSettingsPatch(updated, baseline)).toEqual({
      adapterOptions: { exa: updated.adapterOptions.exa },
      guardrails: { denyDomains: ['blocked.example'] },
    })
  })

  it('keeps a changed adapter destination and its masked key together for server refusal', () => {
    const updated = { ...baseline, adapterOptions: {
      ...baseline.adapterOptions, exa: { ...baseline.adapterOptions.exa, baseUrl: 'https://new.example' },
    } }
    expect(buildSettingsPatch(updated, baseline)).toEqual({ adapterOptions: { exa: updated.adapterOptions.exa } })
  })

  it('preserves explicit false, zero, empty lists and null edits', () => {
    const original = { escalateToBrowser: true, cacheTtlMs: 1000, lastResort: 'exa', guardrails: { denyDomains: ['blocked.example'] } }
    const updated = { escalateToBrowser: false, cacheTtlMs: 0, lastResort: null, guardrails: { denyDomains: [] } }
    expect(buildSettingsPatch(updated, original)).toEqual(updated)
  })

  it('sends the existing complete adapter roster only when the roster changes', () => {
    const adapters = [{ ...baseline.adapters[0], enabled: false }]
    expect(buildSettingsPatch({ ...baseline, adapters }, baseline)).toEqual({ adapters })
    expect(buildSettingsPatch({ ...baseline }, baseline)).toEqual({})
  })
})


describe('saved credential state', () => {
  const installed: InstalledAdapter[] = [{
    id: 'exa', kind: 'api', packageName: 'fixture-exa', configured: true, configurationHint: null,
    fields: [{ name: 'apiKey', kind: 'string', required: false, secret: true }],
    options: { apiKey: '__om_secret_unchanged__', baseUrl: 'https://original.example' },
  }]
  const submitted = { exa: { apiKey: 'fixture-saved', baseUrl: 'https://original.example' } }

  it('masks the saved key while preserving a URL edit made during the request', () => {
    const current = { exa: { ...submitted.exa, baseUrl: 'https://new.example' } }
    expect(reconcileSavedAdapterSecrets(current, submitted, installed)).toEqual({
      exa: { apiKey: '__om_secret_unchanged__', baseUrl: 'https://new.example' },
    })
    expect(current.exa.apiKey).toBe('fixture-saved')
  })

  it('preserves a fresh replacement key entered while the save is pending', () => {
    const current = { exa: { ...submitted.exa, apiKey: 'fixture-newer' }, other: { apiKey: 'unchanged' } }
    expect(reconcileSavedAdapterSecrets(current, submitted, installed)).toEqual(current)
  })

  it('removes credentials that the saved catalogue no longer returns', () => {
    expect(reconcileSavedAdapterSecrets(submitted, submitted, [{ ...installed[0], options: {} }])).toEqual({
      exa: { baseUrl: 'https://original.example' },
    })
>>>>>>> d49a84f254 (fix(web-search): prevent masked keys following changed URLs (#9118) (#9438))
  })
})
