export type VoiceTranscriptEntry = { id: string; role: 'user' | 'agent'; text: string }

export type VoiceToolEvent = { id: string; toolName: string; phase: 'requested' | 'responded'; isError: boolean }

export type VoiceSessionStatus = 'connecting' | 'connected' | 'disconnecting' | 'disconnected'

export type VoiceSessionCallbacks = {
  onTranscript: (entry: VoiceTranscriptEntry) => void
  onToolEvent: (event: VoiceToolEvent) => void
  onStatus: (status: VoiceSessionStatus) => void
  onAgentMode: (speaking: boolean) => void
  onError: (message: string) => void
  onEnded: () => void
}

export type VoiceSessionHandle = {
  mode: 'voice' | 'text'
  sendText: (text: string) => void
  end: () => Promise<void>
}

export type StartVoiceSessionOptions = {
  conversationToken: string
  dynamicVariables: Record<string, string | number | boolean>
  textOnly: boolean
  callbacks: VoiceSessionCallbacks
}

type SdkMessage = { message?: unknown; role?: unknown; source?: unknown; event_id?: unknown }
type SdkToolEvent = { tool_name?: unknown; is_error?: unknown; event_id?: unknown; tool_call_id?: unknown }

type SdkConversation = {
  endSession: () => Promise<void>
  sendUserMessage: (text: string) => void
}

type SdkModule = {
  Conversation: { startSession: (options: Record<string, unknown>) => Promise<SdkConversation> }
}

let counter = 0
function nextId(prefix: string): string {
  counter += 1
  return `${prefix}-${Date.now()}-${counter}`
}

/**
 * Asks for the microphone before the call. A denial (or no audio device) is not an error: the
 * panel falls back to a text conversation on the same token.
 */
export async function requestMicrophone(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return false
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    stream.getTracks().forEach((track) => track.stop())
    return true
  } catch {
    return false
  }
}

/**
 * Starts the ElevenLabs browser session with the OM-minted conversation token. The SDK is loaded
 * with a dynamic `import()` so it never enters the shared backend bundle; it is fetched only when
 * the user starts a call.
 */
export async function startVoiceSession(options: StartVoiceSessionOptions): Promise<VoiceSessionHandle> {
  const sdk = (await import('@elevenlabs/client')) as unknown as SdkModule
  const { callbacks } = options
  const conversation = await sdk.Conversation.startSession({
    conversationToken: options.conversationToken,
    connectionType: 'webrtc',
    dynamicVariables: options.dynamicVariables,
    textOnly: options.textOnly,
    onMessage: (payload: SdkMessage) => {
      const text = typeof payload.message === 'string' ? payload.message : ''
      if (!text) return
      const role = payload.role === 'user' || payload.source === 'user' ? 'user' : 'agent'
      callbacks.onTranscript({ id: nextId('msg'), role, text })
    },
    onAgentToolRequest: (event: SdkToolEvent) => {
      const toolName = typeof event.tool_name === 'string' ? event.tool_name : ''
      if (toolName) callbacks.onToolEvent({ id: nextId('tool'), toolName, phase: 'requested', isError: false })
    },
    onAgentToolResponse: (event: SdkToolEvent) => {
      const toolName = typeof event.tool_name === 'string' ? event.tool_name : ''
      if (toolName) callbacks.onToolEvent({ id: nextId('tool'), toolName, phase: 'responded', isError: event.is_error === true })
    },
    onStatusChange: ({ status }: { status: VoiceSessionStatus }) => callbacks.onStatus(status),
    onModeChange: ({ mode }: { mode: string }) => callbacks.onAgentMode(mode === 'speaking'),
    onError: (message: string) => callbacks.onError(typeof message === 'string' ? message : ''),
    onDisconnect: () => callbacks.onEnded(),
  })
  return {
    mode: options.textOnly ? 'text' : 'voice',
    sendText: (text: string) => conversation.sendUserMessage(text),
    end: () => conversation.endSession(),
  }
}
