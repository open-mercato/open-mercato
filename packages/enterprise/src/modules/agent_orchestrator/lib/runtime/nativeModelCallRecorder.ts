import { canonicalJsonStringify } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-definition-hash'
import type {
  AiAgentCallObserver,
  AiAgentCallSettings,
  AiAgentModelCallEndEvent,
  AiAgentModelCallStartEvent,
  AiAgentModelCallUsage,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import { computeManifestSha256 } from '../trace/runManifest'
import {
  sanitizeFilePartsForRecorder,
  type ContentRedaction,
  type LlmRequestCallInput,
  type LlmResponseCallInput,
} from '../trace/contentCapture'
import type { ContentStatus } from '../trace/genAiAttributes'

export type NativeModelCallFidelity = 'exact' | 'reconstructed'

export type NativeModelCallContent = {
  request: LlmRequestCallInput
  response: LlmResponseCallInput
}

export type NativeModelCallContentOutcome = {
  status: Exclude<ContentStatus, 'disabled'>
  requestKey: string | null
  responseKey: string | null
  redactions: ContentRedaction[]
}

export type NativeModelCallCollectorOptions = {
  retainContent?: boolean
}

export type NativeModelCallRecord = {
  callId: string
  stepNumber: number
  provider: string
  requestModel: string
  responseModel: string | null
  responseId: string | null
  finishReason: string
  usage: AiAgentModelCallUsage
  callSettings: Omit<AiAgentCallSettings, 'providerOptions'>
  hasProviderOptions: boolean
  latencyMs: number
  startedAtMs: number
  endedAtMs: number
  fidelity: NativeModelCallFidelity
  requestSha256: string
  requestBytes: number
  responseSha256: string
  responseBytes: number
  systemSha256: string | null
  toolsSha256: string | null
  toolCount: number
  messageCount: number
  content?: NativeModelCallContent
  contentOutcome?: NativeModelCallContentOutcome
}

type PendingModelCall = Omit<
  NativeModelCallRecord,
  | 'responseModel'
  | 'responseId'
  | 'finishReason'
  | 'usage'
  | 'latencyMs'
  | 'endedAtMs'
  | 'responseSha256'
  | 'responseBytes'
  | 'content'
  | 'contentOutcome'
> & { requestContent?: LlmRequestCallInput }

export type NativeModelCallCollector = {
  observer: Required<Pick<AiAgentCallObserver, 'onModelCallStart' | 'onModelCallEnd'>>
  records(): NativeModelCallRecord[]
}

function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function hashCanonical(value: unknown): { sha256: string; bytes: number } {
  const canonical = canonicalJsonStringify(value)
  return { sha256: computeManifestSha256(canonical), bytes: Buffer.byteLength(canonical, 'utf8') }
}

function readToolName(definition: Record<string, unknown>): string {
  return typeof definition.name === 'string' ? definition.name : ''
}

function hashTools(tools: AiAgentModelCallStartEvent['tools']): string | null {
  if (!tools) return null
  const sorted = [...tools].sort((left, right) => compareCodePoints(readToolName(left), readToolName(right)))
  return hashCanonical(sorted).sha256
}

function stripProviderOptions(settings: AiAgentCallSettings): Omit<AiAgentCallSettings, 'providerOptions'> {
  const entries = Object.entries(settings).filter(([key]) => key !== 'providerOptions')
  return Object.fromEntries(entries) as Omit<AiAgentCallSettings, 'providerOptions'>
}

function buildRequestContent(
  event: AiAgentModelCallStartEvent,
  sanitizedMessages: unknown[],
): LlmRequestCallInput {
  return {
    provider: event.provider,
    modelId: event.modelId,
    system: event.system,
    messages: [...sanitizedMessages],
    tools: event.tools ? [...event.tools] : undefined,
    responseFormat: event.responseFormat,
    callSettings: event.callSettings,
  }
}

function buildResponseContent(event: AiAgentModelCallEndEvent): LlmResponseCallInput {
  return {
    finishReason: event.finishReason,
    content: Array.isArray(event.content) ? [...event.content] : [],
    usage: { ...event.usage },
    ...(event.providerMetadata !== undefined ? { providerMetadata: event.providerMetadata } : {}),
  }
}

function buildPendingCall(event: AiAgentModelCallStartEvent, retainContent: boolean): PendingModelCall {
  const callSettings = event.callSettings ?? {}
  const sanitizedMessages = Array.isArray(event.messages)
    ? sanitizeFilePartsForRecorder(event.messages)
    : []
  const request = hashCanonical({
    system: event.system,
    messages: sanitizedMessages,
    tools: event.tools,
    responseFormat: event.responseFormat,
    callSettings,
  })
  return {
    callId: event.callId,
    stepNumber: event.stepNumber,
    provider: event.provider,
    requestModel: event.modelId,
    callSettings: stripProviderOptions(callSettings),
    hasProviderOptions: callSettings.providerOptions !== undefined,
    startedAtMs: event.startedAtMs,
    fidelity: event.callerManaged === true ? 'reconstructed' : 'exact',
    requestSha256: request.sha256,
    requestBytes: request.bytes,
    systemSha256: typeof event.system === 'string' ? computeManifestSha256(event.system) : null,
    toolsSha256: hashTools(event.tools),
    toolCount: event.tools?.length ?? 0,
    messageCount: sanitizedMessages.length,
    ...(retainContent ? { requestContent: buildRequestContent(event, sanitizedMessages) } : {}),
  }
}

export function createNativeModelCallCollector(
  options: NativeModelCallCollectorOptions = {},
): NativeModelCallCollector {
  const retainContent = options.retainContent === true
  const pending = new Map<string, PendingModelCall>()
  const completed: NativeModelCallRecord[] = []
  return {
    observer: {
      onModelCallStart(event: AiAgentModelCallStartEvent): void {
        pending.set(event.callId, buildPendingCall(event, retainContent))
      },
      onModelCallEnd(event: AiAgentModelCallEndEvent): void {
        const started = pending.get(event.callId)
        if (!started) return
        pending.delete(event.callId)
        const { requestContent, ...startedRecord } = started
        const response = hashCanonical({ finishReason: event.finishReason, content: event.content })
        completed.push({
          ...startedRecord,
          responseModel: event.responseModelId,
          responseId: event.responseId,
          finishReason: event.finishReason,
          usage: { ...event.usage },
          latencyMs: Math.max(0, event.responseTimeMs || event.endedAtMs - started.startedAtMs),
          endedAtMs: event.endedAtMs,
          responseSha256: response.sha256,
          responseBytes: response.bytes,
          ...(requestContent ? { content: { request: requestContent, response: buildResponseContent(event) } } : {}),
        })
      },
    },
    records(): NativeModelCallRecord[] {
      return [...completed]
    },
  }
}

function hasUsableStepNumber(call: NativeModelCallRecord): boolean {
  return Number.isInteger(call.stepNumber) && call.stepNumber >= 0
}

function pairCallsWithSteps(stepCount: number, calls: NativeModelCallRecord[]): Array<number | null> {
  if (!calls.some(hasUsableStepNumber)) {
    return Array.from({ length: stepCount }, (_unused, index) => (index < calls.length ? index : null))
  }
  const used = new Set<number>()
  return Array.from({ length: stepCount }, (_unused, stepIndex) => {
    const callIndex = calls.findIndex(
      (call, index) => !used.has(index) && hasUsableStepNumber(call) && call.stepNumber === stepIndex,
    )
    if (callIndex < 0) return null
    used.add(callIndex)
    return callIndex
  })
}

export function attachModelCallsToSteps<TStep extends { call?: NativeModelCallRecord }>(
  steps: TStep[],
  calls: NativeModelCallRecord[],
): { steps: Array<TStep & { call?: NativeModelCallRecord }>; fallbackCall: NativeModelCallRecord | null } {
  const unattachedStepIndexes: number[] = []
  for (let index = 0; index < steps.length; index += 1) {
    if (steps[index].call === undefined) unattachedStepIndexes.push(index)
  }
  const pairing = pairCallsWithSteps(unattachedStepIndexes.length, calls)
  const attachedIndexes = new Set(pairing.filter((callIndex): callIndex is number => callIndex !== null))
  const callByStepIndex = new Map<number, NativeModelCallRecord>()
  for (let position = 0; position < unattachedStepIndexes.length; position += 1) {
    const callIndex = pairing[position]
    if (callIndex !== null) callByStepIndex.set(unattachedStepIndexes[position], calls[callIndex])
  }
  return {
    steps: steps.map((step, index) => {
      if (step.call !== undefined) return step
      const paired = callByStepIndex.get(index)
      return paired === undefined ? step : { ...step, call: paired }
    }),
    fallbackCall: calls.find((_call, index) => !attachedIndexes.has(index)) ?? null,
  }
}
