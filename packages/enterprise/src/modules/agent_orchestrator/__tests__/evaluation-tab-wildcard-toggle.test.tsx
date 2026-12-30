/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import en from '../i18n/en.json'
import EvaluationTab, {
  buildAssertionToggleAction,
  canToggleAssertion,
  isAssertionProtectedFromDisable,
  mergeAgentAssertions,
  type AssertionRow,
} from '../backend/agents/[id]/components/EvaluationTab'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: unknown, fn: () => Promise<unknown>) => fn()),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(async () => ({ id: 'shadow-new-id' })),
  updateCrud: jest.fn(async () => ({ ok: true })),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('../backend/agents/[id]/components/AssertionFormDrawer', () => ({
  AssertionFormDrawer: () => null,
}))
jest.mock('../backend/agents/[id]/components/EvalCaseDrawer', () => ({
  EvalCaseDrawer: () => null,
}))
jest.mock('../backend/agents/[id]/components/RunEvaluationDrawer', () => ({
  RunEvaluationDrawer: () => null,
}))
jest.mock('../backend/agents/[id]/components/EvalResultsDrawer', () => ({
  EvalResultsDrawer: () => null,
}))
jest.mock('../backend/agents/[id]/components/EvalRegressionSection', () => ({
  __esModule: true,
  default: () => null,
}))
jest.mock('../backend/agents/[id]/components/EvalSetExportMenu', () => ({
  EvalSetExportMenu: () => null,
}))
jest.mock('../backend/agents/[id]/components/EvalSetImportDialog', () => ({
  EvalSetImportDialog: () => null,
}))

const dict = en as Record<string, string>
const AGENT_ID = 'deals.health_check'

const apiCallMock = apiCall as jest.Mock
const withScopedApiRequestHeadersMock = withScopedApiRequestHeaders as jest.Mock
const createCrudMock = createCrud as jest.Mock
const updateCrudMock = updateCrud as jest.Mock

function makeRow(overrides: Partial<AssertionRow> & { id: string; key: string }): AssertionRow {
  return {
    scorerKey: overrides.key,
    title: overrides.key,
    description: null,
    appliesTo: '*',
    type: 'deterministic',
    severity: 'warn',
    config: {},
    enabled: true,
    wildcard: true,
    protectedByWildcardGate: false,
    updatedAt: '2026-10-26T10:00:00.000Z',
    ...overrides,
  }
}

