import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { deleteConversationAgentRunsInDb, deleteConversationCascadeInDb } from './helpers/aiAssistantFixtures';
import { CHAT_RUN_AGENT_ID, createConversationFixture } from './helpers/agentRunChat';

export const integrationMeta = { dependsOnModules: ['customers'] };

/**
 * TC-AI-CITATIONS-021: a domain read offers its record as a grounded source.
 *
 * Spec `2026-12-03-ai-answer-sources-from-record-reads` Phase 2. A real chat
 * turn on the Account assistant reads a fixture person through
 * `customers.get_person`; the end-of-turn `data-ai-citations` chunk must list
 * that person (under Sources when declared, otherwise under Records read)
 * with the person page link, and never a record that no tool returned.
 * Skipped when no LLM provider is configured or the model did not read the
 * person.
 */
type CitationEntry = { kind?: string; ref?: string; label?: string; href?: string };
type CitationsChunk = { citations: CitationEntry[]; read?: CitationEntry[]; readTotal?: number };

function readCitationsChunk(body: string): CitationsChunk | null {
  for (const block of body.split('\n\n')) {
    const line = block.split('\n').find((entry) => entry.startsWith('data:'));
    if (!line) continue;
    const data = line.replace(/^data:\s?/, '');
    if (!data.includes('data-ai-citations')) continue;
    try {
      const parsed = JSON.parse(data) as { type?: string; data?: CitationsChunk };
      if (parsed.type === 'data-ai-citations' && parsed.data) return parsed.data;
    } catch {
      continue;
    }
  }
  return null;
}

test.describe('TC-AI-CITATIONS-021: record reads as sources', () => {
  test('customers.get_person offers the person as a source with its page link', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId } = getTokenScope(adminToken);
    const stamp = randomUUID().slice(0, 8);
    const displayName = `Jan Kowalski ${stamp}`;
    const conversationId = `it-citations-person-${randomUUID()}`;
    let personId: string | null = null;
    try {
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'Jan',
        lastName: `Kowalski ${stamp}`,
        displayName,
      });
      await createConversationFixture(request, adminToken, {
        agentId: CHAT_RUN_AGENT_ID,
        conversationId,
        title: `Person source ${stamp}`,
      });
      const response = await apiRequest(
        request,
        'POST',
        `/api/ai_assistant/ai/chat?agent=${encodeURIComponent(CHAT_RUN_AGENT_ID)}`,
        {
          token: adminToken,
          timeout: 180_000,
          data: {
            conversationId,
            messages: [
              {
                role: 'user',
                content: `Call customers.get_person with personId "${personId}" and summarize who this person is.`,
              },
            ],
          },
        },
      );
      if (response.status() !== 200) {
        const body = await readJsonSafe<{ code?: string }>(response);
        test.skip(true, `No LLM provider configured (chat returned ${response.status()} ${body?.code ?? ''})`);
      }
      const body = await response.text();
      test.skip(!body.includes('customers__get_person'), 'The model did not call customers.get_person in this turn');

      const chunk = readCitationsChunk(body);
      expect(chunk, 'data-ai-citations chunk').not.toBeNull();
      const all = [...(chunk?.citations ?? []), ...(chunk?.read ?? [])];
      const person = all.find((entry) => entry.href === `/backend/customers/people-v2/${personId}`);
      expect(person, 'person offered as a source').toBeDefined();
      expect(person?.kind).toBe('record');
      expect(String(person?.ref)).toMatch(/^customers:customer_person_profile:/);
      expect(person?.label).toBe(displayName);
      const readRefs = new Set((chunk?.read ?? []).map((entry) => entry.ref));
      for (const declared of chunk?.citations ?? []) {
        expect(readRefs.has(declared.ref), `declared ${declared.ref} was read in this turn`).toBe(true);
      }
    } finally {
      await deleteConversationAgentRunsInDb({ tenantId, conversationId }).catch(() => undefined);
      await deleteConversationCascadeInDb({ tenantId, conversationId }).catch(() => undefined);
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId);
    }
  });
});
