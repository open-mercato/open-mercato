import { z } from 'zod'

export const upgradeActionSchema = z.object({
  id: z.string().describe('Upgrade action unique identifier'),
  version: z.string().describe('Version this action applies to'),
  message: z.string().describe('Localized description of the upgrade action'),
  ctaLabel: z.string().describe('Call-to-action button label'),
  successMessage: z.string().describe('Success message after execution'),
  loadingLabel: z.string().describe('Loading state label during execution'),
})

export const upgradeActionsListResponseSchema = z.object({
  version: z.string().describe('Current application version'),
  actions: z.array(upgradeActionSchema).describe('List of pending upgrade actions'),
})

export const executeUpgradeActionRequestSchema = z.object({
  actionId: z.string().min(1).describe('Upgrade action ID to execute'),
})

export const executeUpgradeActionResponseSchema = z.object({
  status: z.string().describe('Execution status'),
  message: z.string().describe('Localized success message'),
  version: z.string().describe('Application version'),
})
