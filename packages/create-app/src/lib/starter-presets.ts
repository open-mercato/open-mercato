export type StarterPresetId = 'classic' | 'empty' | 'crm' | 'wms' | 'wms-inventory' | (string & {})

export type ModuleEntry = { id: string; from: string }

export type StarterPresetModules =
  | { mode: 'replace'; enabled: ModuleEntry[] }
  | { mode: 'patch'; add?: ModuleEntry[]; remove?: string[] }

export type StarterPreset = {
  id: StarterPresetId
  label: string
  description: string
  extends?: StarterPresetId
  modules: StarterPresetModules
  ui: { startPageVariant: 'classic' | 'minimal' | 'crm'; hideDemoLinks: boolean }
  files?: { remove?: string[] }
  constraints?: { rejectWithReadyApps?: boolean }
}

const CORE = '@open-mercato/core'
const EVENTS = '@open-mercato/events'
const AI_ASSISTANT = '@open-mercato/ai-assistant'
const SEARCH = '@open-mercato/search'
const CHANNEL_IMAP = '@open-mercato/channel-imap'
const CHANNEL_GMAIL = '@open-mercato/channel-gmail'
const CHANNEL_MS365 = '@open-mercato/channel-ms365'
const SCHEDULER = '@open-mercato/scheduler'

const EMPTY_MODULES: ModuleEntry[] = [
  { id: 'auth', from: CORE },
  { id: 'directory', from: CORE },
  { id: 'configs', from: CORE },
  { id: 'entities', from: CORE },
  { id: 'query_index', from: CORE },
  { id: 'api_docs', from: CORE },
  { id: 'audit_logs', from: CORE },
  { id: 'notifications', from: CORE },
  { id: 'dashboards', from: CORE },
  { id: 'events', from: EVENTS },
  // The app shell renders the Cmd+K palette on the `search.global` feature, and a
  // feature whose owning module is not enabled is stripped from every role's grants
  // — superadmin included. `search` therefore has to be part of the baseline, not a
  // CRM extra. It costs nothing to enable: `@open-mercato/search` is already pinned
  // in the template's package.json, and `query_index` above owns the `search_tokens`
  // table the token strategy reads, so the palette works with no Meilisearch and no
  // embedding provider configured.
  { id: 'search', from: SEARCH },
  // `directory` above ships the organization branding page, whose logo picker uploads
  // through `POST /api/attachments` — a route only the `attachments` module registers.
  // Without it the upload 404s silently instead of failing visibly, so `attachments`
  // belongs in the baseline rather than in a single preset's extras (issue #5897).
  // It costs nothing to enable: it lives in `@open-mercato/core`, already pinned in the
  // template's package.json, and every `OM_ATTACHMENT_*` / OCR / S3 setting defaults to
  // a working local-filestore configuration.
  { id: 'attachments', from: CORE },
  // `auth` locks the `ApiKey` rows that reference a role whenever it writes roles or
  // ACLs — `mercato init` included — so the `ApiKey` entity must be registered or
  // setup aborts with "Metadata for entity ApiKey not found". Only `api_keys`
  // registers it, so it belongs in the baseline next to `auth`.
  { id: 'api_keys', from: CORE },
]