function mockTabApi(options: {
  own?: Array<Record<string, unknown>>
  wild?: Array<Record<string, unknown>>
}) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url === '/api/auth/feature-check') {
      return {
        ok: true,
        status: 200,
        result: {
          granted: ['agent_orchestrator.eval.manage', 'agent_orchestrator.eval.run', 'agent_orchestrator.eval.export'],
        },
      }
    }
    if (url.startsWith(`/api/agent_orchestrator/eval-assertions?appliesTo=${encodeURIComponent(AGENT_ID)}`)) {
      return { ok: true, status: 200, result: { items: options.own ?? [] } }
    }
    if (url.startsWith(`/api/agent_orchestrator/eval-assertions?appliesTo=${encodeURIComponent('*')}`)) {
      return { ok: true, status: 200, result: { items: options.wild ?? [] } }
    }
    return { ok: true, status: 200, result: { items: [] } }
  })
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('wildcard assertion shadow merge and toggle helpers (G24)', () => {
  it('deduplicates by key so agent-scoped shadow replaces inherited wildcard while tracking active wildcard gate protection', () => {
    const ownGate = makeRow({
      id: 'own-gate',
      key: 'output_present',
      appliesTo: AGENT_ID,
      severity: 'gate',
      wildcard: false,
      enabled: true,
    })
    const ownWarn = makeRow({
      id: 'own-warn',
      key: 'no_pii',
      appliesTo: AGENT_ID,
      severity: 'warn',
      wildcard: false,
      enabled: false,
    })
    const wildGate = makeRow({
      id: 'wild-gate',
      key: 'output_present',
      appliesTo: '*',
      severity: 'gate',
      wildcard: true,
      enabled: true,
    })
    const wildWarn = makeRow({
      id: 'wild-warn',
      key: 'no_pii',
      appliesTo: '*',
      severity: 'warn',
      wildcard: true,
      enabled: true,
    })
    const wildDisabledGate = makeRow({
      id: 'wild-disabled-gate',
      key: 'json_valid',
      appliesTo: '*',
      severity: 'gate',
      wildcard: true,
      enabled: false,
    })

    const merged = mergeAgentAssertions([ownGate, ownWarn], [wildGate, wildWarn, wildDisabledGate])
    expect(merged.map((row) => ({
      id: row.id,
      key: row.key,
      wildcard: row.wildcard,
      protectedByWildcardGate: row.protectedByWildcardGate,
    }))).toEqual([
      { id: 'own-gate', key: 'output_present', wildcard: false, protectedByWildcardGate: true },
      { id: 'own-warn', key: 'no_pii', wildcard: false, protectedByWildcardGate: false },
      { id: 'wild-disabled-gate', key: 'json_valid', wildcard: true, protectedByWildcardGate: false },
    ])
  })

  it('displays the enforced active wildcard gate when a weakening or disabled agent shadow shares its key', () => {
    const disabledOwnShadow = makeRow({
      id: 'own-disabled',
      key: 'output_present',
      appliesTo: AGENT_ID,
      severity: 'gate',
      wildcard: false,
      enabled: false,
    })
    const activeWildGate = makeRow({
      id: 'wild-gate',
      key: 'output_present',
      appliesTo: '*',
      severity: 'gate',
      wildcard: true,
      enabled: true,
    })

    const merged = mergeAgentAssertions([disabledOwnShadow], [activeWildGate])
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({
      id: 'wild-gate',
      appliesTo: '*',
      enabled: true,
      severity: 'gate',
      wildcard: true,
      protectedByWildcardGate: true,
    })
  })

  it('blocks disabling an active wildcard gate or an active shadow protected by a wildcard gate', () => {
    const activeWildGate = makeRow({
      id: 'wild-gate',
      key: 'output_present',
      appliesTo: '*',
      severity: 'gate',
      wildcard: true,
      enabled: true,
      protectedByWildcardGate: true,
    })
    expect(isAssertionProtectedFromDisable(activeWildGate)).toBe(true)
    expect(canToggleAssertion(activeWildGate, false)).toBe(false)
    expect(buildAssertionToggleAction(activeWildGate, false, AGENT_ID)).toEqual({ kind: 'blocked' })

    const activeShadowGate = makeRow({
      id: 'own-gate',
      key: 'output_present',
      appliesTo: AGENT_ID,
      severity: 'gate',
      wildcard: false,
      enabled: true,
      protectedByWildcardGate: true,
    })
    expect(isAssertionProtectedFromDisable(activeShadowGate)).toBe(true)
    expect(buildAssertionToggleAction(activeShadowGate, false, AGENT_ID)).toEqual({ kind: 'blocked' })

    // Re-enabling a disabled row is still allowed even when protectedByWildcardGate is true.
    const disabledShadow = { ...activeShadowGate, enabled: false }
    expect(isAssertionProtectedFromDisable(disabledShadow)).toBe(false)
    expect(canToggleAssertion(disabledShadow, true)).toBe(true)
    expect(buildAssertionToggleAction(disabledShadow, true, AGENT_ID)).toMatchObject({
      kind: 'update',
      id: 'own-gate',
      body: { enabled: true },
    })
  })

  it('creates an agent-scoped shadow when toggling an inherited wildcard assertion', () => {
    const wildWarn = makeRow({
      id: 'wild-warn',
      key: 'no_pii',
      scorerKey: 'no_pii',
      title: 'No PII',
      description: 'Checks PII',
      appliesTo: '*',
      severity: 'warn',
      wildcard: true,
      enabled: true,
      config: { mode: 'strict' },
    })

    expect(buildAssertionToggleAction(wildWarn, false, AGENT_ID)).toEqual({
      kind: 'create_shadow',
      body: {
        key: 'no_pii',
        scorerKey: 'no_pii',
        title: 'No PII',
        description: 'Checks PII',
        appliesTo: AGENT_ID,
        type: 'deterministic',
        severity: 'warn',
        enabled: false,
        config: { mode: 'strict' },
      },
    })

    const wildDisabled = makeRow({
      id: 'wild-disabled',
      key: 'latency',
      scorerKey: 'latency',
      title: 'Latency',
      appliesTo: '*',
      severity: 'gate',
      wildcard: true,
      enabled: false,
    })
    expect(buildAssertionToggleAction(wildDisabled, true, AGENT_ID)).toEqual({
      kind: 'create_shadow',
      body: {
        key: 'latency',
        scorerKey: 'latency',
        title: 'Latency',
        description: undefined,
        appliesTo: AGENT_ID,
        type: 'deterministic',
        severity: 'gate',
        enabled: true,
        config: undefined,
      },
    })
  })
})

