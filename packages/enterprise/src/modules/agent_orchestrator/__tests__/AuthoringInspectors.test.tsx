/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { ModelInspector } from '../components/authoring/inspectors/ModelInspector'
import { SkillsInspector } from '../components/authoring/inspectors/SkillsInspector'
import { OutputAndActionsInspector } from '../components/authoring/inspectors/OutputAndActionsInspector'
import { AttachmentsInspector } from '../components/authoring/inspectors/AttachmentsInspector'
import { ToolsInspector } from '../components/authoring/inspectors/ToolsInspector'
import { initialCreateForm, type AuthoringCatalogDto } from '../components/authoring/types'

const dict = en as Record<string, string>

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

  it('bounds attachment limits by the deployment limit and warns about saved values above it', () => {
    const limits = baseCatalog.attachmentLimits!
    renderWithProviders(
      <AttachmentsInspector
        form={{
          ...initialCreateForm(),
          acceptedMediaTypes: ['image', 'file'],
          attachmentMaxImageMb: '6',
          attachmentMaxTextKb: '512',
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
      />,
      { dict },
    )

    expect((screen.getByLabelText('Max files (≤ 4)') as HTMLInputElement).max).toBe('4')
    const image = screen.getByLabelText('Max image MB (≤ 5.5)') as HTMLInputElement
    expect(image.max).toBe('5.5')
    expect(image.validity.rangeOverflow).toBe(true)
    expect((screen.getByLabelText('Max text KB (≤ 512)') as HTMLInputElement).validity.valid).toBe(true)
    const warnings = screen.getAllByTestId('attachment-limit-warning')
    expect(warnings).toHaveLength(1)
    expect(warnings[0].textContent).toContain('(5.5)')
  })

  it('filters read-only tools inline by search query, toggles manual tools, and keeps skill-inherited tools read-only', () => {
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

    renderWithProviders(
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

    fireEvent.change(screen.getByLabelText('Find a tool'), { target: { value: 'deal' } })
    const list = screen.getByTestId('tools-catalog-list')
    expect(list.textContent).toContain('customers.get_deal')
    expect(list.textContent).not.toContain('sales.get_order')

    fireEvent.click(list.querySelector('[role="checkbox"]') as HTMLElement)
    expect(onChange).toHaveBeenCalledWith('tools', ['customers.get_deal'])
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
