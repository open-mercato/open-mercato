/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { ModelInspector } from '../components/authoring/inspectors/ModelInspector'
import { SkillsInspector } from '../components/authoring/inspectors/SkillsInspector'
import { OutputAndActionsInspector } from '../components/authoring/inspectors/OutputAndActionsInspector'
import { AttachmentsInspector } from '../components/authoring/inspectors/AttachmentsInspector'
import { ToolsInspector } from '../components/authoring/inspectors/ToolsInspector'
import { AccessInspector } from '../components/authoring/inspectors/AccessInspector'
import { countAvailableSelection } from '../components/authoring/slotCounts'
import { initialCreateForm, type AuthoringCatalogDto } from '../components/authoring/types'

const dict = en as Record<string, string>

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
  }
})

const baseCatalog: AuthoringCatalogDto = {
  tools: [],
  skills: [],
  allowedActions: [],
  providers: [
    {
      id: 'openai',
      label: 'OpenAI',
      defaultModel: 'gpt-5-mini',
      models: [
        { id: 'gpt-5-mini', label: 'GPT-5 Mini', inputModalities: ['text', 'image', 'pdf'] },
        { id: 'gpt-4o-mini', label: 'GPT-4o Mini', inputModalities: ['text', 'image'] },
      ],
    },
    {
      id: 'anthropic',
      label: 'Anthropic',
      defaultModel: 'claude-sonnet-4-6',
      models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', inputModalities: ['text', 'image', 'pdf'] }],
    },
  ],
  resolvedDefault: {
    providerId: 'openai',
    modelId: 'gpt-4o-mini',
    source: 'tenant_override',
  },
  attachmentLimits: {
    defaults: {
      maxCount: 5,
      maxImageBytes: 10 * 1024 * 1024,
      maxPdfBytes: 25 * 1024 * 1024,
      maxTextBytes: 512 * 1024,
      maxTextChars: 100_000,
      maxTotalBytes: 30 * 1024 * 1024,
    },
    ceilings: {
      maxCount: 20,
      maxImageBytes: 25 * 1024 * 1024,
      maxPdfBytes: 50 * 1024 * 1024,
      maxTextBytes: 2 * 1024 * 1024,
      maxTextChars: 500_000,
      maxTotalBytes: 100 * 1024 * 1024,
    },
  },
}

