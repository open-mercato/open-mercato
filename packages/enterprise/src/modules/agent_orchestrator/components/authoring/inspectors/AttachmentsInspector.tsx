"use client"

import * as React from 'react'
import type { AiAgentAcceptedMediaType } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { resolveEffectiveModelItem } from '../orbTokenEstimate'
import type { AgentDefinitionFormState, AuthoringCatalogDto } from '../types'

const BYTES_PER_MIB = 1024 * 1024
const BYTES_PER_KIB = 1024

type AttachmentsInspectorProps = {
  form: AgentDefinitionFormState
  catalog: AuthoringCatalogDto
  fieldErrors: Record<string, string[]>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
}

export function AttachmentsInspector({
  form,
  catalog,
  fieldErrors,
  disabled,
  onChange,
}: AttachmentsInspectorProps) {
  const t = useT()

  const resolvedModel = React.useMemo(() => resolveEffectiveModelItem(form, catalog), [form, catalog])
  const missingModalities = React.useMemo(() => {
    const modalities = resolvedModel.item?.inputModalities
    if (!modalities || modalities.length === 0) return []
    const miss: string[] = []
    if (form.acceptedMediaTypes.includes('image') && !modalities.includes('image')) miss.push('image')
    if (form.acceptedMediaTypes.includes('pdf') && !modalities.includes('pdf')) miss.push('pdf')
    return miss
  }, [form.acceptedMediaTypes, resolvedModel.item])

  const defaults = catalog.attachmentLimits?.defaults
  const ceilings = catalog.attachmentLimits?.ceilings

  const mediaOptions: Array<{ id: AiAgentAcceptedMediaType; title: string; description: string }> = [
    {
      id: 'image',
      title: t('agent_orchestrator.authoring.attachments.imageTitle', 'Images (image)'),
      description: t(
        'agent_orchestrator.authoring.attachments.imageDesc',
        'PNG, JPEG, WEBP, GIF delivered natively to vision-capable models.',
      ),
    },
    {
      id: 'pdf',
      title: t('agent_orchestrator.authoring.attachments.pdfTitle', 'PDF documents (pdf)'),
      description: t(
        'agent_orchestrator.authoring.attachments.pdfDesc',
        'Native PDF file parts on PDF-capable providers (Anthropic, OpenAI, Azure, Google).',
      ),
    },
    {
      id: 'file',
      title: t('agent_orchestrator.authoring.attachments.fileTitle', 'UTF-8 text files (file)'),
      description: t(
        'agent_orchestrator.authoring.attachments.fileDesc',
        'TXT, MD, CSV, JSON, YAML, XML wrapped in untrusted attachment boundaries.',
      ),
    },
  ]

  const toggleMedia = (mediaType: AiAgentAcceptedMediaType) => {
    const exists = form.acceptedMediaTypes.includes(mediaType)
    const next = exists
      ? form.acceptedMediaTypes.filter((m) => m !== mediaType)
      : [...form.acceptedMediaTypes, mediaType]
    onChange('acceptedMediaTypes', next)
  }

  const hasEnabledMedia = form.acceptedMediaTypes.length > 0
  const errText = fieldErrors.acceptedMediaTypes?.[0] ?? fieldErrors.attachmentLimits?.[0] ?? null

  return (
    <div className="space-y-4" data-testid="inspector-attachments">
      {missingModalities.length > 0 ? (
        <Alert status="warning" data-testid="attachments-modality-warning">
          <AlertTitle>
            {t('agent_orchestrator.authoring.attachments.modalityWarningTitle', 'Model modality mismatch')}
          </AlertTitle>
          <AlertDescription>
            {t(
              'agent_orchestrator.authoring.attachments.modalityWarningDesc',
              'The currently selected model ({model}) does not advertise support for: {missing}. Runs with those attachments will fail with 422.',
              {
                model: resolvedModel.item?.label ?? resolvedModel.modelId ?? 'default',
                missing: missingModalities.join(', '),
              },
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-2">
        {mediaOptions.map((option) => {
          const checked = form.acceptedMediaTypes.includes(option.id)
          return (
            <label
              key={option.id}
              className={cn(
                'flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors',
                checked
                  ? 'border-accent-indigo bg-accent-indigo/5'
                  : 'border-border bg-card hover:border-accent-indigo/50',
              )}
            >
              <Checkbox
                checked={checked}
                disabled={disabled}
                onCheckedChange={() => toggleMedia(option.id)}
                className="mt-0.5"
                data-testid={`attachment-media-${option.id}`}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">{option.title}</span>
                <span className="block text-xs text-muted-foreground">{option.description}</span>
              </span>
            </label>
          )
        })}
      </div>

      {errText ? <p className="text-xs text-status-error-text">{errText}</p> : null}

      {hasEnabledMedia ? (
        <div className="space-y-3 border-t border-border pt-3">
          <div>
            <p className="text-xs font-medium text-foreground">
              {t('agent_orchestrator.authoring.attachments.limitsHeading', 'Per-agent limit narrowing (optional)')}
            </p>
            <p className="text-xs text-muted-foreground">
              {t(
                'agent_orchestrator.authoring.attachments.limitsHint',
                'Leave blank to use deployment defaults. Values can only narrow below deployment ceilings.',
              )}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <Label htmlFor="agent-att-max-count" className="text-xs">
                {t('agent_orchestrator.authoring.attachments.maxCount', 'Max files (≤ {max})', {
                  max: ceilings?.maxCount ?? 20,
                })}
              </Label>
              <Input
                id="agent-att-max-count"
                type="number"
                min={1}
                max={ceilings?.maxCount ?? 20}
                value={form.attachmentMaxCount}
                disabled={disabled}
                onChange={(e) => onChange('attachmentMaxCount', e.target.value)}
                placeholder={String(defaults?.maxCount ?? 5)}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="agent-att-max-total" className="text-xs">
                {t('agent_orchestrator.authoring.attachments.maxTotalMb', 'Max total MB (≤ {max})', {
                  max: Math.round((ceilings?.maxTotalBytes ?? 32 * BYTES_PER_MIB) / BYTES_PER_MIB),
                })}
              </Label>
              <Input
                id="agent-att-max-total"
                type="number"
                step="any"
                min={0.1}
                max={Math.round((ceilings?.maxTotalBytes ?? 32 * BYTES_PER_MIB) / BYTES_PER_MIB)}
                value={form.attachmentMaxTotalMb}
                disabled={disabled}
                onChange={(e) => onChange('attachmentMaxTotalMb', e.target.value)}
                placeholder={String(Math.round((defaults?.maxTotalBytes ?? 20 * BYTES_PER_MIB) / BYTES_PER_MIB))}
              />
            </div>

            {form.acceptedMediaTypes.includes('image') ? (
              <div className="space-y-1">
                <Label htmlFor="agent-att-max-image" className="text-xs">
                  {t('agent_orchestrator.authoring.attachments.maxImageMb', 'Max image MB (≤ {max})', {
                    max: Math.round((ceilings?.maxImageBytes ?? 20 * BYTES_PER_MIB) / BYTES_PER_MIB),
                  })}
                </Label>
                <Input
                  id="agent-att-max-image"
                  type="number"
                  step="any"
                  min={0.1}
                  max={Math.round((ceilings?.maxImageBytes ?? 20 * BYTES_PER_MIB) / BYTES_PER_MIB)}
                  value={form.attachmentMaxImageMb}
                  disabled={disabled}
                  onChange={(e) => onChange('attachmentMaxImageMb', e.target.value)}
                  placeholder={String(Math.round((defaults?.maxImageBytes ?? 5 * BYTES_PER_MIB) / BYTES_PER_MIB))}
                />
              </div>
            ) : null}

            {form.acceptedMediaTypes.includes('pdf') ? (
              <div className="space-y-1">
                <Label htmlFor="agent-att-max-pdf" className="text-xs">
                  {t('agent_orchestrator.authoring.attachments.maxPdfMb', 'Max PDF MB (≤ {max})', {
                    max: Math.round((ceilings?.maxPdfBytes ?? 25 * BYTES_PER_MIB) / BYTES_PER_MIB),
                  })}
                </Label>
                <Input
                  id="agent-att-max-pdf"
                  type="number"
                  step="any"
                  min={0.1}
                  max={Math.round((ceilings?.maxPdfBytes ?? 25 * BYTES_PER_MIB) / BYTES_PER_MIB)}
                  value={form.attachmentMaxPdfMb}
                  disabled={disabled}
                  onChange={(e) => onChange('attachmentMaxPdfMb', e.target.value)}
                  placeholder={String(Math.round((defaults?.maxPdfBytes ?? 10 * BYTES_PER_MIB) / BYTES_PER_MIB))}
                />
              </div>
            ) : null}

            {form.acceptedMediaTypes.includes('file') ? (
              <>
                <div className="space-y-1">
                  <Label htmlFor="agent-att-max-text-kb" className="text-xs">
                    {t('agent_orchestrator.authoring.attachments.maxTextKb', 'Max text KB (≤ {max})', {
                      max: Math.round((ceilings?.maxTextBytes ?? 2 * BYTES_PER_MIB) / BYTES_PER_KIB),
                    })}
                  </Label>
                  <Input
                    id="agent-att-max-text-kb"
                    type="number"
                    step="any"
                    min={1}
                    max={Math.round((ceilings?.maxTextBytes ?? 2 * BYTES_PER_MIB) / BYTES_PER_KIB)}
                    value={form.attachmentMaxTextKb}
                    disabled={disabled}
                    onChange={(e) => onChange('attachmentMaxTextKb', e.target.value)}
                    placeholder={String(Math.round((defaults?.maxTextBytes ?? 512 * BYTES_PER_KIB) / BYTES_PER_KIB))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="agent-att-max-text-chars" className="text-xs">
                    {t('agent_orchestrator.authoring.attachments.maxTextChars', 'Max text chars (≤ {max})', {
                      max: ceilings?.maxTextChars ?? 512_000,
                    })}
                  </Label>
                  <Input
                    id="agent-att-max-text-chars"
                    type="number"
                    min={1}
                    max={ceilings?.maxTextChars ?? 512_000}
                    value={form.attachmentMaxTextChars}
                    disabled={disabled}
                    onChange={(e) => onChange('attachmentMaxTextChars', e.target.value)}
                    placeholder={String(defaults?.maxTextChars ?? 128_000)}
                  />
                </div>
              </>
            ) : null}
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t(
            'agent_orchestrator.authoring.attachments.disabledHint',
            'When none are selected, runs passing __files attachments are rejected fail-closed.',
          )}
        </p>
      )}
    </div>
  )
}
