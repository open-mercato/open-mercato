/** `phone_calls` provider key and AO trace attribute for everything recorded from ElevenLabs. */
export const ELEVENLABS_PROVIDER_KEY = 'elevenlabs'

/** Queue of the post-call worker (`workers/post-call.ts`). */
export const ELEVENLABS_POST_CALL_QUEUE = 'elevenlabs-post-call'

export const ELEVENLABS_CONVERSATION_FINALIZE_COMMAND_ID = 'elevenlabs.conversation.finalize'
export const ELEVENLABS_CONVERSATION_RESOURCE_KIND = 'elevenlabs.conversation'

/** AO DI keys and command ids consumed in-process (soft: the package works when AO is unavailable). */
export const AO_EXTERNAL_RUN_SERVICE_DI_KEY = 'agentExternalRunService'
export const AO_TRACE_INGEST_COMMAND_ID = 'agent_orchestrator.trace.ingest'
export const AO_EXTERNAL_RUNTIME = 'external'

export const PHONE_CALLS_CALL_INGEST_COMMAND_ID = 'phone_calls.call.ingest'
export const PHONE_CALLS_TRANSCRIPT_RECORD_COMMAND_ID = 'phone_calls.transcript.record'

/**
 * Largest post-call body the route reads before the signature is checked (only after the route key
 * matched a registered key). A `post_call_transcription` payload carries transcript turns, analysis and
 * metadata but no audio: audio is the separate `post_call_audio` event (base64 MP3, chunked), which OM
 * does not subscribe to. A transcript turn with its metrics is roughly 1-2 KB, so even a call at the
 * 2 h duration cap (`MAX_DURATION_MAX`, about 1-2k turns) stays near 2 MB; 4 MB keeps headroom for
 * that worst case while cutting what a sender holding a route key can make the route buffer from the
 * previous 10 MB. An oversized delivery gets 413; the post-call fallback fetch still finalizes it.
 */
export const POST_CALL_MAX_BODY_BYTES = 4 * 1024 * 1024
