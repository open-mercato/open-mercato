/**
 * EXAMPLE ONLY - a booking tool STUB for the "waitlist recovery" sample workflow
 * (`waitlist-recovery.workflow.json`). It is not registered anywhere: this file is not an
 * auto-discovered `ai-tools.ts`, books nothing and touches no data.
 *
 * Copy it into your own module's `ai-tools.ts` (export it in `aiTools`) and replace the handler
 * body with a call to your booking command. The `external` block is what makes the tool callable
 * by an ElevenLabs voice agent:
 * - `expose: true` opts the tool into the `external-runtime` channel (closed by default);
 * - `allowMutation: true` is required on top of `isMutation` for a write tool, and writes run only
 *   when the operator set `OM_MCP_MUTATION_MODE=direct`;
 * - `subjectArg: 'customerId'` pins that argument to the conversation's subject (the waitlisted
 *   customer the workflow called): the gateway fills it from the stored conversation and refuses a
 *   call that names any other customer, so the voice agent can never book for someone else;
 * - `timeoutMs` stays below the remote tool timeout OM provisions in ElevenLabs (tool timeout + 1 s,
 *   minimum 5 s) because the caller is waiting on the line.
 */
import { z } from 'zod'
import { defineAiTool } from '@open-mercato/shared/lib/ai/tool-definition'

export const bookOfferedSlotInputSchema = z.object({
  customerId: z.uuid().describe('Filled by Open Mercato from the conversation subject; never chosen by the agent.'),
  slotId: z.string().trim().min(1).max(100).describe('The slot offered in the call, from the {{offered_slot_id}} variable.'),
})
export type BookOfferedSlotInput = z.infer<typeof bookOfferedSlotInputSchema>

export type BookOfferedSlotResult = {
  booked: boolean
  stub: true
  slotId: string
  message: string
}

export const bookOfferedSlotStubTool = defineAiTool<BookOfferedSlotInput, BookOfferedSlotResult>({
  name: 'waitlist_example.book_offered_slot',
  displayName: 'Book the offered slot (example stub)',
  description: 'EXAMPLE STUB. Books the offered slot for the customer on the call. Replace the handler with a real booking command.',
  inputSchema: bookOfferedSlotInputSchema,
  requiredFeatures: ['waitlist_example.bookings.manage'],
  isMutation: true,
  external: {
    expose: true,
    allowMutation: true,
    subjectArg: 'customerId',
    timeoutMs: 3000,
    description: 'Book the slot you offered once the customer clearly accepts it. Call it once; it is idempotent per conversation.',
  },
  handler: async (input) => ({
    booked: false,
    stub: true,
    slotId: input.slotId,
    message: 'Example stub: no booking was made. Replace this handler with your booking command.',
  }),
})

export default bookOfferedSlotStubTool
