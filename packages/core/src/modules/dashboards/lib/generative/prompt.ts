import { buildUserPrompt } from '@json-render/core'
import type { ComposerWidget } from '../compose'
import { GENERATIVE_LIMITS, generativeCatalog, type GenerativeSpec } from './catalog'
import type { GenerativeEntityCatalog } from './validate'

export type GenerativeWidgetSummary = { id: string; title: string; answers: string[]; whenToUse: string | null }

export function toGenerativeWidgetSummary(widget: ComposerWidget): GenerativeWidgetSummary {
  return {
    id: widget.id,
    title: widget.title,
    answers: widget.intent?.answers ?? (widget.description ? [widget.description] : []),
    whenToUse: widget.intent?.whenToUse ?? null,
  }
}

export type GenerativePromptInput = {
  entities: GenerativeEntityCatalog
  widgets: GenerativeWidgetSummary[]
  locale: string
}

/**
 * System prompt for the canvas generator: the catalog's own JSONL/patch contract plus the data
 * the model may bind to (analytics entities and fields, embeddable widgets) and the house rules.
 */
export function buildGenerativeSystemPrompt(input: GenerativePromptInput): string {
  const entities = input.entities.map((entity) => ({
    entityType: entity.entityType,
    fields: entity.fields.map((field) => ({ field: field.field, kind: field.kind, groupable: field.groupable, aggregates: field.aggregates })),
  }))
  return generativeCatalog.prompt({
    mode: 'standalone',
    system: 'You assemble a live business dashboard for an operator from their request, using only the blocks below. Blocks bind to real data through queries; never invent numbers.',
    customRules: [
      `ANALYTICS CATALOG (the only entityType and field values a query may use): ${JSON.stringify(entities)}`,
      `EMBEDDABLE WIDGETS (the only widgetId values for Widget): ${JSON.stringify(input.widgets)}`,
      `Keep the canvas focused: at most ${GENERATIVE_LIMITS.maxMetrics} Metric tiles and ${GENERATIVE_LIMITS.maxElements} blocks in total. Start with what the request asks for, then one or two supporting blocks.`,
      'Put Metric tiles inside a Grid with 3 or 4 columns and charts inside a Grid with 2 columns; use Section only when there are two or more themes.',
      'Metric and Target queries never group. Chart, Table, Funnel, Leader, Breakdown and StatusStrip queries always group; a line chart groups by a timestamp field with a granularity.',
      'Pick the block by the question: a single number -> Metric; a number against a plan or goal -> Target (only when the request states the target figure); stages or statuses in order -> Funnel for conversion, StatusStrip for a quick count row; "which one leads" -> Leader; composition across many groups -> Breakdown (five or more groups) or a donut Chart (two to four); a ranking with values -> Table or a bar Chart.',
      'Prefer a Widget when a ready-made widget answers part of the request (queues, pipelines, record lists) instead of rebuilding it from queries.',
      'Omit dateRangePreset unless the request names a period; the dashboard date range applies otherwise.',
      `Write every title, description and Text body in the language with code "${input.locale}".`,
    ],
  })
}

export function buildGenerativeUserPrompt(goal: string, currentSpec: GenerativeSpec | null): string {
  return buildUserPrompt({ prompt: goal, currentSpec: currentSpec && currentSpec.root ? currentSpec : null })
}
