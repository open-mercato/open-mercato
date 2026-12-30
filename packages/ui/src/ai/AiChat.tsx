"use client"

import * as React from 'react'
import {
  Activity,
  AlertTriangle,
  BadgeQuestionMark,
  Bot,
  ChartNoAxesCombined,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Copy,
  Database,
  Download,
  FileQuestion,
  GitBranch,
  Handshake,
  Lightbulb,
  ListChecks,
  Loader2,
  Maximize2,
  Paperclip,
  Plus,
  Search,
  Send,
  Square,
  TrendingDown,
  User,
  Wrench,
  X,
} from 'lucide-react'
import Link from 'next/link'
import ReactMarkdown from 'react-markdown'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { Alert, AlertDescription, AlertTitle } from '../primitives/alert'
import { Button } from '../primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../primitives/dialog'
import { IconButton } from '../primitives/icon-button'
import { Label } from '../primitives/label'
import { Textarea } from '../primitives/textarea'
import { apiCall } from '../backend/utils/apiCall'
import { parseAiContentSegments } from './AiMessageContent'
import { AI_MARKDOWN_PLUGINS, withoutAiRecordImages } from './imagePolicy'
import {
  ModelPicker,
  type ModelPickerProvider,
  type ModelPickerValue,
} from './ModelPicker'
import { RecordCard } from './records/RecordCard'
import {
  defaultAiUiPartRegistry,
  isReservedAiUiPartId,
  type AiUiPartComponentId,
  type AiUiPartRegistry,
} from './ui-part-registry'
import { collectMessageCitations } from './citations/merge'
import {
  useAiChat,
  type AiAgentTaskSnapshot,
  type AiChatMessage,
  type AiChatMessageFile,
  type AiChatMessageUiPart,
  type AiChatToolCallSnapshot,
} from './useAiChat'
import { useAiChatUpload } from './useAiChatUpload'
import { useAiChatSessions } from './AiChatSessions'
import { useAiShortcuts } from './useAiShortcuts'
import { LoopTracePanel, type LoopTracePanelTrace } from './LoopTracePanel'
import { buildAiRunTraceHref, useCanViewAiRunTrace } from './run-trace-link'
import { AiIcon } from './AiIcon'
import { readModelPickerValue, writeModelPickerValue } from './modelPickerStorage'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { titleWords } from './titleWords'

const logger = createLogger('ui').child({ component: 'AiChat' })

// Cap inline previews so we do not blow past localStorage quota (~5MB on most
// browsers). Images larger than this still upload + send to the LLM as inline
// base64 server-side; only the in-chat preview is dropped on reload.
const PREVIEW_DATA_URL_MAX_BYTES = 2 * 1024 * 1024
const COMPACT_FOOTER_MAX_WIDTH = 640

interface ModelsApiResponse {
  agentId: string
  allowRuntimeOverride: boolean
  allowRuntimeModelOverride?: boolean
  defaultProviderId: string | null
  defaultModelId: string | null
  defaultProviderName?: string | null
  defaultModelName?: string | null
  providers: ModelPickerProvider[]
  degraded?: boolean
  degradedReason?: string | null
}

type AgentModelsStatus = 'loading' | 'ready' | 'failed'

function readErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const { status } = error as { status?: unknown }
  return typeof status === 'number' ? status : undefined
}

function logModelsFailure(status: number | undefined, details: Record<string, unknown>): void {
  const message = 'Failed to load AI agent models'
  if (status === 401 || status === 403) {
    logger.warn(message, details)
    return
  }
  logger.error(message, details)
}

function useAgentModels(agent: string): {
  providers: ModelPickerProvider[]
  allowRuntimeOverride: boolean
  allowRuntimeModelOverride: boolean
  defaultLabel: string | null
  status: AgentModelsStatus
  degraded: boolean
} {
  const [providers, setProviders] = React.useState<ModelPickerProvider[]>([])
  const [allowRuntimeOverride, setAllowRuntimeOverride] = React.useState(false)
  const [defaultLabel, setDefaultLabel] = React.useState<string | null>(null)
  const [status, setStatus] = React.useState<AgentModelsStatus>('loading')
  const [degraded, setDegraded] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    const modelsUrl = `/api/ai_assistant/ai/agents/${encodeURIComponent(agent)}/models`
    setStatus('loading')
    setDefaultLabel(null)
    setDegraded(false)
    apiCall<ModelsApiResponse>(modelsUrl)
      .then((result) => {
        if (cancelled) return
        if (!result.ok || !result.result) {
          logModelsFailure(result.status, { agent, status: result.status })
          setStatus('failed')
          return
        }
        const effectiveAllowRuntimeOverride =
          result.result.allowRuntimeOverride ?? result.result.allowRuntimeModelOverride ?? false
        setAllowRuntimeOverride(effectiveAllowRuntimeOverride)
        setProviders(result.result.providers)
        if (result.result.degraded === true) {
          setDegraded(true)
          logger.warn('AI agent models response is degraded', {
            agent,
            degradedReason: result.result.degradedReason ?? null,
          })
        }
        setDefaultLabel(
          result.result.defaultProviderName && result.result.defaultModelName
            ? `${result.result.defaultProviderName} / ${result.result.defaultModelName}`
            : result.result.defaultProviderId && result.result.defaultModelId
              ? `${result.result.defaultProviderId} / ${result.result.defaultModelId}`
              : null,
        )
        setStatus('ready')
      })
      .catch((err) => {
        if (cancelled) return
        logModelsFailure(readErrorStatus(err), { agent, err })
        setStatus('failed')
      })
    return () => {
      cancelled = true
    }
  }, [agent])

  return {
    providers,
    allowRuntimeOverride,
    allowRuntimeModelOverride: allowRuntimeOverride,
    defaultLabel,
    status,
    degraded,
  }
}

function isModelPickerValueAvailable(
  value: ModelPickerValue,
  providers: ModelPickerProvider[],
): boolean {
  return providers.some(
    (provider) =>
      provider.id === value.providerId &&
      provider.models.some((model) => model.id === value.modelId),
  )
}

async function readFileAsDataUrl(file: File): Promise<string | undefined> {
  if (!file.type.startsWith('image/')) return undefined
  if (file.size > PREVIEW_DATA_URL_MAX_BYTES) return undefined
  return new Promise<string | undefined>((resolve) => {
    const reader = new FileReader()
    reader.onload = () =>
      resolve(typeof reader.result === 'string' ? reader.result : undefined)
    reader.onerror = () => resolve(undefined)
    try {
      reader.readAsDataURL(file)
    } catch {
      resolve(undefined)
    }
  })
}

/**
 * Optional resolved-tool snapshot the host can feed into the debug panel.
 * Step 4.6 wires this from the `GET /api/ai_assistant/ai/agents` response
 * (`tools[]`). Step 5.3+ will replace the manual wiring with a streamed
 * `debug` part once the dispatcher emits one.
 */
export interface AiChatDebugTool {
  name: string
  displayName?: string
  isMutation?: boolean
  requiredFeatures?: string[]
}

/**
 * Resolved prompt-section snapshot for the debug panel. Until Phase 3 Step
 * 5.3 lands structured `PromptTemplate.sections`, hosts synthesise this
 * from the agent's `systemPrompt` + additive overrides.
 */
export interface AiChatDebugPromptSection {
  id: string
  source?: 'default' | 'override' | 'placeholder'
  text?: string
}

/** Quick-action suggestion shown in the welcome state. */
export interface AiChatSuggestion {
  label: string
  prompt: string
  icon?: React.ReactNode
}

/** Context item displayed as a chip/pill in the chat header. */
export interface AiChatContextItem {
  label: string
  detail?: string
}

