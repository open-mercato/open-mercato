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
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'

type Props = {
  open: boolean
  onOpenChange: (next: boolean) => void
  mcpUrl: string
}

type ApiKeyResponse = {
  id: string
  name: string
  keyPrefix: string
  secret?: string
}

export default function McpConfigDialog({ open, onOpenChange, mcpUrl }: Props) {
  const t = useT()
  const [apiKey, setApiKey] = useState<string | null>(null)
  const [copiedConfig, setCopiedConfig] = useState(false)
  const [copiedKey, setCopiedKey] = useState(false)
<<<<<<< HEAD
  const [error, setError] = useState<string | null>(null)

  const generateApiKey = async () => {
    setIsGenerating(true)
    setError(null)
    try {
      // Use the dedicated MCP-key endpoint so the key inherits the current
      // user's roles/ACL. A raw POST /api/api_keys/keys assigns no roles, which
      // produced a key with zero features (the MCP server then exposes only
      // `context_whoami`).
      const res = await apiCall<ApiKeyResponse>('/api/ai_assistant/mcp-key', {
        method: 'POST',
        body: JSON.stringify({
          name: `MCP Config - ${new Date().toLocaleDateString()}`,
          description: 'Generated from AI Assistant settings for MCP client',
        }),
      })
      if (res.ok && res.result?.secret) {
        setApiKey(res.result.secret)
      } else {
        setError(t('ai_assistant.mcp.error.failed'))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('ai_assistant.mcp.error.failed'))
    } finally {
      setIsGenerating(false)
    }
  }
=======
  const clear = React.useCallback(() => {
    setApiKey(null)
    setCopiedConfig(false)
    setCopiedKey(false)
  }, [])
  const { generate, reset, copy, error, isGenerating } = useCredentialDialog(open, clear)
  const generateApiKey = () => generate(async signal => {
    const { ok, result } = await apiCall<ApiKeyResponse>('/api/ai_assistant/mcp-key', {
      method: 'POST',
      signal,
      body: JSON.stringify({
        name: 'MCP Config - ' + (formatDisplayDate(new Date(), locale) ?? new Date().toISOString().slice(0, 10)),
        description: 'Generated from AI Assistant settings for MCP client',
      }),
    })
    const secret = result?.secret
    return ok && secret ? () => setApiKey(secret) : null
  }, t('ai_assistant.mcp.error.failed'))
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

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

  const handleKeyDown = useDialogKeyHandler({ onCancel: handleClose })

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
              disabled={isGenerating}
              className="gap-1.5"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isGenerating ? 'animate-spin' : ''}`} />
              {apiKey ? t('ai_assistant.mcp.generateNew') : t('ai_assistant.mcp.generateApiKey')}
            </Button>
          </div>

          {error && (
            <div className="flex items-center gap-2 text-sm text-destructive">
              <AlertTriangle className="h-4 w-4" />
              {error}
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
