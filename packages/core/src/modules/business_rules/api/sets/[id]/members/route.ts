import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runBusinessRuleWrite } from '../../../write'
import type { BusinessRulesRouteContext } from '../../../scope'
import { addMemberRequestSchema, updateMemberRequestSchema } from '../../../../data/validators'

const memberResponseSchema = z.object({
  id: z.string().uuid(),
})

const okResponseSchema = z.object({
  ok: z.literal(true),
})

const errorResponseSchema = z.object({
  error: z.string(),
})

const routeMetadata = {
  POST: { requireAuth: true, requireFeatures: ['business_rules.manage_sets'] },
  PUT: { requireAuth: true, requireFeatures: ['business_rules.manage_sets'] },
  DELETE: { requireAuth: true, requireFeatures: ['business_rules.manage_sets'] },
}

export const metadata = routeMetadata

export async function POST(req: Request, ctx: BusinessRulesRouteContext<{ id?: string }>) {
  return runBusinessRuleWrite(req, 'business_rules.rule_set_member.add', ctx.params?.id, ctx)
}

export async function PUT(req: Request, ctx: BusinessRulesRouteContext<{ id?: string }>) {
  return runBusinessRuleWrite(req, 'business_rules.rule_set_member.update', ctx.params?.id, ctx)
}

export async function DELETE(req: Request, ctx: BusinessRulesRouteContext<{ id?: string }>) {
  return runBusinessRuleWrite(req, 'business_rules.rule_set_member.remove', ctx.params?.id, ctx)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Business Rules',
  summary: 'Rule set member management',
  methods: {
    POST: {
      summary: 'Add rule to set',
      description: 'Adds a business rule to a rule set with specified sequence and enabled state.',
      requestBody: {
        contentType: 'application/json',
        schema: addMemberRequestSchema,
      },
      responses: [
        {
          status: 201,
          description: 'Member added',
          schema: memberResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 404, description: 'Rule set or rule not found', schema: errorResponseSchema },
        { status: 409, description: 'Rule already in set', schema: errorResponseSchema },
      ],
    },
    PUT: {
      summary: 'Update set member',
      description: 'Updates sequence or enabled state of a rule set member.',
      requestBody: {
        contentType: 'application/json',
        schema: updateMemberRequestSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Member updated',
          schema: okResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 404, description: 'Member not found', schema: errorResponseSchema },
      ],
    },
    DELETE: {
      summary: 'Remove rule from set',
      description: 'Removes a business rule from a rule set (hard delete).',
      query: z.object({ memberId: z.string().uuid().describe('Member identifier') }),
      responses: [
        { status: 200, description: 'Member removed', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid identifier', schema: errorResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 404, description: 'Member not found', schema: errorResponseSchema },
      ],
    },
  },
}
