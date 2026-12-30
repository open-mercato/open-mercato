/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { SkillsActionsModelSection } from '../components/authoring/SkillsActionsModelSection'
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
        { id: 'gpt-5-mini', label: 'GPT-5 Mini' },
        { id: 'gpt-4o-mini', label: 'GPT-4o Mini' },
      ],
    },
    {
      id: 'anthropic',
      label: 'Anthropic',
      defaultModel: 'claude-sonnet-4-6',
      models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }],
    },
  ],
  resolvedDefault: {
    providerId: 'openai',
    modelId: 'gpt-4o-mini',
    source: 'tenant_override',
  },
}

describe('SkillsActionsModelSection provider/model defaults', () => {
  it.each([
    { temperature: '0.25', valid: true },
    { temperature: '0', valid: true },
    { temperature: '2', valid: true },
    { temperature: '-0.01', valid: false },
    { temperature: '2.01', valid: false },
  ])('allows fractional temperatures while preserving bounds: $temperature', ({ temperature, valid }) => {
    renderWithProviders(
      <form data-testid="model-settings-form">
        <SkillsActionsModelSection
          form={{ ...initialCreateForm(), temperature }}
          catalog={baseCatalog}
          fieldErrors={{}}
          disabled={false}
          onChange={jest.fn()}
          onAllowedActionsChange={jest.fn()}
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
      <SkillsActionsModelSection
        form={initialCreateForm()}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
        onAllowedActionsChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.getByTestId('provider-select').textContent).toContain('Use default provider')
    expect(screen.getByTestId('model-select').textContent).toContain('Use default model')
    expect((screen.getByTestId('model-select') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('model-resolved-default').textContent).toBe(
      'Currently resolves to: openai / gpt-4o-mini',
    )
  })

  it('omits the resolved default helper when provider is unset and catalog.resolvedDefault is null', () => {
    renderWithProviders(
      <SkillsActionsModelSection
        form={initialCreateForm()}
        catalog={{ ...baseCatalog, resolvedDefault: null }}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
        onAllowedActionsChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.queryByTestId('model-resolved-default')).toBeNull()
  })

  it('shows the selected provider default model when provider is chosen and model is unset', () => {
    renderWithProviders(
      <SkillsActionsModelSection
        form={{ ...initialCreateForm(), defaultProvider: 'anthropic', defaultModel: null }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
        onAllowedActionsChange={jest.fn()}
      />,
      { dict },
    )

    expect((screen.getByTestId('model-select') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('model-select').textContent).toContain('Use default model')
    expect(screen.getByTestId('model-resolved-default').textContent).toBe(
      'Currently resolves to: anthropic / claude-sonnet-4-6',
    )
  })

  it('hides the resolved default helper when both provider and model are explicitly set', () => {
    renderWithProviders(
      <SkillsActionsModelSection
        form={{ ...initialCreateForm(), defaultProvider: 'openai', defaultModel: 'gpt-4o-mini' }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
        onAllowedActionsChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.queryByTestId('model-resolved-default')).toBeNull()
  })

  it('preserves and flags a saved defaultProvider that is no longer configured in catalog.providers', () => {
    const onChange = jest.fn()
    renderWithProviders(
      <SkillsActionsModelSection
        form={{
          ...initialCreateForm(),
          defaultProvider: 'deepinfra',
          defaultModel: 'meta-llama/Llama-3.3-70B-Instruct',
        }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={onChange}
        onAllowedActionsChange={jest.fn()}
      />,
      { dict },
    )

    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByTestId('provider-select').textContent).toContain('deepinfra (not configured)')
    expect(screen.getByTestId('model-select').textContent).toContain('meta-llama/Llama-3.3-70B-Instruct')
    expect((screen.getByTestId('model-select') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('model-provider-unconfigured-notice').textContent).toContain(
      'Saved provider "deepinfra" is not currently configured.',
    )
    expect(screen.queryByTestId('model-resolved-default')).toBeNull()
  })

  it('preserves a saved defaultModel on a configured provider even if no longer listed in default models', () => {
    renderWithProviders(
      <SkillsActionsModelSection
        form={{
          ...initialCreateForm(),
          defaultProvider: 'openai',
          defaultModel: 'gpt-4-legacy',
        }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={jest.fn()}
        onAllowedActionsChange={jest.fn()}
      />,
      { dict },
    )

    expect(screen.getByTestId('provider-select').textContent).toContain('OpenAI')
    expect((screen.getByTestId('model-select') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('model-select').textContent).toContain('gpt-4-legacy')
    expect(screen.queryByTestId('model-provider-unconfigured-notice')).toBeNull()
  })

  it('surfaces unavailable saved skills and allowedActions as removable warning tags even when catalog lists are empty', () => {
    const onChange = jest.fn()
    const onAllowedActionsChange = jest.fn()
    renderWithProviders(
      <SkillsActionsModelSection
        form={{
          ...initialCreateForm(),
          resultKind: 'proposal',
          skills: ['removed.skill'],
          allowedActions: ['removed.action'],
        }}
        catalog={baseCatalog}
        fieldErrors={{}}
        disabled={false}
        onChange={onChange}
        onAllowedActionsChange={onAllowedActionsChange}
      />,
      { dict },
    )

    expect(screen.getByTestId('missing-skills-list').textContent).toContain('removed.skill')
    expect(screen.getByTestId('missing-allowed-actions-list').textContent).toContain('removed.action')
    fireEvent.click(screen.getByRole('button', { name: 'Remove unavailable skill removed.skill' }))
    expect(onChange).toHaveBeenCalledWith('skills', [])
    fireEvent.click(screen.getByRole('button', { name: 'Remove unavailable action removed.action' }))
    expect(onAllowedActionsChange).toHaveBeenCalledWith([])
  })
})
