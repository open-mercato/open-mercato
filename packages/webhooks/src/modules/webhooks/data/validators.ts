import { z } from 'zod'
import { assertStaticallySafeWebhookUrl, UnsafeWebhookUrlError } from '../lib/url-safety'
import {
  isReservedWebhookCustomHeader,
  isValidWebhookCustomHeaderName,
  isValidWebhookCustomHeaderValue,
  MAX_WEBHOOK_CUSTOM_HEADER_NAME_BYTES,
  MAX_WEBHOOK_CUSTOM_HEADER_VALUE_BYTES,
  MAX_WEBHOOK_CUSTOM_HEADERS,
} from '../lib/custom-headers'
import { WEBHOOK_REDACTED_URL } from '../lib/destination-redaction'

const safeWebhookUrl = z.string().url().superRefine((value, ctx) => {
  try {
    assertStaticallySafeWebhookUrl(value)
  } catch (error) {
    const message = error instanceof UnsafeWebhookUrlError
      ? error.message
      : 'Webhook URL is not allowed'
    ctx.addIssue({ code: z.ZodIssueCode.custom, message })
  }
})

function validationMessage(i18nKey: string, i18nFallback: string) {
  return { message: i18nFallback, params: { i18nKey, i18nFallback } }
}

const webhookCustomHeaders = z.record(z.string(), z.string()).superRefine((value, ctx) => {
  const entries = Object.entries(value)
  if (entries.length > MAX_WEBHOOK_CUSTOM_HEADERS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      ...validationMessage('webhooks.errors.tooManyHeaders', `At most ${MAX_WEBHOOK_CUSTOM_HEADERS} custom headers are allowed`),
    })
  }
  for (const [name, headerValue] of entries) {
    if (isReservedWebhookCustomHeader(name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        ...validationMessage('webhooks.errors.reservedHeader', 'This header is reserved and cannot be overridden'),
        path: [name],
      })
      continue
    }
    if (!isValidWebhookCustomHeaderName(name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        ...validationMessage(
          'webhooks.errors.invalidHeaderName',
          `Header name must be a valid HTTP header token up to ${MAX_WEBHOOK_CUSTOM_HEADER_NAME_BYTES} bytes`,
        ),
        path: [name],
      })
    }
    if (!isValidWebhookCustomHeaderValue(headerValue)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        ...validationMessage(
          'webhooks.errors.invalidHeaderValue',
          `Header value must not contain CR/LF/NUL characters and must be at most ${MAX_WEBHOOK_CUSTOM_HEADER_VALUE_BYTES} bytes`,
        ),
        path: [name],
      })
    }
  }
})

const webhookFieldsSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(1000).optional().nullable(),
  url: safeWebhookUrl,
  subscribedEvents: z.array(z.string().min(1)).min(1),
  httpMethod: z.enum(['POST', 'PUT', 'PATCH'] as const),
  customHeaders: webhookCustomHeaders.optional().nullable(),
  deliveryStrategy: z.literal('http'),
  strategyConfig: z.record(z.string(), z.unknown()).optional().nullable(),
  maxRetries: z.number().int().min(0).max(30),
  timeoutMs: z.number().int().min(1000).max(60000),
  rateLimitPerMinute: z.number().int().min(0).max(10000),
  autoDisableThreshold: z.number().int().min(0).max(1000),
  integrationId: z.string().optional().nullable(),
})

export const webhookCreateSchema = webhookFieldsSchema.extend({
  httpMethod: webhookFieldsSchema.shape.httpMethod.default('POST'),
  deliveryStrategy: webhookFieldsSchema.shape.deliveryStrategy.default('http'),
  maxRetries: webhookFieldsSchema.shape.maxRetries.default(10),
  timeoutMs: webhookFieldsSchema.shape.timeoutMs.default(15000),
  rateLimitPerMinute: webhookFieldsSchema.shape.rateLimitPerMinute.default(0),
  autoDisableThreshold: webhookFieldsSchema.shape.autoDisableThreshold.default(100),
}).strict()

export type WebhookCreateInput = z.infer<typeof webhookCreateSchema>

export const webhookUpdateSchema = webhookFieldsSchema.partial().extend({
  id: z.string().uuid().optional(),
  isActive: z.boolean().optional(),
  url: z.preprocess(
    (value: string | undefined) => value === WEBHOOK_REDACTED_URL ? undefined : value,
    safeWebhookUrl.optional(),
  ).optional(),
}).strict()

export type WebhookUpdateInput = z.infer<typeof webhookUpdateSchema>

export const webhookListQuerySchema = z.object({
  page: z.string().refine(
    (value) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 2_147_483_647,
    validationMessage('webhooks.errors.invalidPage', 'Page number must be between 1 and 2147483647'),
  ).optional(),
  pageSize: z.string().refine(
    (value) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100,
    validationMessage('webhooks.errors.invalidPageSize', 'Page size must be between 1 and 100'),
  ).optional(),
  search: z.string().optional(),
  isActive: z.string().optional(),
})

export const webhookDeliveryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(2_147_483_647).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  webhookId: z.string().uuid().optional(),
  eventType: z.string().optional(),
  status: z.enum(['pending', 'sending', 'delivered', 'failed', 'expired'] as const).optional(),
})
