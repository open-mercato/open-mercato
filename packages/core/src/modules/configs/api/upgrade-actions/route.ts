import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getUpgradeActionsCompatibility } from '@open-mercato/shared/modules/upgrade-actions-compatibility'
import { appVersion } from '@open-mercato/shared/lib/version'
import { configsTag, configErrorSchema } from '../openapi'
import {
  upgradeActionsListResponseSchema,
  executeUpgradeActionRequestSchema,
  executeUpgradeActionResponseSchema,
} from '../../lib/upgrade-actions-contract'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['configs.manage'] },
  POST: { requireAuth: true, requireFeatures: ['configs.manage'] },
} as const

/** @deprecated Use /api/upgrade_actions/actions when upgrade_actions is enabled. */
export async function GET(req: Request): Promise<Response> {
  const runtime = getUpgradeActionsCompatibility()
  return runtime ? runtime.get(req) : Response.json({ version: appVersion, actions: [] })
}

/** @deprecated Use /api/upgrade_actions/actions when upgrade_actions is enabled. */
export async function POST(req: Request): Promise<Response> {
  const runtime = getUpgradeActionsCompatibility()
  return runtime ? runtime.post(req) : Response.json({ error: 'Upgrade actions are disabled' }, { status: 403 })
}

export const openApi: OpenApiRouteDoc = {
  tag: configsTag,
  summary: 'Upgrade actions management',
  methods: {
    GET: {
      summary: 'List pending upgrade actions',
      deprecated: true,
      description: 'Returns a list of pending upgrade actions for the current version. These are one-time setup tasks that need to be executed after upgrading to a new version. Requires organization and tenant context.',
      responses: [
        { status: 200, description: 'List of pending upgrade actions', schema: upgradeActionsListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing organization or tenant context', schema: configErrorSchema },
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 500, description: 'Failed to load upgrade actions', schema: configErrorSchema },
      ],
    },
    POST: {
      summary: 'Execute upgrade action',
      deprecated: true,
      description: 'Executes a specific upgrade action by ID. Typically used for one-time setup tasks like seeding example data after version upgrade. Returns execution status and localized success message.',
      requestBody: {
        contentType: 'application/json',
        schema: executeUpgradeActionRequestSchema,
      },
      responses: [
        { status: 200, description: 'Upgrade action executed successfully', schema: executeUpgradeActionResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid request body or missing context', schema: configErrorSchema },
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 403, description: 'Upgrade actions are disabled', schema: configErrorSchema },
        { status: 500, description: 'Failed to execute upgrade action', schema: configErrorSchema },
      ],
    },
  },
}
