'use client'

import * as React from 'react'
import { useState } from 'react'
import { useCredentialDialog } from './useCredentialDialog'
import { Copy, RefreshCw, AlertTriangle, Check, Settings } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { SUDO_CHALLENGE_ENDPOINT, SUDO_VERIFY_ENDPOINT } from '@open-mercato/shared/lib/auth/sudo'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'

type Props = {
  open: boolean
  onOpenChange: (next: boolean) => void
  mcpUrl: string
}

type ApiKeyResponse = {
  id?: string
  name?: string
  keyPrefix?: string
  secret?: string
  error?: string
  targetIdentifier?: string
  challengeUrl?: string
  message?: string
}

type SudoInitiateResponse = {
  required: boolean
  sessionId?: string
  method?: 'password' | 'mfa'
  availableMfaMethods?: Array<{ type: string; label: string; icon: string }>
}

type SudoVerifyResponse = {
  sudoToken?: string
  error?: string
}

type PendingSudoChallenge = {
  sessionId: string
  targetIdentifier: string
  method: 'password' | 'mfa'
  availableMfaMethods: Array<{ type: string; label: string; icon: string }>
}

export default function McpConfigDialog({ open, onOpenChange, mcpUrl }: Props) {
  const t = useT()
  const locale = useLocale()
  const [apiKey, setApiKey] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [sudoChallenge, setSudoChallenge] = useState<PendingSudoChallenge | null>(null)
  const [sudoCode, setSudoCode] = useState('')
  const [sudoProvider, setSudoProvider] = useState('')
  const [sudoError, setSudoError] = useState<string | null>(null)
  const [isVerifyingSudo, setIsVerifyingSudo] = useState(false)
  const [copiedConfig, setCopiedConfig] = useState(false)
  const [copiedKey, setCopiedKey] = useState(false)
  const sudoAbortRef = React.useRef<AbortController | null>(null)
  const clear = React.useCallback(() => {
    sudoAbortRef.current?.abort()
    sudoAbortRef.current = null
    setApiKey(null)
    setPassword('')
    setSudoChallenge(null)
    setSudoCode('')
    setSudoProvider('')
    setSudoError(null)
    setIsVerifyingSudo(false)
    setCopiedConfig(false)
    setCopiedKey(false)
  }, [])
  React.useEffect(() => () => {
    sudoAbortRef.current?.abort()
    sudoAbortRef.current = null
  }, [])
  const { generate, reset, copy, error, isGenerating } = useCredentialDialog(open, clear)
  const isBusy = isGenerating || isVerifyingSudo

  const requestKeyWithOptionalSudo = async (signal: AbortSignal, sudoToken?: string) => {
    const headers: Record<string, string> = { 'x-om-forbidden-redirect': '0' }
    if (sudoToken) headers['x-sudo-token'] = sudoToken
    return apiCall<ApiKeyResponse>('/api/ai_assistant/mcp-key', {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify({
        name: 'MCP Config - ' + (formatDisplayDate(new Date(), locale) ?? new Date().toISOString().slice(0, 10)),
        description: 'Generated from AI Assistant settings for MCP client',
        ...(password ? { password } : {}),
      }),
    })
  }

  const generateApiKey = () => generate(async signal => {
    setSudoError(null)
    const { ok, status, result } = await requestKeyWithOptionalSudo(signal)
    if (ok && result?.secret) {
      const secret = result.secret
      return () => {
        setApiKey(secret)
        setPassword('')
        setSudoChallenge(null)
        setSudoCode('')
        setSudoError(null)
      }
    }
    if (status === 403 && result?.error === 'sudo_required') {
      const targetIdentifier = result.targetIdentifier || 'api_keys.create'
      const initRes = await apiCall<SudoInitiateResponse>(result.challengeUrl || SUDO_CHALLENGE_ENDPOINT, {
        method: 'POST',
        signal,
        headers: { 'x-om-forbidden-redirect': '0' },
        body: JSON.stringify({ targetIdentifier }),
      })
      if (initRes.ok && initRes.result?.required && initRes.result.sessionId && initRes.result.method) {
        const methods = initRes.result.availableMfaMethods ?? []
        return () => {
          setSudoChallenge({
            sessionId: initRes.result!.sessionId!,
            targetIdentifier,
            method: initRes.result!.method!,
            availableMfaMethods: methods,
          })
          setSudoProvider(methods[0]?.type ?? '')
          setSudoCode('')
          setSudoError(null)
        }
      }
    }
    return null
  }, t('ai_assistant.mcp.error.failed'))

  const verifySudoAndGenerate = async () => {
    if (!sudoChallenge || isBusy || !sudoCode.trim()) return
    setIsVerifyingSudo(true)
    setSudoError(null)
    sudoAbortRef.current?.abort()
    const controller = new AbortController()
    sudoAbortRef.current = controller
    try {
      const verifyPayload: Record<string, unknown> = {
        sessionId: sudoChallenge.sessionId,
        targetIdentifier: sudoChallenge.targetIdentifier,
        methodType: sudoChallenge.method === 'mfa' ? sudoProvider : 'password',
        payload: sudoChallenge.method === 'mfa'
          ? { code: sudoCode }
          : { password: sudoCode },
      }
      const verifyRes = await apiCall<SudoVerifyResponse>(SUDO_VERIFY_ENDPOINT, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'x-om-forbidden-redirect': '0' },
        body: JSON.stringify(verifyPayload),
      })
      if (controller.signal.aborted) return
      if (!verifyRes.ok || !verifyRes.result?.sudoToken) {
        setSudoError(t('ai_assistant.mcp.error.sudoFailed', 'Verification failed. Unable to generate API key.'))
        return
      }
      const { ok, result } = await requestKeyWithOptionalSudo(controller.signal, verifyRes.result.sudoToken)
      if (controller.signal.aborted) return
      if (ok && result?.secret) {
        setApiKey(result.secret)
        setPassword('')
        setSudoChallenge(null)
        setSudoCode('')
        setSudoError(null)
        return
      }
      setSudoError(t('ai_assistant.mcp.error.sudoFailed', 'Verification failed. Unable to generate API key.'))
    } catch {
      if (controller.signal.aborted) return
      setSudoError(t('ai_assistant.mcp.error.sudoFailed', 'Verification failed. Unable to generate API key.'))
    } finally {
      if (sudoAbortRef.current === controller) {
        sudoAbortRef.current = null
      }
      setIsVerifyingSudo(false)
    }
  }

  const cancelSudoChallenge = () => {
    sudoAbortRef.current?.abort()
    sudoAbortRef.current = null
    setSudoChallenge(null)
    setSudoCode('')
    setIsVerifyingSudo(false)
    setSudoError(t('ai_assistant.mcp.error.sudoCancelled', 'Verification cancelled.'))
  }

  const mcpConfig = {
    mcpServers: {
      'open-mercato': {
        type: 'http',
        url: `${mcpUrl}/mcp`,
        headers: {
          'x-api-key': apiKey || 'omk_xxxx.yyyy...',
        },
      },
    },
  }

  const configJson = JSON.stringify(mcpConfig, null, 2)

  const copyConfig = () => copy(configJson, setCopiedConfig)
  const copyKey = () => copy(apiKey, setCopiedKey)

  const handleClose = () => {
    reset()
    onOpenChange(false)
  }

  const handleKeyDown = useDialogKeyHandler({
    onConfirm: () => {
      if (sudoChallenge) {
        if (sudoCode.trim()) void verifySudoAndGenerate()
      } else {
        void generateApiKey()
      }
    },
    onCancel: () => {
      if (sudoChallenge) {
        cancelSudoChallenge()
      } else {
        handleClose()
      }
    },
    disabled: isBusy,
  })

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent onKeyDown={handleKeyDown} className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Settings className="h-5 w-5" />
            {t('ai_assistant.mcp.title')}
          </DialogTitle>
          <DialogDescription>
            {t('ai_assistant.mcp.description')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Config JSON */}
          <div className="relative">
            <pre className="bg-muted/50 rounded-lg p-4 text-xs font-mono overflow-x-auto border">
              {configJson}
            </pre>
          </div>

          {/* Password confirmation for key generation */}
          {!sudoChallenge && (
            <div className="space-y-1.5">
              <label htmlFor="mcp-key-password" className="text-sm font-medium">
                {t('ai_assistant.mcp.passwordLabel', 'Confirm password')}
              </label>
              <Input
                id="mcp-key-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={t('ai_assistant.mcp.passwordPlaceholder', 'Enter your account password')}
                disabled={isBusy}
              />
            </div>
          )}

          {/* Step-up sudo verification for passwordless / MFA accounts */}
          {sudoChallenge && (
            <div className="space-y-3 rounded-lg border p-3">
              <p className="text-sm font-medium">
                {t('ai_assistant.mcp.sudoTitle', 'Verify your identity')}
              </p>
              <div className="space-y-1.5">
                <label htmlFor="mcp-key-sudo-code" className="text-sm font-medium">
                  {sudoChallenge.method === 'mfa'
                    ? t('ai_assistant.mcp.sudoCodeLabel', 'Verification code')
                    : t('ai_assistant.mcp.passwordLabel', 'Confirm password')}
                </label>
                <Input
                  id="mcp-key-sudo-code"
                  type={sudoChallenge.method === 'mfa' ? 'text' : 'password'}
                  autoComplete={sudoChallenge.method === 'mfa' ? 'one-time-code' : 'current-password'}
                  value={sudoCode}
                  onChange={(event) => setSudoCode(event.target.value)}
                  placeholder={
                    sudoChallenge.method === 'mfa'
                      ? t('ai_assistant.mcp.sudoCodePlaceholder', 'Enter verification code')
                      : t('ai_assistant.mcp.passwordPlaceholder', 'Enter your account password')
                  }
                  disabled={isBusy}
                />
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="default"
                  size="sm"
                  onClick={verifySudoAndGenerate}
                  disabled={isBusy || !sudoCode.trim()}
                >
                  {t('ai_assistant.mcp.sudoVerify', 'Verify & generate key')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={cancelSudoChallenge}
                  disabled={isBusy}
                >
                  {t('ai_assistant.mcp.sudoCancel', 'Cancel')}
                </Button>
              </div>
            </div>
          )}

          {/* API Key Section */}
          <div className="flex items-center gap-3 flex-wrap">
            <span className="text-sm text-muted-foreground">{t('ai_assistant.mcp.apiKeyLabel')}</span>
            {apiKey ? (
              <>
                <code className="text-xs bg-muted px-2 py-1 rounded font-mono truncate max-w-[200px]">
                  {apiKey.slice(0, 16)}...
                </code>
                <Button variant="outline" size="sm" onClick={copyKey} className="gap-1.5">
                  {copiedKey ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedKey ? t('ai_assistant.mcp.copied') : t('ai_assistant.mcp.copyKey')}
                </Button>
              </>
            ) : (
              <span className="text-sm text-muted-foreground italic">{t('ai_assistant.mcp.notGenerated')}</span>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={generateApiKey}
              disabled={isBusy || sudoChallenge !== null}
              className="gap-1.5"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} />
              {apiKey ? t('ai_assistant.mcp.generateNew') : t('ai_assistant.mcp.generateApiKey')}
            </Button>
          </div>

          {(error || sudoError) && (
            <div className="flex items-center gap-2 text-sm text-destructive">
              <AlertTriangle className="h-4 w-4" />
              {error ?? sudoError}
            </div>
          )}

          {apiKey && (
            <div className="flex items-start gap-2 p-3 bg-status-warning-bg rounded-lg border border-status-warning-border">
              <AlertTriangle className="h-4 w-4 text-status-warning-icon mt-0.5 shrink-0" />
              <p className="text-sm text-status-warning-text">
                {t('ai_assistant.mcp.saveKeyWarning')}
              </p>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={handleClose}>
            {t('ai_assistant.mcp.close')}
          </Button>
          <Button onClick={copyConfig} className="gap-1.5">
            {copiedConfig ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            {copiedConfig ? t('ai_assistant.mcp.copied') : t('ai_assistant.mcp.copyConfig')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
