import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resourcesResourceTagAssignmentSchema } from '../../../../data/validators'
import { changeTagAssignment } from '../../../../lib/tagAssignmentRoute'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['resources.manage_resources'] },
}

export async function POST(req: Request) {
  return changeTagAssignment(req, 'unassign')
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Resources',
  summary: 'Unassign resource tag',
  methods: {
    POST: {
      summary: 'Unassign resource tag',
      description: 'Removes a tag from a resources resource.',
      requestBody: {
        contentType: 'application/json',
        schema: resourcesResourceTagAssignmentSchema.omit({ tenantId: true, organizationId: true }),
      },
      responses: [
        { status: 200, description: 'Tag assignment removed', schema: z.object({ id: z.string().uuid().nullable() }) },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Resource or tag unavailable', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'Conflict', schema: z.object({ error: z.string() }) },
        { status: 422, description: 'Organization selection invalid', schema: z.object({ error: z.string() }) },
        { status: 500, description: 'Unexpected error', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