export interface AiChatProps {
  agent: string
  apiPath?: string
  pageContext?: Record<string, unknown>
  attachmentIds?: string[]
  initialMessages?: Array<{ role: 'user' | 'assistant'; content: string }>
  debug?: boolean
  className?: string
  placeholder?: string
  onMutationRequested?: (pendingActionId: string) => void
  onError?: (err: { code?: string; message: string }) => void
  /**
   * Optional stable conversation id. Forwarded verbatim to
   * `POST /api/ai_assistant/ai/chat` request bodies and reused across
   * turns so the Step 5.6 `prepareMutation` idempotency hash stays
   * stable across retries within the same chat. When omitted, the hook
   * mints a fresh random id once on mount — remounting the component
   * resets the conversation.
   */
  conversationId?: string
  /**
   * Optional UI-part registry. Defaults to the module-global
   * {@link defaultAiUiPartRegistry}. Pass a scoped registry from
   * {@link createAiUiPartRegistry} when embedding multiple `<AiChat>`
   * instances that should not share registrations (playground, tests).
   */
  registry?: AiUiPartRegistry
  /**
   * Optional list of server-emitted UI parts to render inside the chat
   * transcript. The registry resolves each part via `componentId`. Phase 3
   * will populate this from the streamed dispatcher response; Phase 2 WS-A
   * leaves the wiring exposed so hosts can preview the registry path.
   */
  uiParts?: Array<{
    componentId: AiUiPartComponentId
    payload?: unknown
    pendingActionId?: string
  }>
  /**
   * Optional resolved-tool map for the debug panel. Ignored when
   * `debug` is falsy.
   */
  debugTools?: AiChatDebugTool[]
  /**
   * Optional resolved prompt sections for the debug panel. Ignored when
   * `debug` is falsy.
   */
  debugPromptSections?: AiChatDebugPromptSection[]
  /**
   * Optional loop trace from the last completed turn. When present and
   * `debug` is truthy, renders a `LoopTracePanel` inside the debug panel.
   * Populated by the host from the dispatcher SSE `loop-finish` event
   * (wired in l4.4). Ignored when `debug` is falsy.
   */
  loopTrace?: LoopTracePanelTrace
  /** Suggested prompts shown in the empty / welcome state. */
  suggestions?: AiChatSuggestion[]
  /** Context items shown as pills above the transcript (e.g. selected products). */
  contextItems?: AiChatContextItem[]
  /** Welcome heading shown when there are no messages yet. */
  welcomeTitle?: string
  /** Welcome description shown below the heading. */
  welcomeDescription?: string
  /** Initial compact composer state used before the footer has been measured. */
  defaultCompactFooter?: boolean
  /** Optional extra action nodes rendered in the conversation header bar. */
  headerActions?: React.ReactNode
  /** Called once on mount (and on reset) with the effective conversation id. */
  onConversationIdChange?: (conversationId: string) => void
  /**
   * Called after the user clicks "Start new conversation" and `chat.reset()`
   * clears local messages. Allows hosts with a pinned `conversationId` to mint
   * a fresh thread identifier.
   */
  onNewConversation?: () => void
  /**
   * Called when the server returns 404 for the active `conversationId`,
   * e.g. when the id was carried over from a previous tenant/org scope
   * and no longer exists. The host (typically the AI dock) should remove
   * the corresponding session entry so the stale tab disappears instead
   * of staying empty.
   */
  onConversationNotFound?: () => void
}

interface ServerEmittedUiPartRef {
  componentId: AiUiPartComponentId
  payload?: unknown
  pendingActionId?: string
}

function mapErrorCodeToStatus(
  code: string | undefined,
): 'error' | 'warning' {
  if (!code) return 'error'
  // Policy denies that describe a filtered tool or attachment surface a
  // warning alert; caller can still continue. Hard denials (agent_unknown,
  // agent_features_denied, unauthenticated, execution_mode_not_supported,
  // mutation_blocked_by_*, validation_error) surface destructive alerts.
  const warningCodes = new Set<string>([
    'tool_not_whitelisted',
    'tool_features_denied',
    'attachment_type_not_accepted',
    // Content-safety rejections are soft: the user can rephrase and retry.
    'moderation_blocked',
    'moderation_unavailable',
    // Mid-turn loop budget stops are soft warnings: partial output stays visible.
    'budget_tool_calls',
    'budget_wall_clock',
    'budget_tokens',
  ])
  return warningCodes.has(code) ? 'warning' : 'error'
}

function resolveChatErrorTitle(
  code: string | undefined,
  translate: (key: string, fallbackText?: string) => string,
): string {
  switch (code) {
    case 'budget_tool_calls':
    case 'budget_wall_clock':
    case 'budget_tokens':
      return translate(
        'ai_assistant.errors.budgetStoppedTitle',
        'Assistant stopped before finishing',
      )
    default:
      return translate('ai_assistant.chat.errorTitle', 'Agent dispatch failed')
  }
}

/**
 * Maps known error codes to a translated, user-safe message. For content-safety
 * codes the raw server message is intentionally generic (no category oracle);
 * the UI shows the friendly localized copy instead of the internal text.
 */
function resolveChatErrorMessage(
  code: string | undefined,
  fallback: string,
  translate: (key: string, fallbackText?: string) => string,
): string {
  switch (code) {
    case 'moderation_blocked':
      return translate(
        'ai_assistant.errors.moderationBlocked',
        'Your message was blocked by the content safety filter. Please rephrase and try again.',
      )
    case 'moderation_unavailable':
      return translate(
        'ai_assistant.errors.moderationUnavailable',
        'The content safety check is temporarily unavailable. Please try again in a moment.',
      )
    case 'conversation_read_only':
      return translate(
        'ai_assistant.chat.readOnlyNotice',
        'This is a shared conversation. You can read but not reply.',
      )
    case 'budget_tool_calls':
      return translate(
        'ai_assistant.errors.budgetToolCalls',
        'The assistant reached its tool-call limit for this turn. Send a narrower follow-up message to continue.',
      )
    case 'budget_wall_clock':
      return translate(
        'ai_assistant.errors.budgetWallClock',
        'The assistant timed out before finishing this turn. Send a shorter follow-up message to continue.',
      )
    case 'budget_tokens':
      return translate(
        'ai_assistant.errors.budgetTokens',
        'The assistant reached its token budget for this turn. Send a narrower follow-up message to continue.',
      )
    default:
      return fallback
  }
}

const MARKDOWN_TYPOGRAPHY_CLASS = cn(
  '[&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0',
  '[&_ul]:my-2 [&_ol]:my-2 [&_ul]:ml-4 [&_ol]:ml-4 [&_ul]:list-disc [&_ol]:list-decimal',
  '[&_li]:my-0.5',
  '[&_h1]:mt-3 [&_h1]:mb-2 [&_h1]:text-base [&_h1]:font-semibold',
  '[&_h2]:mt-3 [&_h2]:mb-2 [&_h2]:text-sm [&_h2]:font-semibold',
  '[&_h3]:mt-2 [&_h3]:mb-1 [&_h3]:text-sm [&_h3]:font-semibold',
  '[&_a]:text-primary [&_a]:underline [&_a]:underline-offset-2',
  '[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-xs',
  '[&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:border-border [&_pre]:bg-muted [&_pre]:p-3',
  '[&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground',
  '[&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_table]:text-xs',
  '[&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-medium',
  '[&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1',
)

