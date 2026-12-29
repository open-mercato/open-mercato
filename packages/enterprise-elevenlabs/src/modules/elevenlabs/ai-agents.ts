import type { AiAgentDefinition } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import { defineAgent } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/sdk/defineAgent'
import { voiceConversationResultSchema } from './data/validators'
import { ELEVENLABS_DEFAULT_AO_AGENT_ID } from './lib/constants'
import { ELEVENLABS_RUNNER_KEY } from './lib/conversation-settings'

/**
 * Generic voice agent: AO hands its runs to the ElevenLabs runner, which opens a browser
 * conversation for the binding named in the input. Prompt, voice and model live in ElevenLabs; the
 * binding decides which OM tools the call may use. The principal is the identity those tools run
 * as; apps that need wider tool access declare their own agent with the same runner.
 */
export const aiAgents: AiAgentDefinition[] = [
  defineAgent({
    id: ELEVENLABS_DEFAULT_AO_AGENT_ID,
    moduleId: 'elevenlabs',
    label: 'ElevenLabs voice conversation',
    description: 'Runs a real-time voice conversation on an ElevenLabs agent bound in the ElevenLabs integration.',
    instructions: 'Hosted on ElevenLabs. The conversation prompt, voice and model are configured on the ElevenLabs agent.',
    runtime: 'external',
    externalRunner: ELEVENLABS_RUNNER_KEY,
    agentType: 'action',
    result: { kind: 'research', schema: voiceConversationResultSchema },
    requiredFeatures: ['elevenlabs.conversations.start'],
    principal: {
      displayName: 'ElevenLabs voice agent',
      roleFeatures: ['elevenlabs.view'],
    },
    sampleInput: {
      bindingKey: 'support-agent',
      variables: { offeredSlot: '2026-12-16 10:00' },
    },
  }),
]

export default aiAgents
