'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { AgentMirror, SecurityPosture } from './types'

type Props = {
  mirror: AgentMirror | null
  security?: SecurityPosture | null
}

function MirrorRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-1 sm:grid-cols-3">
      <dt className="text-sm font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm sm:col-span-2">{value}</dd>
    </div>
  )
}

/** Read-only view of the ElevenLabs agent configuration. ElevenLabs owns these values. */
export function AgentMirrorPanel({ mirror, security }: Props) {
  const t = useT()
  if (!mirror) {
    return (
      <Alert status="information">
        <AlertDescription>{t('elevenlabs.mirror.empty', 'No configuration snapshot yet. Refresh to read it from ElevenLabs.')}</AlertDescription>
      </Alert>
    )
  }
  const empty = t('elevenlabs.mirror.notSet', 'Not set')
  return (
    <div className="space-y-4">
      <Alert status="information">
        <AlertTitle>{t('elevenlabs.mirror.readOnlyTitle', 'Managed in ElevenLabs')}</AlertTitle>
        <AlertDescription>
          {t('elevenlabs.mirror.readOnlyBody', 'Prompt, voice, language and model are edited in ElevenLabs. Open Mercato only mirrors them.')}
        </AlertDescription>
      </Alert>
      <dl className="space-y-3">
        <MirrorRow label={t('elevenlabs.mirror.name', 'Agent name')} value={mirror.name ?? empty} />
        <MirrorRow label={t('elevenlabs.mirror.agentId', 'Agent ID')} value={<code className="text-xs">{mirror.agentId}</code>} />
        <MirrorRow label={t('elevenlabs.mirror.language', 'Language')} value={mirror.language ?? empty} />
        <MirrorRow label={t('elevenlabs.mirror.llm', 'Model')} value={mirror.llm ?? empty} />
        <MirrorRow label={t('elevenlabs.mirror.voice', 'Voice')} value={mirror.voiceId ?? empty} />
        <MirrorRow
          label={t('elevenlabs.mirror.maxDuration', 'Max call duration')}
          value={mirror.maxDurationSeconds ? t('elevenlabs.common.seconds', '{count} s', { count: mirror.maxDurationSeconds }) : empty}
        />
        <MirrorRow label={t('elevenlabs.mirror.firstMessage', 'First message')} value={mirror.firstMessage ?? empty} />
        <MirrorRow
          label={t('elevenlabs.mirror.prompt', 'System prompt')}
          value={
            mirror.prompt
              ? <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md border bg-muted p-3 text-xs">{mirror.prompt}</pre>
              : empty
          }
        />
        <MirrorRow
          label={t('elevenlabs.mirror.tools', 'Tools on the agent')}
          value={t('elevenlabs.mirror.toolCount', '{count} tools', { count: mirror.toolIds.length })}
        />
        <MirrorRow
          label={t('elevenlabs.mirror.knowledgeBase', 'Knowledge base documents')}
          value={String(mirror.knowledgeBaseCount)}
        />
        <MirrorRow label={t('elevenlabs.mirror.version', 'Version')} value={mirror.versionId ?? empty} />
        {security ? (
          <MirrorRow
            label={t('elevenlabs.mirror.security', 'Security')}
            value={
              <div className="flex flex-wrap gap-2">
                <StatusBadge variant={security.authEnabled ? 'success' : 'warning'} dot>
                  {security.authEnabled
                    ? t('elevenlabs.mirror.authOn', 'Signed calls required')
                    : t('elevenlabs.mirror.authOff', 'Public calls allowed')}
                </StatusBadge>
                <StatusBadge variant={security.enabledOverrides.length ? 'warning' : 'success'} dot>
                  {security.enabledOverrides.length
                    ? t('elevenlabs.mirror.overridesOn', '{count} caller overrides enabled', { count: security.enabledOverrides.length })
                    : t('elevenlabs.mirror.overridesOff', 'Caller overrides disabled')}
                </StatusBadge>
              </div>
            }
          />
        ) : null}
      </dl>
    </div>
  )
}

export default AgentMirrorPanel