const MARKDOWN_COMPONENTS = {
  a: ({ node, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) => (
    <a {...props} target="_blank" rel="noreferrer" />
  ),
}

function MarkdownChunk({ text }: { text: string }) {
  if (!text.trim()) return null
  return (
    <div className={cn('text-sm', MARKDOWN_TYPOGRAPHY_CLASS)}>
      <ReactMarkdown remarkPlugins={AI_MARKDOWN_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  )
}

function MessageContent({ content, isAssistant }: { content: string; isAssistant: boolean }) {
  if (!isAssistant) {
    return <div className="whitespace-pre-wrap text-sm">{content}</div>
  }
  if (!content) {
    return null
  }
  const segments = parseAiContentSegments(content)
  if (segments.length === 0) {
    return null
  }
  return (
    <div className="space-y-1" data-ai-message-content="">
      {segments.map((segment, index) => {
        if (segment.kind === 'record-card') {
          return <RecordCard key={`card-${index}`} data={withoutAiRecordImages(segment.payload)} />
        }
        if (segment.kind === 'invalid-card') {
          return (
            <pre
              key={`raw-${index}`}
              className="my-2 max-h-60 overflow-auto rounded-md border border-dashed border-border bg-muted p-2 text-xs"
              data-ai-record-card-invalid={segment.info}
            >
              {segment.raw}
            </pre>
          )
        }
        return <MarkdownChunk key={`md-${index}`} text={segment.text} />
      })}
    </div>
  )
}

function safeStringify(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function formatToolCaption(call: AiChatToolCallSnapshot): string {
  const rawCaption = call.caption?.trim()
  if (!rawCaption) return call.toolName
  const caption = titleWords(rawCaption.replace(/\s*·\s*/g, ' - '))
  return `${caption} (${call.toolName})`
}

/**
 * Visible agent task plan rendered above raw tool-call rows. Phase 1
 * implementation of spec `.ai/specs/implemented/2026-05-13-ai-chat-visible-task-plan.md`:
 * compact, fixed-height rows with icon + label + status badge so the
 * panel does not jump while streaming. Source of truth is the
 * client-local `taskPlan` array on the assistant message.
 */
function AiChatTaskPlan({ tasks }: { tasks: AiAgentTaskSnapshot[] }) {
  const t = useT()
  if (!tasks || tasks.length === 0) return null
  return (
    <div
      className="rounded-md border border-border bg-muted/30"
      data-ai-chat-task-plan=""
      data-ai-chat-task-plan-count={tasks.length}
    >
      <div className="flex items-center gap-2 border-b border-border/60 px-2 py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        <ListChecks className="size-3.5 text-muted-foreground" aria-hidden />
        <span>{t('ai_assistant.chat.taskPlanTitle', 'Plan')}</span>
        <span className="ml-auto font-mono">{tasks.length}</span>
      </div>
      <ul className="divide-y divide-border/60" data-ai-chat-task-plan-list="">
        {tasks.map((task) => (
          <AiChatTaskRow key={task.id} task={task} />
        ))}
      </ul>
    </div>
  )
}

function AiChatTaskRow({ task }: { task: AiAgentTaskSnapshot }) {
  const t = useT()
  const statusLabel =
    task.state === 'running'
      ? t('ai_assistant.chat.taskRunning', 'running…')
      : task.state === 'done'
        ? t('ai_assistant.chat.taskDone', 'done')
        : task.state === 'failed'
          ? t('ai_assistant.chat.taskFailed', 'failed')
          : task.state === 'skipped'
            ? t('ai_assistant.chat.taskSkipped', 'skipped')
            : t('ai_assistant.chat.taskPending', 'pending')
  const Icon =
    task.state === 'running'
      ? Loader2
      : task.state === 'done'
        ? CircleCheck
        : task.state === 'failed'
          ? CircleAlert
          : task.state === 'skipped'
            ? CircleDashed
            : Circle
  const iconClassName = cn(
    'size-3.5 shrink-0',
    task.state === 'running' && 'animate-spin text-muted-foreground',
    task.state === 'done' && 'text-status-success-icon',
    task.state === 'failed' && 'text-destructive',
    task.state === 'skipped' && 'text-muted-foreground',
    task.state === 'pending' && 'text-muted-foreground',
  )
  const statusBadgeClassName = cn(
    'ml-auto text-[10px] uppercase tracking-wide',
    task.state === 'done' && 'text-status-success-text',
    task.state === 'failed' && 'text-destructive',
    task.state !== 'done' && task.state !== 'failed' && 'text-muted-foreground',
  )
  return (
    <li
      className="flex h-7 items-center gap-2 px-2 text-xs"
      data-ai-chat-task-id={task.id}
      data-ai-chat-task-state={task.state}
      data-ai-chat-task-source={task.source}
      data-ai-chat-task-tool-call-id={task.toolCallId}
    >
      <Icon className={iconClassName} aria-hidden />
      <span className="truncate" title={task.detail ?? task.label}>
        {task.label}
      </span>
      <span className={statusBadgeClassName}>{statusLabel}</span>
    </li>
  )
}

function ToolCallList({ toolCalls }: { toolCalls: AiChatToolCallSnapshot[] }) {
  const t = useT()
  const [openId, setOpenId] = React.useState<string | null>(null)
  if (!toolCalls || toolCalls.length === 0) return null
  return (
    <div
      className="rounded-md border border-border bg-muted/30"
      data-ai-chat-tool-calls=""
      data-ai-chat-tool-call-count={toolCalls.length}
    >
      <div className="flex items-center gap-2 border-b border-border/60 px-2 py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        <Wrench className="size-3.5 text-muted-foreground" aria-hidden />
        <span>{t('ai_assistant.chat.agentTasksTitle', 'Tool calls')}</span>
        <span className="ml-auto font-mono">{toolCalls.length}</span>
      </div>
      <ul className="divide-y divide-border/60">
      {toolCalls.map((call) => {
        const isOpen = openId === call.id
        const isError = call.state === 'error'
        const isPending = call.state === 'pending'
        const isComplete = call.state === 'complete'
        const statusLabel = isError
          ? t('ai_assistant.chat.toolError', 'failed')
          : isPending
            ? t('ai_assistant.chat.toolRunning', 'running…')
            : t('ai_assistant.chat.toolDone', 'done')
        return (
          <li
            key={call.id}
            className={cn(
              isError ? 'bg-destructive/5' : '',
            )}
            data-ai-chat-tool-call={call.toolName}
            data-ai-chat-tool-state={call.state}
          >
            <Button
              variant="ghost"
              size="2xs"
              type="button"
              onClick={() => setOpenId(isOpen ? null : call.id)}
              className="w-full justify-start rounded-none px-2 text-left hover:bg-muted/60"
            >
              {isOpen ? (
                <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
              ) : (
                <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
              )}
              {isPending ? (
                <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden />
              ) : (
                <Wrench
                  className={cn(
                    'size-3.5',
                    isError ? 'text-destructive' : 'text-muted-foreground',
                  )}
                  aria-hidden
                />
              )}
              <span className="truncate" title={formatToolCaption(call)}>
                {formatToolCaption(call)}
              </span>
              <span
                className={cn(
                  'ml-auto text-[10px] uppercase tracking-wide',
                  isError
                    ? 'text-destructive'
                    : isComplete
                      ? 'text-status-success-text'
                      : 'text-muted-foreground',
                )}
              >
                {statusLabel}
              </span>
            </Button>
            {isOpen ? (
              <div className="space-y-1 border-t border-border/60 px-2 py-1.5 text-xs">
                {call.input !== undefined ? (
                  <div>
                    <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                      {t('ai_assistant.chat.toolInput', 'Input')}
                    </div>
                    <pre className="mt-0.5 max-h-32 overflow-auto rounded bg-background p-1.5 font-mono text-[11px]">
                      {safeStringify(call.input)}
                    </pre>
                  </div>
                ) : null}
                {call.output !== undefined && !isError ? (
                  <div>
                    <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                      {t('ai_assistant.chat.toolOutput', 'Output')}
                    </div>
                    <pre className="mt-0.5 max-h-32 overflow-auto rounded bg-background p-1.5 font-mono text-[11px]">
                      {safeStringify(call.output)}
                    </pre>
                  </div>
                ) : null}
                {call.errorMessage ? (
                  <div className="text-destructive">{call.errorMessage}</div>
                ) : null}
              </div>
            ) : null}
          </li>
        )
      })}
      </ul>
    </div>
  )
}

function ReasoningPanel({ text, streaming }: { text: string; streaming: boolean }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  if (!text) return null
  return (
    <div
      className="rounded-md border border-border bg-muted/30"
      data-ai-chat-reasoning={streaming ? 'streaming' : 'complete'}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs font-medium hover:bg-muted/60"
      >
        {open ? (
          <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
        ) : (
          <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
        )}
        <Lightbulb className="size-3.5 text-muted-foreground" aria-hidden />
        <span>{t('ai_assistant.chat.reasoning', 'Reasoning')}</span>
        {streaming ? (
          <Loader2
            className="ml-1 size-3 animate-spin text-muted-foreground"
            aria-hidden
          />
        ) : null}
      </button>
      {open ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap border-t border-border/60 px-2 py-1.5 text-xs text-muted-foreground">
          {text}
        </pre>
      ) : null}
    </div>
  )
}

function getAttachmentImageUrl(file: AiChatMessageFile): string | null {
  if (file.id) return `/api/attachments/image/${encodeURIComponent(file.id)}`
  return file.previewUrl ?? null
}

function getAttachmentDownloadUrl(file: AiChatMessageFile): string | null {
  if (file.id) return `/api/attachments/file/${encodeURIComponent(file.id)}?download=1`
  return file.previewUrl ?? null
}

function MessageFileAttachment({ file }: { file: AiChatMessageFile }) {
  const t = useT()
  const [zoomOpen, setZoomOpen] = React.useState(false)
  const imageUrl = file.previewUrl ? getAttachmentImageUrl(file) : null
  const downloadUrl = getAttachmentDownloadUrl(file)
  const downloadLabel = t('ai_assistant.chat.downloadFile', 'Download {name}').replace(
    '{name}',
    file.name,
  )
  const zoomLabel = t('ai_assistant.chat.zoomImage', 'Open {name} preview').replace(
    '{name}',
    file.name,
  )

  if (!file.previewUrl) {
    return (
      <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs">
        <Paperclip className="size-3 shrink-0" aria-hidden />
        <span className="max-w-[180px] truncate">{file.name}</span>
        {downloadUrl ? (
          <IconButton
            asChild
            variant="ghost"
            size="xs"
            className="-mr-1 size-5 shrink-0"
          >
            <a href={downloadUrl} download={file.name} aria-label={downloadLabel}>
              <Download className="size-3" aria-hidden />
            </a>
          </IconButton>
        ) : null}
      </span>
    )
  }

  return (
    <>
      <div className="group/file relative max-w-full">
        <button
          type="button"
          className="block max-w-full rounded-md border border-border bg-muted/30 focus-visible:outline-none focus-visible:shadow-focus"
          onClick={() => setZoomOpen(true)}
          aria-label={zoomLabel}
          data-ai-chat-image-preview=""
        >
          <img
            src={file.previewUrl}
            alt={file.name}
            className="max-h-32 max-w-[200px] rounded-md object-cover"
          />
          <span className="pointer-events-none absolute right-1 top-1 inline-flex size-6 items-center justify-center rounded-md bg-background/90 text-muted-foreground opacity-0 shadow-xs transition-opacity group-hover/file:opacity-100 group-focus-within/file:opacity-100">
            <Maximize2 className="size-3.5" aria-hidden />
          </span>
        </button>
        {downloadUrl ? (
          <IconButton
            asChild
            variant="white"
            size="xs"
            className="absolute bottom-1 right-1 opacity-0 shadow-xs transition-opacity group-hover/file:opacity-100 group-focus-within/file:opacity-100"
          >
            <a
              href={downloadUrl}
              download={file.name}
              aria-label={downloadLabel}
              onClick={(event) => event.stopPropagation()}
              data-ai-chat-file-download=""
            >
              <Download className="size-3.5" aria-hidden />
            </a>
          </IconButton>
        ) : null}
      </div>

      <Dialog open={zoomOpen} onOpenChange={setZoomOpen}>
        <DialogContent className="gap-3 p-4 sm:max-w-[min(96vw,960px)]">
          <DialogHeader className="min-w-0 pr-16">
            <DialogTitle className="truncate text-sm">{file.name}</DialogTitle>
            <DialogDescription className="sr-only">
              {t('ai_assistant.chat.imagePreviewDialogDescription', 'Image preview')}
            </DialogDescription>
          </DialogHeader>
          <div className="relative flex min-h-0 items-center justify-center overflow-auto rounded-md bg-muted/30 p-2">
            <img
              src={imageUrl ?? file.previewUrl}
              alt={file.name}
              className="max-h-[75vh] max-w-full object-contain"
            />
            {downloadUrl ? (
              <IconButton
                asChild
                variant="white"
                size="sm"
                className="absolute bottom-3 right-3 shadow-xs"
              >
                <a
                  href={downloadUrl}
                  download={file.name}
                  aria-label={downloadLabel}
                  data-ai-chat-file-download=""
                >
                  <Download className="size-4" aria-hidden />
                </a>
              </IconButton>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

function MessageRow({
  message,
  registry,
  onMutationRequested,
  isOwner,
}: {
  message: AiChatMessage
  registry?: AiUiPartRegistry
  onMutationRequested?: (pendingActionId: string) => void
  /** Whether the current viewer owns the conversation. Used to label foreign user messages. */
  isOwner?: boolean | null
}) {
  const t = useT()
  const isAssistant = message.role === 'assistant'
  const isOtherUsersMessage = !isAssistant && isOwner === false
  const label = isAssistant
    ? t('ai_assistant.chat.assistantRoleLabel', 'Assistant')
    : isOtherUsersMessage
      ? t('ai_assistant.chat.ownerRoleLabel', 'Owner')
      : t('ai_assistant.chat.userRoleLabel', 'You')
  const Icon = isAssistant ? Bot : User
  const canViewRunTrace = useCanViewAiRunTrace()
  const runTraceHref =
    isAssistant && message.runId && canViewRunTrace ? buildAiRunTraceHref(message.runId) : null
  const [copied, setCopied] = React.useState(false)
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const visibleTaskPlan =
    isAssistant && message.taskPlan
      ? message.taskPlan.filter((task) => task.source === 'agent')
      : []

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleCopy = React.useCallback(async () => {
    const text = message.content
    if (!text) return
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const textarea = document.createElement('textarea')
        textarea.value = text
        textarea.setAttribute('readonly', '')
        textarea.style.position = 'absolute'
        textarea.style.left = '-9999px'
        document.body.appendChild(textarea)
        textarea.select()
        document.execCommand('copy')
        document.body.removeChild(textarea)
      }
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard API blocked (no permission, http context) — silently fail.
    }
  }, [message.content])

  return (
    <div
      className={cn(
        'group/message flex gap-3 px-3 py-2',
        isAssistant ? 'bg-muted/40 rounded-md' : '',
      )}
      data-role={message.role}
    >
      <div
        className={cn(
          'flex size-6 shrink-0 items-center justify-center rounded-full',
          isAssistant
            ? 'bg-primary/10 text-primary'
            : 'bg-secondary text-secondary-foreground',
        )}
        aria-hidden
      >
        <Icon className="size-4" />
      </div>
      <div className="min-w-0 flex-1 space-y-1 break-words">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-medium text-muted-foreground">{label}</div>
          <div className="flex items-center gap-1">
            {runTraceHref ? (
              <IconButton
                asChild
                variant="ghost"
                size="sm"
                className="opacity-0 transition-opacity group-hover/message:opacity-100 focus-visible:opacity-100"
              >
                <Link
                  href={runTraceHref}
                  aria-label={t('ai_assistant.chat.viewRunTrace', 'View run trace')}
                  title={t('ai_assistant.chat.viewRunTrace', 'View run trace')}
                  data-ai-chat-run-trace-link={message.runId}
                >
                  <Activity className="size-3.5" aria-hidden />
                </Link>
              </IconButton>
            ) : null}
            {message.content ? (
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleCopy}
                aria-label={
                  copied
                    ? t('ai_assistant.chat.copied', 'Copied')
                    : t('ai_assistant.chat.copyMessage', 'Copy message')
                }
                data-ai-chat-copy-button=""
                className="opacity-0 transition-opacity group-hover/message:opacity-100 focus-visible:opacity-100"
              >
                {copied ? (
                  <Check className="size-3.5 text-status-success-icon" aria-hidden />
                ) : (
                  <Copy className="size-3.5" aria-hidden />
                )}
              </IconButton>
            ) : null}
          </div>
        </div>
        {message.files && message.files.length > 0 ? (
          <div className="flex flex-wrap gap-2 py-1">
            {message.files.map((file, i) => (
              <MessageFileAttachment key={`${file.id ?? file.name}:${i}`} file={file} />
            ))}
          </div>
        ) : null}
        {isAssistant && message.reasoning ? (
          <ReasoningPanel
            text={message.reasoning}
            streaming={message.reasoningStreaming === true}
          />
        ) : null}
        {visibleTaskPlan.length > 0 ? (
          <AiChatTaskPlan tasks={visibleTaskPlan} />
        ) : null}
        {isAssistant && message.toolCalls && message.toolCalls.length > 0 ? (
          <ToolCallList toolCalls={message.toolCalls} />
        ) : null}
        <MessageContent content={message.content} isAssistant={isAssistant} />
        {isAssistant && registry && message.uiParts && message.uiParts.length > 0 ? (
          <MessageUiParts
            parts={message.uiParts}
            registry={registry}
            onMutationRequested={onMutationRequested}
          />
        ) : null}
      </div>
    </div>
  )
}

function MessageUiParts({
  parts,
  registry,
  onMutationRequested,
}: {
  parts: AiChatMessageUiPart[]
  registry: AiUiPartRegistry
  onMutationRequested?: (pendingActionId: string) => void
}) {
  return (
    <div className="mt-2 flex flex-col gap-2" data-ai-message-ui-parts="">
      {collectMessageCitations(parts).map((part) => (
        <AiUiPartRenderer
          key={part.key}
          part={{
            componentId: part.componentId as AiUiPartComponentId,
            payload: part.payload,
            pendingActionId: part.pendingActionId,
          }}
          registry={registry}
          onMutationRequested={onMutationRequested}
        />
      ))}
    </div>
  )
}

function UnknownUiPartPlaceholder({ componentId }: { componentId: AiUiPartComponentId }) {
  const t = useT()
  return (
    <div
      className="inline-flex items-center gap-2 rounded-full border border-dashed border-border bg-muted px-3 py-1 text-xs text-muted-foreground"
      data-ai-ui-part-placeholder={componentId}
    >
      <span>
        {t('ai_assistant.chat.uiPartPending', 'Pending UI part:')} {componentId}
      </span>
    </div>
  )
}

function AiUiPartRenderer({
  part,
  registry,
  onMutationRequested,
}: {
  part: ServerEmittedUiPartRef
  registry: AiUiPartRegistry
  onMutationRequested?: (pendingActionId: string) => void
}) {
  const Component = registry.resolve(part.componentId)
  const isReserved = isReservedAiUiPartId(part.componentId)
  React.useEffect(() => {
    if (Component) return
    if (isReserved) return
    try {
      logger.warn('No component registered for UI part', { componentId: part.componentId })
    } catch {
      // noop
    }
  }, [Component, part.componentId, isReserved])
  React.useEffect(() => {
    if (part.pendingActionId) {
      onMutationRequested?.(part.pendingActionId)
    }
  }, [part.pendingActionId, onMutationRequested])
  if (!Component) {
    return <UnknownUiPartPlaceholder componentId={part.componentId} />
  }
  return (
    <Component
      componentId={part.componentId}
      payload={part.payload}
      pendingActionId={part.pendingActionId}
    />
  )
}

function getSuggestionIcon(suggestion: AiChatSuggestion): {
  icon: React.ReactNode
  name: string
} {
  if (suggestion.icon) return { icon: suggestion.icon, name: 'custom' }
  const text = `${suggestion.label} ${suggestion.prompt}`.toLowerCase()
  const iconClassName = 'size-4 text-foreground'
  if (/\b(analy[sz]e|analysis|health|score|summary|summari[sz]e)\b/.test(text)) {
    return { icon: <ChartNoAxesCombined className={iconClassName} />, name: 'analysis' }
  }
  if (/\b(at[-\s]?risk|risk|stalled|stale|overdue|danger)\b/.test(text)) {
    return { icon: <AlertTriangle className={iconClassName} />, name: 'risk' }
  }
  if (/\bpipeline|stage|funnel\b/.test(text)) {
    return { icon: <GitBranch className={iconClassName} />, name: 'pipeline' }
  }
  if (/\bdeal|opportunit(?:y|ies)\b/.test(text)) {
    return { icon: <Handshake className={iconClassName} />, name: 'deal' }
  }
  if (/\bdata|access|record|records|schema\b/.test(text)) {
    return { icon: <Database className={iconClassName} />, name: 'data' }
  }
  if (/\bwhat can you help|help me|capabilit(?:y|ies)\b/.test(text)) {
    return { icon: <BadgeQuestionMark className={iconClassName} />, name: 'capabilities' }
  }
  if (/\bsuggest|try|idea|ideas|recommend\b/.test(text)) {
    return { icon: <Lightbulb className={iconClassName} />, name: 'ideas' }
  }
  if (/\bhow do i|how to|use this|instructions?|guide\b/.test(text)) {
    return { icon: <FileQuestion className={iconClassName} />, name: 'guide' }
  }
  if (/\bfind|search|show|list|lookup\b/.test(text)) {
    return { icon: <Search className={iconClassName} />, name: 'search' }
  }
  if (/\bactivity|activities|timeline|recent\b/.test(text)) {
    return { icon: <Activity className={iconClassName} />, name: 'activity' }
  }
  if (/\bdown|drop|declin|loss|lost\b/.test(text)) {
    return { icon: <TrendingDown className={iconClassName} />, name: 'trend-down' }
  }
  return { icon: <AiIcon className={iconClassName} />, name: 'ai' }
}

function WelcomeState({
  title,
  description,
  suggestions,
  onSuggestionClick,
}: {
  title?: string
  description?: string
  suggestions?: AiChatSuggestion[]
  onSuggestionClick: (prompt: string) => void
}) {
  const t = useT()
  const heading = title ?? t('ai_assistant.chat.welcomeTitle', 'How can I help?')
  const desc =
    description ??
    t(
      'ai_assistant.chat.welcomeDescription',
      'Ask me anything about your data. Here are some things I can do:',
    )
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-8">
      <div
        className="flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary"
        aria-hidden
      >
        <Bot className="size-6" />
      </div>
      <div className="space-y-1 text-center">
        <h3 className="text-sm font-semibold">{heading}</h3>
        <p className="text-xs text-muted-foreground">{desc}</p>
      </div>
      {suggestions && suggestions.length > 0 ? (
        <div className="flex w-full max-w-md flex-col gap-2" data-ai-chat-suggestions="">
          {suggestions.map((suggestion, index) => {
            const suggestionIcon = getSuggestionIcon(suggestion)
            return (
              <Button
                variant="outline"
                key={index}
                type="button"
                className="h-auto w-full justify-start whitespace-normal rounded-lg bg-card px-3 py-2.5 text-left text-sm"
                onClick={() => onSuggestionClick(suggestion.prompt)}
                data-ai-chat-suggestion={index}
                data-ai-chat-suggestion-icon={suggestionIcon.name}
              >
                <span className="shrink-0 text-muted-foreground" aria-hidden>
                  {suggestionIcon.icon}
                </span>
                <span>{suggestion.label}</span>
              </Button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function ContextItemsPill({ items }: { items: AiChatContextItem[] }) {
  if (items.length === 0) return null
  return (
    <div
      className="flex flex-wrap gap-1.5 border-b border-border px-3 py-2"
      data-ai-chat-context-items=""
    >
      {items.map((item, index) => (
        <span
          key={index}
          className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-xs text-secondary-foreground"
          data-ai-chat-context-item={index}
          title={item.detail}
        >
          {item.label}
        </span>
      ))}
    </div>
  )
}

/**
 * Embeddable AI chat component. Binds to the dispatcher route
 * `POST /api/ai_assistant/ai/chat?agent=<module>.<agent>` via
 * {@link createAiAgentTransport}. Phase 2 WS-A deliverable (Step 4.1).
 *
 * - Keyboard: `Enter` submits; `Shift+Enter` inserts a newline; `Escape`
 *   aborts streaming (or blurs the composer when idle).
 * - Error envelopes from the dispatcher surface as `Alert` + `onError`.
 * - UI parts render via the client-side registry; unknown parts render a
 *   neutral placeholder chip so mutation-card slots reserved for Phase 3
 *   never throw before their implementations land.
 */
export function AiChat({
  agent,
  apiPath,
  pageContext,
  attachmentIds,
  initialMessages,
  debug,
  className,
  placeholder,
  onMutationRequested,
  onError,
  registry,
  uiParts: uiPartsProp,
  debugTools,
  debugPromptSections,
  loopTrace,
  conversationId,
  suggestions,
  contextItems,
  welcomeTitle,
  welcomeDescription,
  defaultCompactFooter = false,
  headerActions,
  onConversationIdChange,
  onNewConversation,
  onConversationNotFound,
}: AiChatProps) {
  const t = useT()
  const onConversationIdChangeRef = React.useRef(onConversationIdChange)
  React.useLayoutEffect(() => {
    onConversationIdChangeRef.current = onConversationIdChange
  })
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null)
  const transcriptRef = React.useRef<HTMLDivElement | null>(null)
  const fileInputRef = React.useRef<HTMLInputElement | null>(null)
  const [input, setInput] = React.useState('')
  type PendingAttachment = {
    file: File
    attachmentId?: string
    /**
     * Base64 data URL of the image (capped by PREVIEW_DATA_URL_MAX_BYTES).
     * Stored on the local message for immediate previews; once the transcript
     * is loaded from server storage the attachment id is used to rebuild a
     * same-origin thumbnail URL.
     */
    previewDataUrl?: string
    error?: string
  }
  const [pendingFiles, setPendingFiles] = React.useState<PendingAttachment[]>([])
  const upload = useAiChatUpload()
  const isUploading = upload.busy
  const footerRef = React.useRef<HTMLDivElement | null>(null)
  const [isCompactFooter, setIsCompactFooter] = React.useState(defaultCompactFooter)

  const sessionsApi = useAiChatSessions()
  const sessionIsOwner = React.useMemo(() => {
    if (!conversationId) return null
    const matched = sessionsApi.state.sessions.find(
      (session) => session.conversationId === conversationId,
    )
    return typeof matched?.isOwner === 'boolean' ? matched.isOwner : null
  }, [conversationId, sessionsApi.state.sessions])

  const uploadedAttachmentIds = React.useMemo(
    () =>
      pendingFiles
        .map((entry) => entry.attachmentId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    [pendingFiles],
  )

  const allAttachmentIds = React.useMemo(
    () => [...(attachmentIds ?? []), ...uploadedAttachmentIds],
    [attachmentIds, uploadedAttachmentIds],
  )

  const {
    providers: modelProviders,
    allowRuntimeOverride,
    allowRuntimeModelOverride,
    defaultLabel: modelDefaultLabel,
    status: modelProvidersStatus,
    degraded: modelProvidersDegraded,
  } = useAgentModels(agent)

  const [modelPickerValue, setModelPickerValue] = React.useState<ModelPickerValue | null>(() =>
    readModelPickerValue(agent),
  )

  const effectiveModelPickerValue = React.useMemo(() => {
    if (modelProvidersStatus !== 'ready' || !allowRuntimeOverride || modelProviders.length === 0) {
      return null
    }
    if (modelPickerValue && isModelPickerValueAvailable(modelPickerValue, modelProviders)) {
      return modelPickerValue
    }
    return null
  }, [
    allowRuntimeOverride,
    modelPickerValue,
    modelProviders,
    modelProvidersStatus,
  ])

  React.useEffect(() => {
    setModelPickerValue(readModelPickerValue(agent))
  }, [agent])

  React.useEffect(() => {
    if (modelProvidersStatus !== 'ready') return
    // A degraded response lost part of its tenant-scoped narrowing, so it is not an
    // authoritative view of what this agent offers — dropping the user's stored
    // selection against it would lose a still-valid choice.
    if (modelProvidersDegraded) return
    if (!allowRuntimeModelOverride || modelProviders.length === 0) {
      if (modelPickerValue !== null) {
        setModelPickerValue(null)
        writeModelPickerValue(agent, null)
      }
      return
    }
    if (modelPickerValue && !isModelPickerValueAvailable(modelPickerValue, modelProviders)) {
      setModelPickerValue(null)
      writeModelPickerValue(agent, null)
    }
  }, [
    agent,
    allowRuntimeModelOverride,
    modelPickerValue,
    modelProviders,
    modelProvidersDegraded,
    modelProvidersStatus,
  ])

  const handleModelPickerChange = React.useCallback(
    (value: ModelPickerValue | null) => {
      setModelPickerValue(value)
      writeModelPickerValue(agent, value)
    },
    [agent],
  )

  const chat = useAiChat({
    agent,
    apiPath,
    pageContext,
    attachmentIds: allAttachmentIds.length > 0 ? allAttachmentIds : undefined,
    debug,
    initialMessages,
    onError,
    conversationId,
    initialIsOwner: sessionIsOwner,
    providerOverride: effectiveModelPickerValue?.providerId ?? null,
    modelOverride: effectiveModelPickerValue?.modelId ?? null,
    onConversationNotFound,
  })

  const isStreaming = chat.status === 'streaming'
  const isSubmitting = chat.status === 'submitting'
  const isBusy = isStreaming || isSubmitting
  const isComposerHidden = chat.isOwner === false || chat.isHydratingOwnership

  React.useEffect(() => {
    const element = footerRef.current
    if (!element || typeof ResizeObserver === 'undefined') return

    const updateCompactState = (width: number) => {
      setIsCompactFooter(width < COMPACT_FOOTER_MAX_WIDTH)
    }

    updateCompactState(element.getBoundingClientRect().width)
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      updateCompactState(entry.contentRect.width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [isComposerHidden])

  React.useEffect(() => {
    onConversationIdChangeRef.current?.(chat.conversationId)
  }, [chat.conversationId])

  // Surface a "Thinking..." placeholder so the chat does not look frozen.
  // Visible whenever ANY of the following is true while a turn is in flight:
  //   (a) we're still in the submit phase before the first stream chunk
  //   (b) streaming, but no content / reasoning / tool calls have arrived yet
  //   (c) streaming, and at least one tool call is still in `pending` state
  //       (the model is waiting on a tool result — the previous version
  //        treated `toolCalls.length > 0` as "has content" and hid the
  //        indicator the moment the first tool started, even though the
  //        model had not produced any user-visible output yet)
  //   (d) streaming, and the last visible event was a finished tool call
  //       — the model is reasoning about the result before emitting more
  //       text or kicking off the next tool
  // Once visible text/reasoning exists and no tool is pending, hide the
  // placeholder even if the network stream stays open for a tail event. That
  // avoids showing "Thinking..." under an already usable answer.
  const lastAssistant = React.useMemo(() => {
    for (let index = chat.messages.length - 1; index >= 0; index -= 1) {
      const candidate = chat.messages[index]
      if (candidate?.role === 'assistant') return candidate
    }
    return null
  }, [chat.messages])

  const trimmedContent = lastAssistant?.content?.trim() ?? ''
  const hasReasoning = !!(lastAssistant?.reasoning && lastAssistant.reasoning.length > 0)
  const toolCalls = lastAssistant?.toolCalls ?? []
  const hasPendingToolCall = toolCalls.some((call) => call.state === 'pending')
  const hasCompletedToolCall = toolCalls.some(
    (call) => call.state === 'complete' || call.state === 'error',
  )
  const hasAnyVisibleSignal = !!(
    trimmedContent || hasReasoning || toolCalls.length > 0
  )

  const assistantStreamSnapshot = React.useMemo(() => {
    if (!lastAssistant) return ''
    const toolSig = toolCalls
      .map((call) => `${call.id}:${call.state}:${call.output != null ? 1 : 0}`)
      .join('|')
    return [
      lastAssistant.id,
      lastAssistant.content?.length ?? 0,
      lastAssistant.reasoning?.length ?? 0,
      lastAssistant.reasoningStreaming ? 1 : 0,
      toolSig,
    ].join('#')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastAssistant])

  const lastSnapshotRef = React.useRef<string>('')
  const [, setStreamTick] = React.useState(0)

  React.useEffect(() => {
    if (assistantStreamSnapshot !== lastSnapshotRef.current) {
      lastSnapshotRef.current = assistantStreamSnapshot
      setStreamTick((value) => value + 1)
    }
  }, [assistantStreamSnapshot])

  const showThinkingIndicator =
    isSubmitting ||
    (isStreaming &&
      (
        !hasAnyVisibleSignal ||
        hasPendingToolCall ||
        // Tool just returned and the model hasn't started speaking yet.
        (hasCompletedToolCall && !trimmedContent)
      ))

  const activeRegistry = registry ?? defaultAiUiPartRegistry

  // Reserved UI parts. Phase 3 will populate this from the streamed response;
  // for Phase 2 WS-A it stays empty unless the host surfaces test/debug parts
  // via the optional `uiParts` prop so the registry resolution path can be
  // exercised without waiting for the runtime emitter.
  const uiParts: ServerEmittedUiPartRef[] = React.useMemo(
    () => (uiPartsProp ?? []).map((part) => ({
      componentId: part.componentId,
      payload: part.payload,
      pendingActionId: part.pendingActionId,
    })),
    [uiPartsProp],
  )

  const hasUploadingFiles = React.useMemo(
    () => pendingFiles.some((entry) => !entry.attachmentId && !entry.error),
    [pendingFiles],
  )

  const handleSendMessage = React.useCallback(
    (text: string) => {
      if (!text.trim() || isBusy || isComposerHidden) return
      // Block send while any attachment is still uploading. Without this guard
      // the message would ship with an empty attachmentIds list (the chip is
      // visible but the server hasn't returned an id yet), the model would
      // never see the file, and `setPendingFiles([])` below would erase the
      // chip — so the upload finishes into the void. Surface the wait via the
      // disabled Send button + composer hint instead.
      if (hasUploadingFiles || isUploading) return
      const filesToAttach = pendingFiles.map((entry): AiChatMessageFile => {
        const isImage = entry.file.type.startsWith('image/')
        const fallback = isImage ? URL.createObjectURL(entry.file) : undefined
        return {
          id: entry.attachmentId,
          name: entry.file.name,
          type: entry.file.type,
          previewUrl: isImage ? (entry.previewDataUrl ?? fallback) : undefined,
        }
      })
      setInput('')
      setPendingFiles([])
      void chat.sendMessage(text, filesToAttach.length > 0 ? filesToAttach : undefined)
    },
    [chat, hasUploadingFiles, isBusy, isComposerHidden, isUploading, pendingFiles],
  )

  const handleSubmit = React.useCallback(() => {
    handleSendMessage(input)
  }, [handleSendMessage, input])

  // Listen for "Fix with AI" requests dispatched by the failure variant
  // of `MutationResultCard`. Any rendered failure card can fire a custom
  // DOM event with the prompt — this side-steps having to thread a
  // sendMessage callback through the UI-part registry while keeping the
  // chat the single owner of message creation. Idempotency is handled
  // server-side: `prepareMutation` only dedupes against active `pending`
  // rows, so a retry after a terminal failure always produces a fresh
  // pending action.
  React.useEffect(() => {
    if (typeof window === 'undefined') return
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string }>).detail
      const message = detail?.message
      if (typeof message !== 'string' || message.trim().length === 0) return
      handleSendMessage(message)
    }
    window.addEventListener('om-ai-chat-fix-request', handler as EventListener)
    return () => {
      window.removeEventListener('om-ai-chat-fix-request', handler as EventListener)
    }
  }, [handleSendMessage])

  const cancelOrBlur = React.useCallback(() => {
    if (isBusy) {
      chat.cancel()
      return
    }
    textareaRef.current?.blur()
  }, [chat, isBusy])

  const handleFileSelect = React.useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? [])
      if (files.length === 0) return
      const queued: PendingAttachment[] = files.map((file) => ({ file }))
      setPendingFiles((prev) => [...prev, ...queued])
      const [previewResults, result] = await Promise.all([
        Promise.all(files.map((file) => readFileAsDataUrl(file))),
        upload.upload(files),
      ])
      // Pair upload outcomes back to chips by input INDEX, not by filename.
      // The server may sanitize the uploaded name (whitespace, unicode,
      // dangerous characters), and two files in the same batch can share a
      // name — both cases broke the previous Map-by-fileName matching and
      // left the chip stuck on the spinner forever.
      const idByIndex = new Map<number, string>()
      for (const item of result.items) {
        if (typeof item.inputIndex === 'number') idByIndex.set(item.inputIndex, item.attachmentId)
      }
      const errorByIndex = new Map<number, string>()
      for (const failure of result.failed) {
        if (typeof failure.inputIndex === 'number') errorByIndex.set(failure.inputIndex, failure.message)
      }
      setPendingFiles((prev) => {
        const next = prev.slice()
        const baseIndex = next.length - files.length
        for (let offset = 0; offset < files.length; offset += 1) {
          const index = baseIndex + offset
          if (index < 0) continue
          const entry = next[index]
          if (!entry) continue
          const dataUrl = previewResults[offset]
          const patch: PendingAttachment = {
            ...entry,
            previewDataUrl: dataUrl ?? entry.previewDataUrl,
          }
          if (!patch.attachmentId) {
            const id = idByIndex.get(offset)
            if (id) {
              patch.attachmentId = id
              patch.error = undefined
            } else {
              // Defensive fallback: if neither success nor failure carried an
              // index for this slot (older transports, partial outcome), the
              // chip would otherwise stay on the spinner. Mark it as a
              // generic error so the user can remove it and retry instead of
              // staring at a dead spinner that also blocks the Send button.
              const explicitError = errorByIndex.get(offset)
              patch.error =
                explicitError ??
                'Upload finished without a server response. Remove the file and try again.'
            }
          }
          next[index] = patch
        }
        return next
      })
      if (fileInputRef.current) fileInputRef.current.value = ''
    },
    [upload],
  )

  const removePendingFile = React.useCallback((index: number) => {
    setPendingFiles((prev) => prev.filter((_, i) => i !== index))
  }, [])

  const { handleKeyDown } = useAiShortcuts({
    onSubmit: handleSubmit,
    onCancel: cancelOrBlur,
  })

  React.useEffect(() => {
    if (isComposerHidden) return
    textareaRef.current?.focus()
  }, [isComposerHidden])

  // Sticky-bottom autoscroll: only re-pin to the bottom when the user is
  // already there (or within a small tolerance). If they have scrolled up to
  // read an earlier part of a long response, every streaming delta would
  // otherwise yank them back to the tail and make the message look truncated.
  // Tolerance is generous enough to absorb sub-pixel rounding, but tight
  // enough that an intentional scroll-up keeps the user where they want.
  const stickToBottomRef = React.useRef(true)
  const SCROLL_STICK_TOLERANCE_PX = 64

  React.useEffect(() => {
    const node = transcriptRef.current
    if (!node) return
    const handleScroll = () => {
      const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight
      stickToBottomRef.current = distanceFromBottom <= SCROLL_STICK_TOLERANCE_PX
    }
    node.addEventListener('scroll', handleScroll, { passive: true })
    return () => node.removeEventListener('scroll', handleScroll)
  }, [])

  React.useEffect(() => {
    const node = transcriptRef.current
    if (!node) return
    if (!stickToBottomRef.current) return
    node.scrollTop = node.scrollHeight
  }, [chat.messages])

  // Mark the body so floating UI surfaces (e.g. the demo feedback FAB) can
  // hide themselves while the chat is open and would otherwise overlay the
  // composer's send button. CSS lives in `apps/mercato/src/app/globals.css`
  // alongside the column-chooser precedent.
  React.useEffect(() => {
    if (typeof document === 'undefined') return
    const previous = document.body.getAttribute('data-ai-chat-open')
    document.body.setAttribute('data-ai-chat-open', 'true')
    return () => {
      if (previous === null) {
        document.body.removeAttribute('data-ai-chat-open')
      } else {
        document.body.setAttribute('data-ai-chat-open', previous)
      }
    }
  }, [])

  const handleNewConversation = React.useCallback(() => {
    chat.reset()
    onNewConversation?.()
    setInput('')
    setPendingFiles([])
    upload.reset()
    if (!isComposerHidden) {
      setTimeout(() => textareaRef.current?.focus(), 0)
    }
  }, [chat, isComposerHidden, onNewConversation, upload])

  const resolvedPlaceholder =
    placeholder ?? t('ai_assistant.chat.composerPlaceholder', 'Message the AI agent...')

  const errorStatus = mapErrorCodeToStatus(chat.error?.code)

  return (
    <section
      className={cn(
        'flex h-full min-h-[320px] min-w-0 flex-col gap-3 overflow-hidden rounded-lg border border-border bg-background p-3',
        className,
      )}
      aria-label={t('ai_assistant.chat.regionLabel', 'AI chat')}
      data-ai-chat-agent={agent}
      data-ai-chat-conversation-id={chat.conversationId}
    >
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border pb-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
          {contextItems && contextItems.length > 0 ? (
            <ContextItemsPill items={contextItems} />
          ) : (
            <span className="font-mono opacity-70" aria-hidden>
              {chat.conversationId.slice(0, 8)}
            </span>
          )}
        </div>
        {headerActions ?? null}
        <IconButton
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleNewConversation}
          disabled={isBusy}
          aria-label={t('ai_assistant.chat.newConversation', 'Start new conversation')}
          title={t('ai_assistant.chat.newConversation', 'Start new conversation')}
          data-ai-chat-new-conversation=""
        >
          <Plus className="size-4" aria-hidden />
        </IconButton>
      </div>
      <div
        ref={transcriptRef}
        role="log"
        aria-live="polite"
        aria-label={t('ai_assistant.chat.transcriptLabel', 'Chat transcript')}
        className="min-w-0 flex-1 space-y-2 overflow-y-auto overflow-x-auto pr-1"
      >
        {chat.messages.length === 0 ? (
          <WelcomeState
            title={welcomeTitle}
            description={welcomeDescription}
            suggestions={isComposerHidden ? undefined : suggestions}
            onSuggestionClick={handleSendMessage}
          />
        ) : (
          chat.messages.map((message) => (
            <MessageRow
              key={message.id}
              message={message}
              registry={activeRegistry}
              onMutationRequested={onMutationRequested}
              isOwner={chat.isOwner}
            />
          ))
        )}
        {uiParts.map((part, index) => (
          <AiUiPartRenderer
            key={`${part.componentId}-${index}`}
            part={part}
            registry={activeRegistry}
            onMutationRequested={onMutationRequested}
          />
        ))}
        {showThinkingIndicator ? (
          <div
            className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground"
            data-ai-chat-state="thinking"
          >
            <Loader2 className="size-4 animate-spin" aria-hidden />
            <span>{t('ai_assistant.chat.thinking', 'Thinking...')}</span>
          </div>
        ) : null}
      </div>

      {chat.error ? (
        <Alert status={errorStatus} data-ai-chat-error={chat.error.code ?? 'unknown'}>
          <AlertTitle>
            {resolveChatErrorTitle(chat.error.code, t)}
          </AlertTitle>
          <AlertDescription>
            {chat.error.code &&
            !['budget_tool_calls', 'budget_wall_clock', 'budget_tokens'].includes(chat.error.code) ? (
              <span className="mr-2 font-mono text-xs">{chat.error.code}</span>
            ) : null}
            {resolveChatErrorMessage(chat.error.code, chat.error.message, t)}
          </AlertDescription>
        </Alert>
      ) : null}

      {chat.isOwner === false ? (
        <div
          className="flex items-center justify-center rounded-md border border-border bg-muted/30 px-3 py-3 text-xs text-muted-foreground"
          data-ai-chat-read-only-notice=""
        >
          {t('ai_assistant.chat.readOnlyNotice', 'This is a shared conversation. You can read but not reply.')}
        </div>
      ) : null}
      {!isComposerHidden ? (
      <form
        className="flex min-w-0 flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          handleSubmit()
        }}
      >
        <Label
          htmlFor="ai-chat-composer"
          className="sr-only"
        >
          {t('ai_assistant.chat.composerLabel', 'Message composer')}
        </Label>
        {pendingFiles.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 rounded-md border border-border bg-muted/30 px-2 py-1.5" data-ai-chat-attachments="">
            {pendingFiles.map((entry, index) => (
              <span
                key={index}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-xs"
                title={entry.error ? entry.error : undefined}
                data-ai-chat-attachment-state={
                  entry.error ? 'error' : entry.attachmentId ? 'ready' : 'uploading'
                }
              >
                <Paperclip className="size-3 text-muted-foreground" aria-hidden />
                <span className="max-w-[120px] truncate">{entry.file.name}</span>
                {!entry.attachmentId && !entry.error ? (
                  <Loader2 className="size-3 animate-spin text-muted-foreground" aria-hidden />
                ) : null}
                <button
                  type="button"
                  className="ml-0.5 rounded-full p-0.5 hover:bg-muted"
                  onClick={() => removePendingFile(index)}
                  aria-label={t('ai_assistant.chat.removeFile', 'Remove file')}
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
            {isUploading ? <Loader2 className="size-3 animate-spin text-muted-foreground" aria-hidden /> : null}
          </div>
        ) : null}
        <Textarea
          id="ai-chat-composer"
          ref={textareaRef}
          value={input}
          placeholder={resolvedPlaceholder}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={handleKeyDown}
          rows={3}
          aria-label={t('ai_assistant.chat.composerLabel', 'Message composer')}
          className="min-w-0 resize-none"
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,.pdf,.doc,.docx,.txt,.csv"
          className="hidden"
          onChange={handleFileSelect}
          data-ai-chat-file-input=""
        />
        <div
          ref={footerRef}
          className="flex min-w-0 items-center justify-between gap-2"
          data-ai-chat-footer=""
          data-ai-chat-footer-compact={isCompactFooter ? 'true' : 'false'}
        >
          <div className="flex min-w-0 items-center gap-2">
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={isBusy || isUploading}
              aria-label={t('ai_assistant.chat.attachFile', 'Attach file')}
            >
              <Paperclip className="size-4" aria-hidden />
            </IconButton>
            {allowRuntimeOverride && modelProviders.length > 0 ? (
              <ModelPicker
                agentId={agent}
                value={effectiveModelPickerValue}
                onChange={handleModelPickerChange}
                availableProviders={modelProviders}
                disabled={isBusy}
                compact={isCompactFooter}
                defaultLabel={modelDefaultLabel}
                className="shrink-0"
              />
            ) : null}
            <p className={cn('text-xs text-muted-foreground', isCompactFooter && 'hidden')}>
              {hasUploadingFiles || isUploading
                ? t(
                    'ai_assistant.chat.uploadingHint',
                    'Uploading attachments… Send is disabled until they finish.',
                  )
                : t(
                    'ai_assistant.chat.shortcutHint',
                    'Press Enter to send, Shift+Enter for new line.',
                  )}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {isStreaming ? (
              <IconButton
                type="button"
                variant="outline"
                size="sm"
                onClick={() => chat.cancel()}
                aria-label={t('ai_assistant.chat.cancel', 'Cancel streaming response')}
              >
                <Square className="size-4" aria-hidden />
              </IconButton>
            ) : null}
            <Button
              type="submit"
              size="sm"
              disabled={
                isBusy ||
                isUploading ||
                hasUploadingFiles ||
                input.trim().length === 0
              }
              aria-label={
                hasUploadingFiles || isUploading
                  ? t('ai_assistant.chat.sendWaitingForUpload', 'Waiting for upload to finish…')
                  : t('ai_assistant.chat.send', 'Send message')
              }
              title={
                hasUploadingFiles || isUploading
                  ? t('ai_assistant.chat.sendWaitingForUpload', 'Waiting for upload to finish…')
                  : undefined
              }
              className={cn(isCompactFooter && 'w-8 px-0')}
            >
              <Send className="size-4" aria-hidden />
              {!isCompactFooter ? (
                <span>{t('ai_assistant.chat.send', 'Send message')}</span>
              ) : null}
            </Button>
          </div>
        </div>
      </form>
      ) : null}

      {debug ? (
        <AiChatDebugPanel
          tools={debugTools}
          promptSections={debugPromptSections}
          loopTrace={loopTrace ?? chat.lastLoopTrace ?? undefined}
          lastRequestDebug={chat.lastRequestDebug}
          lastResponseDebug={chat.lastResponseDebug}
          status={chat.status}
          errorCode={chat.error?.code}
        />
      ) : null}
    </section>
  )
}

interface DebugPanelProps {
  tools?: AiChatDebugTool[]
  promptSections?: AiChatDebugPromptSection[]
  loopTrace?: LoopTracePanelTrace
  lastRequestDebug: { url: string; body: unknown } | null
  lastResponseDebug: { status: number; text: string } | null
  status: 'idle' | 'submitting' | 'streaming'
  errorCode?: string
}

function AiChatDebugPanel({
  tools,
  promptSections,
  loopTrace,
  lastRequestDebug,
  lastResponseDebug,
  status,
  errorCode,
}: DebugPanelProps) {
  const t = useT()
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border bg-muted/60 p-2 text-xs"
      data-ai-chat-debug="true"
    >
      <div className="font-semibold">
        {t('ai_assistant.chat.debug.panelTitle', 'Debug panel')}
      </div>

      {loopTrace ? (
        <LoopTracePanel trace={loopTrace} />
      ) : null}

      <details className="rounded border border-border bg-background" data-ai-chat-debug-section="tools" open>
        <summary className="cursor-pointer px-2 py-1 font-semibold">
          {t('ai_assistant.chat.debug.toolsSection', 'Resolved tools')}
          {tools ? (
            <span className="ml-2 font-mono text-muted-foreground">({tools.length})</span>
          ) : null}
        </summary>
        <div className="px-2 pb-2">
          {tools && tools.length > 0 ? (
            <ul className="flex flex-col gap-1" data-ai-chat-debug-tools>
              {tools.map((tool) => (
                <li
                  key={tool.name}
                  className="flex flex-col rounded border border-border bg-muted/40 px-2 py-1"
                  data-ai-chat-debug-tool={tool.name}
                >
                  <span className="font-mono">{tool.name}</span>
                  {tool.displayName ? (
                    <span className="text-muted-foreground">{tool.displayName}</span>
                  ) : null}
                  <span className="mt-1 flex flex-wrap gap-2 text-muted-foreground">
                    <span>
                      {tool.isMutation
                        ? t('ai_assistant.chat.debug.toolMutation', 'mutation')
                        : t('ai_assistant.chat.debug.toolRead', 'read')}
                    </span>
                    {tool.requiredFeatures && tool.requiredFeatures.length > 0 ? (
                      <span className="font-mono">
                        [{tool.requiredFeatures.join(', ')}]
                      </span>
                    ) : (
                      <span>
                        {t('ai_assistant.chat.debug.toolNoFeatures', 'no required features')}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">
              {t(
                'ai_assistant.chat.debug.toolsEmpty',
                'No tools resolved for this agent yet.',
              )}
            </p>
          )}
        </div>
      </details>

      <details
        className="rounded border border-border bg-background"
        data-ai-chat-debug-section="promptSections"
      >
        <summary className="cursor-pointer px-2 py-1 font-semibold">
          {t('ai_assistant.chat.debug.promptSection', 'Prompt sections')}
          {promptSections ? (
            <span className="ml-2 font-mono text-muted-foreground">({promptSections.length})</span>
          ) : null}
        </summary>
        <div className="px-2 pb-2">
          {promptSections && promptSections.length > 0 ? (
            <ul className="flex flex-col gap-1" data-ai-chat-debug-prompt-sections>
              {promptSections.map((section) => (
                <li
                  key={section.id}
                  className="rounded border border-border bg-muted/40 px-2 py-1"
                  data-ai-chat-debug-prompt-section-id={section.id}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono">{section.id}</span>
                    <span className="text-muted-foreground">
                      {section.source === 'override'
                        ? t('ai_assistant.chat.debug.promptOverride', 'override')
                        : section.source === 'placeholder'
                          ? t('ai_assistant.chat.debug.promptPlaceholder', 'placeholder')
                          : t('ai_assistant.chat.debug.promptDefault', 'default')}
                    </span>
                  </div>
                  {section.text ? (
                    <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-muted-foreground">
                      {section.text}
                    </pre>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">
              {t(
                'ai_assistant.chat.debug.promptEmpty',
                'No prompt sections resolved for this agent.',
              )}
            </p>
          )}
        </div>
      </details>

      <details
        className="rounded border border-border bg-background"
        data-ai-chat-debug-section="lastRequest"
      >
        <summary className="cursor-pointer px-2 py-1 font-semibold">
          {t('ai_assistant.chat.debug.lastRequestSection', 'Last request')}
        </summary>
        <div className="px-2 pb-2">
          {lastRequestDebug ? (
            <pre
              className="max-h-40 overflow-auto whitespace-pre-wrap font-mono"
              data-ai-chat-debug-last-request
            >
              {JSON.stringify(lastRequestDebug, null, 2)}
            </pre>
          ) : (
            <p className="text-muted-foreground">
              {t(
                'ai_assistant.chat.debug.lastRequestEmpty',
                'No request has been sent yet.',
              )}
            </p>
          )}
        </div>
      </details>

      <details
        className="rounded border border-border bg-background"
        data-ai-chat-debug-section="lastResponse"
      >
        <summary className="cursor-pointer px-2 py-1 font-semibold">
          {t('ai_assistant.chat.debug.lastResponseSection', 'Last response')}
        </summary>
        <div className="px-2 pb-2">
          {lastResponseDebug ? (
            <pre
              className="max-h-40 overflow-auto whitespace-pre-wrap font-mono"
              data-ai-chat-debug-last-response
            >
              {JSON.stringify(
                { status: lastResponseDebug.status, text: lastResponseDebug.text, errorCode },
                null,
                2,
              )}
            </pre>
          ) : (
            <p className="text-muted-foreground">
              {t(
                'ai_assistant.chat.debug.lastResponseEmpty',
                'No response received yet.',
              )}
            </p>
          )}
        </div>
      </details>

      <div className="text-muted-foreground" data-ai-chat-debug-status={status}>
        {t('ai_assistant.chat.debug.statusLabel', 'Status:')}{' '}
        <span className="font-mono">{status}</span>
      </div>
    </div>
  )
}

export default AiChat
