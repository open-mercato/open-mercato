/**
 * `customers.get_settings` (Phase 1 WS-C, Step 3.9).
 *
 * Aggregates the four settings surfaces the spec calls out: pipelines,
 * pipeline stages, dictionaries, and address-format settings. All reads are
 * tenant + organization scoped through the existing encryption helpers.
 */
import type { FilterQuery } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { isInAiToolScope, resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CustomerDictionaryEntry,
  CustomerPipeline,
  CustomerPipelineStage,
  CustomerSettings,
} from '../data/entities'
import { resolveEm } from './_shared'
import type { CustomersAiToolDefinition } from './types'

const getSettingsInput = z.object({}).passthrough()

const listPipelineStagesInput = z.object({
  pipelineId: z.string().uuid().optional().describe('Optional pipeline id to restrict returned stages.'),
}).passthrough()

const getSettingsTool: CustomersAiToolDefinition = {
  name: 'customers.get_settings',
  displayName: 'Get customers module settings',
  description:
    'Return the customers module settings for the caller scope: pipelines, pipeline stages, dictionaries (grouped by kind), and address format.',
  inputSchema: getSettingsInput,
  requiredFeatures: ['customers.settings.manage'],
  tags: ['read', 'customers'],
  handler: async (_rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const { tenantId, organizationId, where } = scope
    if (scope.denyAll) return { pipelines: [], pipelineStages: [], dictionaries: {}, addressFormat: 'line_first' }
    const em = resolveEm(ctx)
    const [pipelines, stages, dictionaryEntries, settings] = await Promise.all([
      findWithDecryption<CustomerPipeline>(
        em,
        CustomerPipeline,
        where,
        { orderBy: { createdAt: 'asc' } },
        scope,
      ),
      findWithDecryption<CustomerPipelineStage>(
        em,
        CustomerPipelineStage,
        where,
        { orderBy: { pipelineId: 'asc', order: 'asc' } },
        scope,
      ),
      findWithDecryption<CustomerDictionaryEntry>(
        em,
        CustomerDictionaryEntry,
        where,
        { orderBy: { kind: 'asc', label: 'asc' } },
        scope,
      ),
      organizationId
        ? findOneWithDecryption<CustomerSettings>(
            em,
            CustomerSettings,
            { tenantId, organizationId },
            undefined,
            scope,
          )
        : null,
    ])
    const pipelineRows = pipelines.filter((row) => isInAiToolScope(row, scope))
    const stageRows = stages.filter((row) => isInAiToolScope(row, scope))
    const dictionaryRows = dictionaryEntries.filter((row) => isInAiToolScope(row, scope))
    const dictionaries: Record<string, Array<{
      id: string
      value: string
      label: string
      normalizedValue: string
      color: string | null
      icon: string | null
    }>> = {}
    for (const row of dictionaryRows) {
      const bucket = dictionaries[row.kind] ?? (dictionaries[row.kind] = [])
      bucket.push({
        id: row.id,
        value: row.value,
        label: row.label,
        normalizedValue: row.normalizedValue,
        color: row.color ?? null,
        icon: row.icon ?? null,
      })
    }
    return {
      pipelines: pipelineRows.map((row) => ({
        id: row.id,
        name: row.name,
        isDefault: !!row.isDefault,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      })),
      pipelineStages: stageRows.map((row) => ({
        id: row.id,
        pipelineId: row.pipelineId,
        label: row.label,
        order: row.order,
        organizationId: row.organizationId ?? null,
        tenantId: row.tenantId ?? null,
      })),
      dictionaries,
      addressFormat: settings?.addressFormat ?? 'line_first',
    }
  },
}

const listPipelineStagesTool: CustomersAiToolDefinition = {
  name: 'customers.list_pipeline_stages',
  displayName: 'List customer pipeline stages',
  description:
    'Return customer deal pipelines and their pipeline stages, including stage ids. Use this before moving a deal to a named pipeline stage.',
  inputSchema: listPipelineStagesInput,
  requiredFeatures: ['customers.pipelines.view'],
  tags: ['read', 'customers', 'pipelines'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listPipelineStagesInput.parse(rawInput)
    if (scope.denyAll) return { pipelines: [], pipelineStages: [] }
    const em = resolveEm(ctx)
    const stageWhere: FilterQuery<CustomerPipelineStage> = {
      ...scope.where,
      ...(input.pipelineId ? { pipelineId: input.pipelineId } : {}),
    }
    const [pipelines, stages] = await Promise.all([
      findWithDecryption<CustomerPipeline>(
        em,
        CustomerPipeline,
        scope.where,
        { orderBy: { createdAt: 'asc' } },
        scope,
      ),
      findWithDecryption<CustomerPipelineStage>(
        em,
        CustomerPipelineStage,
        stageWhere,
        { orderBy: { pipelineId: 'asc', order: 'asc' } },
        scope,
      ),
    ])
    return {
      pipelines: pipelines
        .filter((row) => isInAiToolScope(row, scope))
        .map((row) => ({
          id: row.id,
          name: row.name,
          isDefault: !!row.isDefault,
          organizationId: row.organizationId ?? null,
          tenantId: row.tenantId ?? null,
        })),
      pipelineStages: stages
        .filter((row) => isInAiToolScope(row, scope))
        .map((row) => ({
          id: row.id,
          pipelineId: row.pipelineId,
          label: row.label,
          order: row.order,
          organizationId: row.organizationId ?? null,
          tenantId: row.tenantId ?? null,
        })),
    }
  },
}

export const settingsAiTools: CustomersAiToolDefinition[] = [getSettingsTool, listPipelineStagesTool]

export default settingsAiTools
