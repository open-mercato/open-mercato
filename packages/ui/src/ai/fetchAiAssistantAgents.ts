import { apiCall } from '../backend/utils/apiCall'

export function fetchAiAssistantAgents<T>(endpoint = '/api/ai_assistant/ai/agents') {
  return apiCall<T>(endpoint, {
    credentials: 'same-origin',
    headers: { 'x-om-forbidden-redirect': '0', 'x-om-unauthorized-redirect': '0' },
  })
}
