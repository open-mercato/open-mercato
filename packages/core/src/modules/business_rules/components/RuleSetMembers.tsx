"use client"

import * as React from 'react'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { buildMemberReorderUpdates, computeNextMemberSequence } from './utils/memberOrder'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Plus, ChevronUp, ChevronDown, X } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'

export { buildMemberReorderUpdates, computeNextMemberSequence } from './utils/memberOrder'

type Member = {
  id: string
  ruleId: string
  ruleName: string
  ruleType: string
  sequence: number
  enabled: boolean
}

type RuleOption = {
  deletedAt?: string | null
  id: string
  ruleId: string
  ruleName: string
  ruleType: string
}

type RuleSetMembersProps = {
  members: Member[]
  onAdd: (ruleId: string, sequence: number) => Promise<void | boolean>
  onReorder?: (updates: Array<{ memberId: string; sequence: number }>) => Promise<void>
  onUpdate: (memberId: string, updates: { sequence?: number; enabled?: boolean }) => Promise<void>
  onRemove: (memberId: string, ruleName: string) => Promise<void>
}

export function RuleSetMembers({ members, onAdd, onUpdate, onRemove, onReorder }: RuleSetMembersProps) {
  const t = useT()
  const orgScopeVersion = useOrganizationScopeVersion()
  const [showAddForm, setShowAddForm] = React.useState(false)
  const [selectedRuleId, setSelectedRuleId] = React.useState('')
  const [sequence, setSequence] = React.useState(() => computeNextMemberSequence(members))
  const [pending, setPending] = React.useState(false)
  const pendingRef = React.useRef(false)

  const withPending = async (operation: () => Promise<void>) => {
    if (pendingRef.current) return
    pendingRef.current = true
    setPending(true)
    try {
      await operation()
    } finally {
      pendingRef.current = false
      setPending(false)
    }
  }

  // Fetch available rules
  const { data: availableRules } = useQuery({
    queryKey: ['business-rules', 'rules-list', orgScopeVersion],
    enabled: showAddForm,
    queryFn: async ({ signal }) => {
      const result = await apiCall<{ items: RuleOption[] }>(
        '/api/business_rules/rules?page=1&pageSize=100&sortField=ruleName&sortDir=asc',
        { signal },
      )
      if (!result.ok) {
        throw new Error(t('business_rules.errors.fetchFailed'))
      }
      return result.result?.items || []
    },
  })

  // Filter out already added rules (memoized to avoid re-computation on every render)
  const rulesNotInSet = React.useMemo(() => {
    const memberRuleIds = new Set(members.map(m => m.ruleId))
    return availableRules?.filter(r => !r.deletedAt && !memberRuleIds.has(r.id)) || []
  }, [members, availableRules])

  const openAddForm = () => {
    setSequence(computeNextMemberSequence(members))
    setShowAddForm(true)
  }

  const handleAdd = async () => {
    if (!selectedRuleId) return
    if (await onAdd(selectedRuleId, sequence) === false) return
    setSelectedRuleId('')
    setSequence(computeNextMemberSequence(members) + 1)
    setShowAddForm(false)
  }

  const applyReorder = async (fromIndex: number, toIndex: number) => {
    const updates = buildMemberReorderUpdates(members, fromIndex, toIndex)
    if (!updates.length) return
    if (onReorder) return onReorder(updates)
    for (const update of updates) {
      await onUpdate(update.memberId, { sequence: update.sequence })
    }
  }

  return (
    <div className="space-y-4">
      {/* Members List */}
      {members.length === 0 ? (
        <div className="text-center py-8 text-muted-foreground">
          <p>{t('business_rules.sets.members.empty')}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {members.map((member, index) => (
            <div
              key={member.id}
              className="flex items-center gap-3 p-3 bg-muted rounded border border-border"
            >
              {/* Order Controls */}
              <div className="flex flex-col gap-1">
                <IconButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => withPending(() => applyReorder(index, index - 1))}
                  disabled={index === 0 || pending}
                  aria-label={t('common.moveUp')}
                >
                  <ChevronUp className="w-4 h-4" />
                </IconButton>
                <IconButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => withPending(() => applyReorder(index, index + 1))}
                  disabled={index === members.length - 1 || pending}
                  aria-label={t('common.moveDown')}
                >
                  <ChevronDown className="w-4 h-4" />
                </IconButton>
              </div>

              {/* Sequence Number */}
              <div className="flex items-center justify-center w-8 h-8 bg-status-info-bg text-status-info-text rounded font-mono text-sm font-medium">
                {member.sequence}
              </div>

              {/* Rule Info */}
              <div className="flex-1">
                <div className="font-medium">{member.ruleName}</div>
                <div className="text-xs text-muted-foreground font-mono">{member.ruleId}</div>
              </div>

              {/* Rule Type Badge */}
              <div className="px-2 py-1 bg-muted text-muted-foreground text-xs rounded font-medium">
                {member.ruleType}
              </div>

              {/* Enabled Toggle */}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => withPending(() => onUpdate(member.id, { enabled: !member.enabled }))}
                className={`px-2 py-1 rounded text-xs font-medium cursor-pointer ${
                  member.enabled
                    ? 'bg-status-success-bg text-status-success-text hover:bg-status-success-bg/80'
                    : 'bg-muted text-muted-foreground hover:bg-muted/50'
                }`}
                title={t('business_rules.sets.members.actions.toggleEnabled')}
              >
                {member.enabled ? t('common.enabled') : t('common.disabled')}
              </Button>

              {/* Remove Button */}
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => withPending(() => onRemove(member.id, member.ruleName))}
                className="p-1.5 text-muted-foreground hover:text-status-error-text hover:bg-status-error-bg rounded transition-colors"
                aria-label={t('common.remove')}
              >
                <X className="w-4 h-4" />
              </IconButton>
            </div>
          ))}
        </div>
      )}

      {/* Add Rule Form */}
      {showAddForm ? (
        <div className="p-4 bg-status-info-bg border border-status-info-border rounded space-y-3">
          <div className="flex items-end gap-3">
            <div className="flex-1">
              <label className="block text-sm font-medium text-foreground mb-1">
                {t('business_rules.sets.members.form.selectRule')}
              </label>
              <Select
                disabled={pending}
                value={selectedRuleId || undefined}
                onValueChange={(value) => setSelectedRuleId(value ?? '')}
              >
                <SelectTrigger>
                  <SelectValue placeholder={t('business_rules.sets.members.form.selectRulePlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {rulesNotInSet.map((rule) => (
                    <SelectItem key={rule.id} value={rule.id}>
                      {rule.ruleName} ({rule.ruleId})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="w-32">
              <label className="block text-sm font-medium text-foreground mb-1">
                {t('business_rules.sets.members.form.sequence')}
              </label>
              <Input
                type="number"
                disabled={pending}
                value={sequence}
                onChange={(e) => setSequence(parseInt(e.target.value, 10) || 0)}
                min={0}
              />
            </div>
          </div>

          <div className="flex gap-2">
            <Button type="button" onClick={() => withPending(handleAdd)} disabled={pending || !selectedRuleId} size="sm">
              {t('business_rules.sets.members.actions.add')}
            </Button>
            <Button
              type="button"
              disabled={pending}
              onClick={() => {
                setShowAddForm(false)
                setSelectedRuleId('')
                setSequence(computeNextMemberSequence(members))
              }}
              variant="outline"
              size="sm"
            >
              {t('common.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <Button type="button" onClick={openAddForm} disabled={pending} variant="outline" size="sm">
          <Plus className="w-4 h-4 mr-2" />
          {t('business_rules.sets.members.actions.addRule')}
        </Button>
      )}

      {/* Help Text */}
      <div className="text-xs text-muted-foreground space-y-1">
        <p>
          <strong>{t('business_rules.sets.members.help.ordering')}:</strong>{' '}
          {t('business_rules.sets.members.help.orderingDescription')}
        </p>
        <p>
          <strong>{t('business_rules.sets.members.help.enabled')}:</strong>{' '}
          {t('business_rules.sets.members.help.enabledDescription')}
        </p>
      </div>
    </div>
  )
}