describe('EvaluationTab wildcard assertion toggle behavior (G24)', () => {
  it('creates a per-agent shadow override via createCrud when disabling an inherited wildcard warn assertion', async () => {
    mockTabApi({
      own: [],
      wild: [
        {
          id: 'wild-warn-1',
          key: 'no_pii',
          scorer_key: 'no_pii',
          title: 'No PII',
          description: 'Detect PII',
          applies_to: '*',
          type: 'deterministic',
          severity: 'warn',
          enabled: true,
          config: { strict: true },
          updated_at: '2026-10-26T10:00:00.000Z',
        },
      ],
    })

    renderWithProviders(<EvaluationTab agentId={AGENT_ID} agentLabel="Deal health" active />, { dict })

    const toggle = await screen.findByRole('switch', {
      name: dict['agent_orchestrator.evalAssertions.form.enabled'],
    })
    expect(toggle.hasAttribute('disabled')).toBe(false)

    fireEvent.click(toggle)

    await waitFor(() => expect(createCrudMock).toHaveBeenCalledTimes(1))
    expect(createCrudMock).toHaveBeenCalledWith('agent_orchestrator/eval-assertions', {
      key: 'no_pii',
      scorerKey: 'no_pii',
      title: 'No PII',
      description: 'Detect PII',
      appliesTo: AGENT_ID,
      type: 'deterministic',
      severity: 'warn',
      enabled: false,
      config: { strict: true },
    })
    expect(updateCrudMock).not.toHaveBeenCalled()
    expect(withScopedApiRequestHeadersMock).not.toHaveBeenCalled()
  })

  it('creates a per-agent shadow override via createCrud when enabling an inherited disabled wildcard assertion', async () => {
    mockTabApi({
      own: [],
      wild: [
        {
          id: 'wild-disabled-1',
          key: 'json_valid',
          scorer_key: 'json_valid',
          title: 'Valid JSON',
          applies_to: '*',
          type: 'deterministic',
          severity: 'gate',
          enabled: false,
          config: {},
          updated_at: '2026-10-26T10:00:00.000Z',
        },
      ],
    })

    renderWithProviders(<EvaluationTab agentId={AGENT_ID} agentLabel="Deal health" active />, { dict })

    const toggle = await screen.findByRole('switch', {
      name: dict['agent_orchestrator.evalAssertions.form.enabled'],
    })
    expect(toggle.hasAttribute('disabled')).toBe(false)

    fireEvent.click(toggle)

    await waitFor(() => expect(createCrudMock).toHaveBeenCalledTimes(1))
    expect(createCrudMock).toHaveBeenCalledWith('agent_orchestrator/eval-assertions', {
      key: 'json_valid',
      scorerKey: 'json_valid',
      title: 'Valid JSON',
      description: undefined,
      appliesTo: AGENT_ID,
      type: 'deterministic',
      severity: 'gate',
      enabled: true,
      config: undefined,
    })
    expect(updateCrudMock).not.toHaveBeenCalled()
  })

  it('updates an existing per-agent shadow override via updateCrud with optimistic lock header', async () => {
    mockTabApi({
      own: [
        {
          id: 'own-shadow-1',
          key: 'no_pii',
          scorer_key: 'no_pii',
          title: 'No PII',
          applies_to: AGENT_ID,
          type: 'deterministic',
          severity: 'warn',
          enabled: false,
          config: {},
          updated_at: '2026-10-26T11:30:00.000Z',
        },
      ],
      wild: [
        {
          id: 'wild-warn-1',
          key: 'no_pii',
          scorer_key: 'no_pii',
          title: 'No PII',
          applies_to: '*',
          type: 'deterministic',
          severity: 'warn',
          enabled: true,
          config: {},
          updated_at: '2026-10-26T10:00:00.000Z',
        },
      ],
    })

    renderWithProviders(<EvaluationTab agentId={AGENT_ID} agentLabel="Deal health" active />, { dict })

    // Deduplicated: only the single agent-scoped shadow row is rendered (no "All agents" badge).
    const switches = await screen.findAllByRole('switch', {
      name: dict['agent_orchestrator.evalAssertions.form.enabled'],
    })
    expect(switches).toHaveLength(1)
    expect(screen.queryByText(dict['agent_orchestrator.evalAssertions.form.allAgents'])).toBeNull()

    fireEvent.click(switches[0])

    await waitFor(() => expect(updateCrudMock).toHaveBeenCalledTimes(1))
    expect(withScopedApiRequestHeadersMock).toHaveBeenCalledWith(
      buildOptimisticLockHeader('2026-10-26T11:30:00.000Z'),
      expect.any(Function),
    )
    expect(updateCrudMock).toHaveBeenCalledWith('agent_orchestrator/eval-assertions', {
      id: 'own-shadow-1',
      key: 'no_pii',
      scorerKey: 'no_pii',
      title: 'No PII',
      description: undefined,
      appliesTo: AGENT_ID,
      type: 'deterministic',
      severity: 'warn',
      enabled: true,
      config: undefined,
    })
    expect(createCrudMock).not.toHaveBeenCalled()
  })

  it('protects active wildcard gate assertions from being disabled and keeps shadow rows protected too', async () => {
    mockTabApi({
      own: [
        {
          id: 'own-gate-1',
          key: 'output_present',
          scorer_key: 'output_present',
          title: 'Output present (custom)',
          applies_to: AGENT_ID,
          type: 'deterministic',
          severity: 'gate',
          enabled: true,
          config: {},
          updated_at: '2026-10-26T11:00:00.000Z',
        },
      ],
      wild: [
        {
          id: 'wild-gate-1',
          key: 'output_present',
          scorer_key: 'output_present',
          title: 'Output present',
          applies_to: '*',
          type: 'deterministic',
          severity: 'gate',
          enabled: true,
          config: {},
          updated_at: '2026-10-26T10:00:00.000Z',
        },
        {
          id: 'wild-gate-2',
          key: 'no_secrets',
          scorer_key: 'no_pii',
          title: 'No secrets',
          applies_to: '*',
          type: 'deterministic',
          severity: 'gate',
          enabled: true,
          config: {},
          updated_at: '2026-10-26T10:00:00.000Z',
        },
      ],
    })

    renderWithProviders(<EvaluationTab agentId={AGENT_ID} agentLabel="Deal health" active />, { dict })

    // Deduplicated to 2 rows: shadowed `output_present` + inherited `no_secrets`.
    const switches = await screen.findAllByRole('switch', {
      name: dict['agent_orchestrator.evalAssertions.form.enabled'],
    })
    expect(switches).toHaveLength(2)

    for (const toggle of switches) {
      expect(toggle.hasAttribute('disabled')).toBe(true)
      expect(toggle.getAttribute('title')).toBe(
        dict['agent_orchestrator.evalAssertions.flash.wildcardGateProtected'],
      )
      fireEvent.click(toggle)
    }

    expect(createCrudMock).not.toHaveBeenCalled()
    expect(updateCrudMock).not.toHaveBeenCalled()
  })
})
