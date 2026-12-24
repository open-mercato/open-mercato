/**
 * The section root (`/backend/config/ai-assistant`) is a redirect to the AI
 * Agents page (see `page.tsx`). It MUST NOT appear in the sidebar so the
 * sub-pages anchor the AI section cleanly.
 */
export const metadata = {
  requireAuth: true,
  requireFeatures: ['ai_assistant.settings.manage'],
  navHidden: true,
} as const