describe('ModelInspector provider/model defaults and reasoning effort', () => {
  it.each([
    { temperature: '0.25', valid: true },
    { temperature: '0', valid: true },
    { temperature: '2', valid: true },
    { temperature: '-0.01', valid: false },
    { temperature: '2.01', valid: false },
  ])('allows fractional temperatures while preserving bounds: $temperature', ({ temperature, valid }) => {
    renderWithProviders(
      <form data-testid="model-settings-form">
        <ModelInspector
          form={{ ...initialCreateForm(), temperature }}
          catalog={baseCatalog}
          fieldErrors={{}}
          disabled={false}
          onChange={jest.fn()}
        />
      </form>,
      { dict },
    )

    const input = screen.getByLabelText(dict['agent_orchestrator.authoring.fields.temperature']) as HTMLInputElement
    expect(input.validity.stepMismatch).toBe(false)
    expect(input.checkValidity()).toBe(valid)
    expect((screen.getByTestId('model-settings-form') as HTMLFormElement).checkValidity()).toBe(valid)
  })

  it('allows API-valid fractional topP, presencePenalty, and frequencyPenalty values in Advanced model parameters', () => {
    renderWithProviders(
      <form data-testid="advanced-model-form">
        <ModelInspector
          form={{
            ...initialCreateForm(),
            topP: '0.92',
            presencePenalty: '0.25',
            frequencyPenalty: '-0.35',
          }}
          catalog={baseCatalog}
          fieldErrors={{}}
          disabled={false}
          onChange={jest.fn()}
        />
      </form>,
      { dict },
    )

    fireEvent.click(screen.getByRole('button', { name: dict['agent_orchestrator.authoring.model.advancedToggle'] }))

    const topP = screen.getByLabelText(dict['agent_orchestrator.authoring.fields.topP']) as HTMLInputElement
    const presence = screen.getByLabelText(dict['agent_orchestrator.authoring.fields.presencePenalty']) as HTMLInputElement
    const frequency = screen.getByLabelText(dict['agent_orchestrator.authoring.fields.frequencyPenalty']) as HTMLInputElement

    expect(topP.validity.stepMismatch).toBe(false)
    expect(presence.validity.stepMismatch).toBe(false)
    expect(frequency.validity.stepMismatch).toBe(false)
    expect((screen.getByTestId('advanced-model-form') as HTMLFormElement).checkValidity()).toBe(true)
  })

  it('uses neutral default labels and displays resolvedDefault when provider is unset', () => {
    renderWithProviders(
      <ModelInspector
        form={initialCreateForm()}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.getByTestId('provider-select').textContent).toContain('Use default provider')
    expect(screen.getByTestId('model-resolved-default').textContent).toBe(
      'Currently resolves to: openai / gpt-4o-mini',
    )
  })

  it('omits the resolved default helper when provider is unset and catalog.resolvedDefault is null', () => {
    renderWithProviders(
      <ModelInspector
        form={initialCreateForm()}
        catalog={{ ...baseCatalog, resolvedDefault: null }}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.queryByTestId('model-resolved-default')).toBeNull()
  })

  it('shows the selected provider default model when provider is chosen and model is unset', () => {
    renderWithProviders(
      <ModelInspector
        form={{ ...initialCreateForm(), defaultProvider: 'anthropic', defaultModel: null }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.getByTestId('model-option-claude-sonnet-4-6')).toBeTruthy()
    expect(screen.getByTestId('model-resolved-default').textContent).toBe(
      'Currently resolves to: anthropic / claude-sonnet-4-6',
    )
  })

  it('hides the resolved default helper when both provider and model are explicitly set', () => {
    renderWithProviders(
      <ModelInspector
        form={{ ...initialCreateForm(), defaultProvider: 'openai', defaultModel: 'gpt-4o-mini' }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.queryByTestId('model-resolved-default')).toBeNull()
  })

  it('preserves and flags a saved defaultProvider that is no longer configured in catalog.providers', () => {
    const onChange = jest.fn()
    renderWithProviders(
      <ModelInspector
        form={{
          ...initialCreateForm(),
          defaultProvider: 'deepinfra',
          defaultModel: 'meta-llama/Llama-3.3-70B-Instruct',
        }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={onChange}
      />,
      { dict },
    )

    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByTestId('provider-select').textContent).toContain('deepinfra (not configured)')
    expect(screen.getByTestId('model-provider-unconfigured-notice').textContent).toContain(
      'Saved provider "deepinfra" is not currently configured.',
    )
    expect(screen.queryByTestId('model-resolved-default')).toBeNull()
  })

  it('preserves and flags a saved defaultModel that is no longer in the provider allowlist', () => {
    const onChange = jest.fn()
    renderWithProviders(
      <ModelInspector
        form={{ ...initialCreateForm(), defaultProvider: 'openai', defaultModel: 'gpt-4-legacy' }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={onChange}
      />,
      { dict },
    )

    expect(onChange).not.toHaveBeenCalled()
    expect(screen.queryByTestId('model-provider-unconfigured-notice')).toBeNull()
    expect(screen.getByText('Saved model "gpt-4-legacy" is not in the current allowlist.')).toBeTruthy()
  })

  it('moves reasoning effort selection with the keyboard', async () => {
    const onChange = jest.fn()
    renderWithProviders(
      <ModelInspector
        form={initialCreateForm()}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={onChange}
      />,
      { dict },
    )

    const defaultOption = screen.getByTestId('reasoning-effort-default')
    defaultOption.focus()
    fireEvent.keyDown(defaultOption, { key: 'ArrowRight' })
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('reasoningEffort', 'none'))
  })

  it('updates reasoningEffort when selecting segmented options', () => {
    const onChange = jest.fn()
    renderWithProviders(
      <ModelInspector
        form={initialCreateForm()}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={onChange}
      />,
      { dict },
    )

    fireEvent.click(screen.getByTestId('reasoning-effort-high'))
    expect(onChange).toHaveBeenCalledWith('reasoningEffort', 'high')
  })
})

describe('SkillsInspector, OutputAndActionsInspector, and AttachmentsInspector', () => {
  it('surfaces unavailable saved skills and allowedActions as removable warning tags', () => {
    const onChange = jest.fn()
    const onAllowedActionsChange = jest.fn()
    const form = {
      ...initialCreateForm(),
      resultKind: 'proposal' as const,
      skills: ['removed.skill'],
      allowedActions: ['removed.action'],
    }
    renderWithProviders(
      <>
        <SkillsInspector form={form} catalogSkills={[]} disabled={false} onChange={onChange} />
        <OutputAndActionsInspector
          form={form}
          catalogActions={[]}
          disabled={false}
          onActionScopeModeChange={jest.fn()}
          onAllowedActionsChange={onAllowedActionsChange}
          onOutcomeSchemaChange={jest.fn()}
          onOutcomeJsonTextChange={jest.fn()}
          pendingVisualFields={null}
          onPendingVisualFieldsChange={jest.fn()}
        />
      </>,
      { dict },
    )

    expect(screen.getByTestId('missing-skills-list').textContent).toContain('removed.skill')
    expect(screen.getByTestId('missing-allowed-actions-list').textContent).toContain('removed.action')
    fireEvent.click(screen.getByRole('button', { name: 'Remove unavailable skill removed.skill' }))
    expect(onChange).toHaveBeenCalledWith('skills', [])
    fireEvent.click(screen.getByRole('button', { name: 'Remove unavailable action removed.action' }))
    expect(onAllowedActionsChange).toHaveBeenCalledWith([])
  })

  it.each([
    { available: 1, selected: [], label: '0 of 1 selected' },
    { available: 1, selected: ['skill.0', 'removed.skill'], label: '1 of 1 selected' },
    { available: 25, selected: ['skill.0'], label: '1 of 25 selected (max 20)' },
  ])('counts selected skills against the catalog: $label', ({ available, selected, label }) => {
    const catalogSkills = Array.from({ length: available }, (_, index) => ({
      id: `skill.${index}`,
      label: `Skill ${index}`,
      description: '',
      tools: [],
    }))
    renderWithProviders(
      <SkillsInspector
        form={{ ...initialCreateForm(), skills: selected }}
        catalogSkills={catalogSkills}
        disabled={false}
        onChange={jest.fn()}
      />,
      { dict },
    )
    expect(screen.getByTestId('skills-selected-count').textContent).toBe(label)
  })

  it.each([
    { available: 1, selected: [], expected: { count: 0, available: 1 } },
    { available: 1, selected: ['item.0', 'item.0', 'removed.item'], expected: { count: 1, available: 1 } },
    { available: 25, selected: ['item.0'], expected: { count: 1, available: 20 } },
    { available: 0, selected: ['removed.item'], expected: { count: 0, available: 0 } },
  ])('caps ring tile counts at the catalog size: $expected', ({ available, selected, expected }) => {
    const catalogItems = Array.from({ length: available }, (_, index) => ({ id: `item.${index}` }))
    expect(countAvailableSelection(selected, catalogItems, 20)).toEqual(expected)
  })

  it('warns when selected attachment media types exceed the resolved model inputModalities', () => {
    renderWithProviders(
      <AttachmentsInspector
        form={{
          ...initialCreateForm(),
          defaultProvider: 'openai',
          defaultModel: 'gpt-4o-mini',
          acceptedMediaTypes: ['pdf'],
        }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.getByTestId('attachments-modality-warning').textContent).toContain('pdf')
  })

  it('warns about saved attachment limits above the deployment limit without blocking form submission for valid values', () => {
    const limits = baseCatalog.attachmentLimits!
    renderWithProviders(
      <form data-testid="attachments-form">
        <AttachmentsInspector
          form={{
            ...initialCreateForm(),
            acceptedMediaTypes: ['image', 'pdf', 'file'],
            attachmentMaxImageMb: '6',
            attachmentMaxPdfMb: '0.0009766',
            attachmentMaxTextKb: '0.5',
          }}
          catalog={{
            ...baseCatalog,
            attachmentLimits: {
              ...limits,
              defaults: { ...limits.defaults, maxCount: 4, maxImageBytes: 5.5 * 1024 * 1024 },
            },
          }}
          fieldErrors={{}}
          disabled={false}
          onChange={jest.fn()}
        />
      </form>,
      { dict },
    )

    const image = screen.getByLabelText('Max image MB (≤ 5.5)') as HTMLInputElement
    const pdf = screen.getByLabelText('Max PDF MB (≤ 25)') as HTMLInputElement
    const textKb = screen.getByLabelText('Max text KB (≤ 512)') as HTMLInputElement
    expect(image.validity.valid).toBe(true)
    expect(pdf.validity.valid).toBe(true)
    expect(textKb.validity.valid).toBe(true)
    expect((screen.getByTestId('attachments-form') as HTMLFormElement).checkValidity()).toBe(true)
    const warnings = screen.getAllByTestId('attachment-limit-warning')
    expect(warnings).toHaveLength(1)
    expect(warnings[0].textContent).toContain('(5.5)')
  })

  it('filters read-only tools inline by search query, toggles manual tools, allows removing overlapping manual tools, and keeps skill-inherited tools read-only', () => {
    const onChange = jest.fn()
    const catalogTools = [
      {
        id: 'customers.get_deal',
        moduleId: 'customers',
        label: 'Get Deal',
        description: 'Reads a customer deal',
        requiredFeatures: ['customers.deals.view'],
        estimatedTokens: 120,
      },
      {
        id: 'sales.get_order',
        moduleId: 'sales',
        label: 'Get Order',
        description: 'Reads a sales order',
        requiredFeatures: ['sales.orders.view'],
        estimatedTokens: 90,
      },
    ]

    const { rerender } = renderWithProviders(
      <ToolsInspector
        form={{ ...initialCreateForm(), tools: [] }}
        catalogTools={catalogTools}
        inheritedTools={new Set(['sales.get_order'])}
        disabled={false}
        onChange={onChange}
      />,
      { dict },
    )

    expect(screen.queryByTestId('browse-tools-button')).toBeNull()
    expect(screen.getByTestId('selected-tools-list').textContent).toContain('sales.get_order')
    expect(screen.queryByRole('button', { name: 'Remove tool sales.get_order' })).toBeNull()

    const checkboxesBeforeFilter = screen.getByTestId('tools-catalog-list').querySelectorAll('[role="checkbox"]')
    const inheritedCheckbox = checkboxesBeforeFilter[1] as HTMLElement
    expect(inheritedCheckbox.getAttribute('aria-checked')).toBe('true')
    expect(inheritedCheckbox.hasAttribute('disabled')).toBe(true)
    fireEvent.click(inheritedCheckbox)
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Find a tool'), { target: { value: 'deal' } })
    const list = screen.getByTestId('tools-catalog-list')
    expect(list.textContent).toContain('customers.get_deal')
    expect(list.textContent).not.toContain('sales.get_order')

    fireEvent.click(list.querySelector('[role="checkbox"]') as HTMLElement)
    expect(onChange).toHaveBeenCalledWith('tools', ['customers.get_deal'])

    // Manual tool overlapping with a skill-inherited tool must still be removable via its chip button
    onChange.mockClear()
    rerender(
      <ToolsInspector
        form={{ ...initialCreateForm(), tools: ['sales.get_order', 'customers.get_deal'] }}
        catalogTools={catalogTools}
        inheritedTools={new Set(['sales.get_order'])}
        disabled={false}
        onChange={onChange}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Remove tool sales.get_order' }))
    expect(onChange).toHaveBeenCalledWith('tools', ['customers.get_deal'])
  })

  it('warns in ToolsInspector when own or inherited tools combine private data with web access', () => {
    const renderTools = (tools: string[], inherited: string[]) => (
      <ToolsInspector
        form={{ ...initialCreateForm(), tools }}
        catalogTools={[]}
        inheritedTools={new Set(inherited)}
        disabled={false}
        onChange={jest.fn()}
      />
    )
    const { rerender } = renderWithProviders(renderTools(['agent_orchestrator.web_search', 'agent_orchestrator.web_fetch'], []), { dict })
    expect(screen.queryByTestId('tools-private-data-web-warning')).toBeNull()

    rerender(renderTools(['customers.get_deal'], []))
    expect(screen.queryByTestId('tools-private-data-web-warning')).toBeNull()

    rerender(renderTools(['customers.get_deal', 'agent_orchestrator.web_fetch'], []))
    expect(screen.getByTestId('tools-private-data-web-warning').textContent).toContain(
      dict['agent_orchestrator.authoring.tools.webWithPrivateDataTitle'],
    )

    rerender(renderTools(['agent_orchestrator.web_search'], ['sales.get_order']))
    expect(screen.getByTestId('tools-private-data-web-warning')).toBeTruthy()
  })

  it('manages required permissions in AccessInspector with locked base permission, 20-permission cap, and deduplicated tool permissions', () => {
    const onChange = jest.fn()
    const availableFeatures = [
      { id: 'agent_orchestrator.agents.run', title: 'Run agents', module: 'agent_orchestrator' },
      { id: 'customers.deals.view', title: 'View deals', module: 'customers' },
      { id: 'sales.orders.view', title: 'View orders', module: 'sales' },
    ]
    const catalogTools = [
      {
        id: 'customers.get_deal',
        moduleId: 'customers',
        label: 'Get Deal',
        description: 'Reads a customer deal',
        requiredFeatures: ['customers.deals.view', 'shared.read'],
        estimatedTokens: 100,
      },
      {
        id: 'sales.get_order',
        moduleId: 'sales',
        label: 'Get Order',
        description: 'Reads a sales order',
        requiredFeatures: ['sales.orders.view', 'shared.read'],
        estimatedTokens: 90,
      },
    ]

    const { rerender } = renderWithProviders(
      <AccessInspector
        form={{
          ...initialCreateForm(),
          tools: ['customers.get_deal'],
          requiredFeaturesText: 'agent_orchestrator.agents.run, customers.deals.view',
        }}
        availableFeatures={availableFeatures}
        catalogTools={catalogTools}
        inheritedTools={new Set(['sales.get_order'])}
        fieldErrors={{}}
        disabled={false}
        onChange={onChange}
      />,
      { dict },
    )

    // Base permission is locked without a remove button; extra feature has one
    expect(screen.getByTestId('selected-required-features').textContent).toContain('agent_orchestrator.agents.run')
    expect(screen.queryByRole('button', { name: 'Remove permission agent_orchestrator.agents.run' })).toBeNull()

    // Search by title and add a permission
    fireEvent.change(screen.getByPlaceholderText('Search your permissions…'), { target: { value: 'orders' } })
    fireEvent.click(screen.getByRole('button', { name: /sales\.orders\.view/i }))
    expect(onChange).toHaveBeenCalledWith(
      'requiredFeaturesText',
      'agent_orchestrator.agents.run, customers.deals.view, sales.orders.view',
    )

    // Remove an extra permission
    onChange.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Remove permission customers.deals.view' }))
    expect(onChange).toHaveBeenCalledWith('requiredFeaturesText', 'agent_orchestrator.agents.run')

    // Tool permissions are deduplicated and sorted across manual and inherited tools
    const inspectorText = screen.getByTestId('inspector-access').textContent ?? ''
    expect(inspectorText).toContain('customers.deals.view')
    expect(inspectorText).toContain('sales.orders.view')
    expect(inspectorText.match(/shared\.read/g)).toHaveLength(1)

    // At 20 selected features, search and add buttons are disabled
    const twentyExtras = Array.from({ length: 19 }, (_, idx) => `custom.perm.${idx}`).join(', ')
    rerender(
      <AccessInspector
        form={{
          ...initialCreateForm(),
          requiredFeaturesText: `agent_orchestrator.agents.run, ${twentyExtras}`,
        }}
        availableFeatures={availableFeatures}
        catalogTools={catalogTools}
        inheritedTools={new Set()}
        fieldErrors={{}}
        disabled={false}
        onChange={onChange}
      />,
    )
    expect((screen.getByPlaceholderText('Search your permissions…') as HTMLInputElement).disabled).toBe(true)
  })

  it('supports Action scope toggle (Only selected default with Select/Deselect all vs All workflow actions)', () => {
    const onScopeChange = jest.fn()
    const onAllowedChange = jest.fn()
    const actions = [
      { id: 'SEND_EMAIL', kind: 'activity' as const, label: 'Send email', risk: 'low' as const },
      { id: 'sales.orders.update_status', kind: 'command' as const, label: 'Update order', risk: 'medium' as const },
    ]
    const baseProposalForm = {
      ...initialCreateForm(),
      resultKind: 'proposal' as const,
      actionScopeMode: 'selected' as const,
      allowedActions: [] as string[],
    }

    const { rerender } = renderWithProviders(
      <OutputAndActionsInspector
        form={baseProposalForm}
        catalogActions={actions}
        disabled={false}
        onActionScopeModeChange={onScopeChange}
        onAllowedActionsChange={onAllowedChange}
        onOutcomeSchemaChange={jest.fn()}
        onOutcomeJsonTextChange={jest.fn()}
        pendingVisualFields={null}
        onPendingVisualFieldsChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.getByTestId('allowed-actions-empty-error')).toBeTruthy()
    const toggleAllBtn = screen.getByTestId('allowed-actions-toggle-all')
    expect(toggleAllBtn.textContent).toBe('Select all')
    fireEvent.click(toggleAllBtn)
    expect(onAllowedChange).toHaveBeenCalledWith(['SEND_EMAIL', 'sales.orders.update_status'])

    fireEvent.click(screen.getByTestId('action-scope-all'))
    expect(onScopeChange).toHaveBeenCalledWith('all')

    rerender(
      <OutputAndActionsInspector
        form={{ ...baseProposalForm, allowedActions: ['SEND_EMAIL'] }}
        catalogActions={actions}
        disabled={false}
        onActionScopeModeChange={onScopeChange}
        onAllowedActionsChange={onAllowedChange}
        onOutcomeSchemaChange={jest.fn()}
        onOutcomeJsonTextChange={jest.fn()}
        pendingVisualFields={null}
        onPendingVisualFieldsChange={jest.fn()}
      />,
    )
    expect(screen.getByTestId('allowed-actions-toggle-all').textContent).toBe('Deselect all')
    fireEvent.click(screen.getByTestId('allowed-actions-toggle-all'))
    expect(onAllowedChange).toHaveBeenLastCalledWith([])

    rerender(
      <OutputAndActionsInspector
        form={{ ...baseProposalForm, actionScopeMode: 'all', allowedActions: [] }}
        catalogActions={actions}
        disabled={false}
        onActionScopeModeChange={onScopeChange}
        onAllowedActionsChange={onAllowedChange}
        onOutcomeSchemaChange={jest.fn()}
        onOutcomeJsonTextChange={jest.fn()}
        pendingVisualFields={null}
        onPendingVisualFieldsChange={jest.fn()}
      />,
    )
    expect(screen.getByTestId('allowed-actions-all-notice')).toBeTruthy()
    expect(screen.queryByTestId('allowed-actions-list')).toBeNull()
  })
})