export const STARTER_PRESETS: Record<string, StarterPreset> = {
  classic: {
    id: 'classic',
    label: 'Classic',
    description: 'Current full starter behavior',
    modules: { mode: 'replace', enabled: [] },
    ui: { startPageVariant: 'classic', hideDemoLinks: false },
    constraints: { rejectWithReadyApps: false },
  },

  empty: {
    id: 'empty',
    label: 'Empty',
    description: 'Minimal builder-ready baseline',
    modules: { mode: 'replace', enabled: EMPTY_MODULES },
    ui: { startPageVariant: 'minimal', hideDemoLinks: true },
    // The example source ships in every preset and stays runtime-disabled through
    // the generated `src/modules.ts`; never delete it here.
    constraints: { rejectWithReadyApps: true },
  },

  crm: {
    id: 'crm',
    label: 'CRM',
    description: 'Empty preset plus CRM capabilities',
    extends: 'empty',
    modules: {
      mode: 'patch',
      add: [
        { id: 'customers', from: CORE },
        // `attachments` is inherited from EMPTY_MODULES; re-adding it here would make
        // `resolvePreset` throw on duplicate module ids.
        { id: 'messages', from: CORE },
        { id: 'dictionaries', from: CORE },
        { id: 'feature_toggles', from: CORE },
        { id: 'currencies', from: CORE },
        // Customers requires progress, and the hub uses it for mailbox history imports.
        { id: 'progress', from: CORE },
        // `communication_channels` powers the profile "My communication channels" page,
        // but the hub only persists credentials through `integrations`
        // (`integrationCredentialsService`) and only shows connect buttons for modules
        // that inject into the `profile:communication-channels:connect` spot — without
        // both, the page renders with no way to connect a mailbox (issue #6169).
        { id: 'integrations', from: CORE },
        { id: 'communication_channels', from: CORE },
        { id: 'channel_imap', from: CHANNEL_IMAP },
        { id: 'channel_gmail', from: CHANNEL_GMAIL },
        { id: 'channel_ms365', from: CHANNEL_MS365 },
        // `communication_channels` only polls connected mailboxes and renews Gmail push
        // watches through schedules it registers with `schedulerService`, and it skips
        // that registration when `scheduler` is absent — without this entry mail arrives
        // only after a manual "Poll now" (issue #8804). `@open-mercato/scheduler` is
        // already pinned in the template's package.json, and with the default local queue
        // strategy `mercato server dev/start` auto-spawn the polling engine.
        { id: 'scheduler', from: SCHEDULER },
        { id: 'ai_assistant', from: AI_ASSISTANT },
      ],
    },
    ui: { startPageVariant: 'crm', hideDemoLinks: true },
    constraints: { rejectWithReadyApps: true },
  },

  wms: {
    id: 'wms',
    label: 'WMS',
    description: 'Warehouses, inventory, and sales order fulfillment',
    extends: 'empty',
    modules: {
      mode: 'patch',
      add: [
        { id: 'customers', from: CORE },
        // `customers` declares `requires: ['progress']` (issue #6094/#6302);
        // without this entry `yarn generate` hard-fails on every `wms` scaffold.
        { id: 'progress', from: CORE },
        { id: 'dictionaries', from: CORE },
        { id: 'feature_toggles', from: CORE },
        { id: 'catalog', from: CORE },
        { id: 'sales', from: CORE },
        { id: 'wms', from: CORE },
        { id: 'wms_sales', from: CORE },
        { id: 'wms_customers', from: CORE },
        { id: 'currencies', from: CORE },
      ],
    },
    ui: { startPageVariant: 'minimal', hideDemoLinks: true },
    constraints: { rejectWithReadyApps: true },
  },

  'wms-inventory': {
    id: 'wms-inventory',
    label: 'WMS Inventory',
    description: 'Warehouses and inventory with Catalog',
    extends: 'empty',
    modules: {
      mode: 'patch',
      add: [
        { id: 'dictionaries', from: CORE },
        { id: 'currencies', from: CORE },
        { id: 'catalog', from: CORE },
        { id: 'wms', from: CORE },
      ],
    },
    ui: { startPageVariant: 'minimal', hideDemoLinks: true },
    constraints: { rejectWithReadyApps: true },
  },
}

export const DEFAULT_PRESET_ID = 'classic'
export const VALID_PRESET_IDS = Object.keys(STARTER_PRESETS)

export type ResolvedPreset = {
  id: StarterPresetId
  modules: ModuleEntry[]
  filesToRemove: string[]
  ui: StarterPreset['ui']
  isClassic: boolean
}

export function resolvePreset(presetId: string): ResolvedPreset {
  const preset = STARTER_PRESETS[presetId]
  if (!preset) {
    throw new Error(`Unknown preset "${presetId}". Valid presets: ${VALID_PRESET_IDS.join(', ')}`)
  }

  let modules: ModuleEntry[]
  let parentFilesToRemove: string[] = []

  if (preset.modules.mode === 'replace') {
    modules = [...preset.modules.enabled]
  } else {
    if (!preset.extends) {
      throw new Error(`Preset "${presetId}" uses mode "patch" but has no "extends" parent`)
    }
    const parent = STARTER_PRESETS[preset.extends]
    if (!parent) {
      throw new Error(`Preset "${presetId}" extends unknown preset "${preset.extends}"`)
    }
    if (parent.modules.mode !== 'replace') {
      throw new Error(`Preset "${presetId}" parent "${preset.extends}" must use mode "replace"`)
    }

    parentFilesToRemove = parent.files?.remove ?? []

    let base = [...parent.modules.enabled]
    if (preset.modules.add) {
      base = [...base, ...preset.modules.add]
    }
    if (preset.modules.remove) {
      const toRemove = new Set(preset.modules.remove)
      base = base.filter((m) => !toRemove.has(m.id))
    }
    modules = base
  }

  const ids = modules.map((m) => m.id)
  const seen = new Set<string>()
  const duplicates = ids.filter((id) => {
    if (seen.has(id)) return true
    seen.add(id)
    return false
  })
  if (duplicates.length > 0) {
    throw new Error(`Preset "${presetId}" has duplicate module IDs: ${duplicates.join(', ')}`)
  }

  const ownFilesToRemove = preset.files?.remove ?? []
  const filesToRemove = [...new Set([...parentFilesToRemove, ...ownFilesToRemove])]

  return {
    id: preset.id,
    modules,
    filesToRemove,
    ui: preset.ui,
    isClassic: presetId === DEFAULT_PRESET_ID,
  }
}
