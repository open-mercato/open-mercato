"use client"

import * as React from 'react'
import { useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { cn } from '@open-mercato/shared/lib/utils'
import { Input, type InputProps } from './input'
import { Tag } from './tag'

export type TagInputProps = {
  value?: string[]
  onChange?: (value: string[]) => void
  placeholder?: string
  size?: 'sm' | 'default' | 'lg'
  disabled?: boolean
  maxTags?: number
  validate?: (tag: string) => boolean | string
  separator?: string | RegExp
  allowDuplicates?: boolean
  className?: string
  id?: string
  name?: string
  'aria-label'?: string
  'aria-invalid'?: boolean
  /**
   * Optional right-side icon for the input row (e.g. info-circle, search). Mirrors
   * the Figma `Tag Input` Filled state with `Right Icon=true`.
   */
  rightIcon?: InputProps['rightIcon']
  /**
   * Builds the accessible label for each tag's remove (×) button. Lets callers
   * localize the action; defaults to the English `Remove {tag}`.
   */
  removeTagLabel?: (tag: string) => string
  /**
   * Overrides the limit message shown when `maxTags` is reached (both the status
   * hint when full and the alert shown when additions overflow). Defaults to the
   * translated generic `ui.tagInput.maxTagsReached`.
   */
  maxTagsMessage?: string
  /**
   * Overrides the placeholder shown while the input is disabled because `maxTags`
   * has been reached. Defaults to the translated generic `ui.tagInput.maxTagsPlaceholder`.
   */
  maxTagsPlaceholder?: string
  /**
   * Controls the text typed but not yet committed as a tag, so a caller can act on
   * it (for example on submit). Uncontrolled when omitted.
   */
  inputValue?: string
  onInputValueChange?: (text: string) => void
}

const fallbackTranslate = createTranslator({})

type SplitPart = { raw: string; start: number; end: number }

type AppendOutcome =
  | { kind: 'skip' }
  | { kind: 'limit' }
  | { kind: 'error'; errorText: string | null }
  | { kind: 'added'; next: string[] }

function splitWithOffsets(text: string, splitter: RegExp): SplitPart[] {
  const flags = splitter.flags.includes('g') ? splitter.flags : `${splitter.flags}g`
  const re = new RegExp(splitter.source, flags)
  const parts: SplitPart[] = []
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      if (re.lastIndex >= text.length) break
      if (re.unicode || (re as RegExp & { unicodeSets?: boolean }).unicodeSets) {
        const codePoint = text.codePointAt(re.lastIndex)
        re.lastIndex += codePoint !== undefined && codePoint > 0xffff ? 2 : 1
      } else {
        re.lastIndex += 1
      }
      continue
    }
    parts.push({ raw: text.slice(cursor, match.index), start: cursor, end: match.index })
    cursor = match.index + match[0].length
  }
  parts.push({ raw: text.slice(cursor), start: cursor, end: text.length })
  return parts
}

function combineErrors(validationError: string | null, limitError: string | undefined): string | null {
  if (validationError && limitError && validationError !== limitError) {
    return `${validationError} — ${limitError}`
  }
  return limitError ?? validationError
}

function findLastNonEmptyOverflowEnd(parts: SplitPart[], firstIndex: number, trailing: SplitPart): number {
  if (trailing.raw.trim().length > 0) {
    return trailing.start + trailing.raw.trimEnd().length
  }
  for (let index = parts.length - 1; index >= firstIndex; index--) {
    if (parts[index].raw.trim().length > 0) {
      return parts[index].start + parts[index].raw.trimEnd().length
    }
  }
  return trailing.end
}

function defaultRemoveTagLabel(tag: string): string {
  return `Remove ${tag}`
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildSplitter(separator: string | RegExp): RegExp {
  if (separator instanceof RegExp) {
    return separator.flags.includes('g')
      ? separator
      : new RegExp(separator.source, `${separator.flags}g`)
  }
  return new RegExp(escapeRegExp(separator), 'g')
}

export const TagInput = React.forwardRef<HTMLInputElement, TagInputProps>(
  (
    {
      value: valueProp,
      onChange,
      placeholder,
      size = 'default',
      disabled = false,
      maxTags,
      validate,
      separator = ',',
      allowDuplicates = false,
      className,
      id,
      name,
      'aria-label': ariaLabel,
      'aria-invalid': ariaInvalid,
      rightIcon,
      removeTagLabel = defaultRemoveTagLabel,
      maxTagsMessage,
      maxTagsPlaceholder,
      inputValue,
      onInputValueChange,
    },
    ref,
  ) => {
    const t = useOptionalT() ?? fallbackTranslate
    const [internalValue, setInternalValue] = React.useState<string[]>([])
    const [validationError, setValidationError] = React.useState<string | null>(null)
    const [limitErrorActive, setLimitErrorActive] = React.useState(false)
    const rootRef = React.useRef<HTMLDivElement>(null)
    const inputRef = React.useRef<HTMLInputElement | null>(null)
    const focusBeforeChange = React.useRef<Element | null>(null)
    const limitId = React.useId()
    const errorId = React.useId()
    // Track DOM-originated text values reported through onInputValueChange so a
    // deferred React commit echoing an earlier keystroke never overwrites newer
    // characters already typed in the DOM input.
    const pendingEchoesRef = React.useRef<string[]>([])
    const prevInputValueRef = React.useRef<string | undefined>(inputValue)

    const isControlled = valueProp !== undefined
    const value = isControlled ? (valueProp as string[]) : internalValue
    const latestValueRef = React.useRef<string[]>(value)

    React.useLayoutEffect(() => {
      latestValueRef.current = value
    }, [value])

    const limitReached = typeof maxTags === 'number' && value.length >= maxTags
    const resolvedMaxTagsMessage =
      typeof maxTags === 'number'
        ? maxTagsMessage ?? t('ui.tagInput.maxTagsReached', 'Tag limit reached ({max})', { max: maxTags })
        : undefined
    const resolvedMaxTagsPlaceholder =
      typeof maxTags === 'number'
        ? maxTagsPlaceholder ?? t('ui.tagInput.maxTagsPlaceholder', 'Limit reached ({max})', { max: maxTags })
        : undefined
    const error = combineErrors(validationError, limitErrorActive && limitReached ? resolvedMaxTagsMessage : undefined)
    const describedBy = error ? errorId : limitReached && resolvedMaxTagsMessage ? limitId : undefined

    const setMergedInputRef = React.useCallback(
      (node: HTMLInputElement | null) => {
        inputRef.current = node
        if (typeof ref === 'function') ref(node)
        else if (ref) ref.current = node
      },
      [ref],
    )

    React.useLayoutEffect(() => {
      if (inputValue === undefined) {
        prevInputValueRef.current = undefined
        pendingEchoesRef.current.length = 0
        return
      }
      const prevProp = prevInputValueRef.current
      prevInputValueRef.current = inputValue
      const queue = pendingEchoesRef.current
      const echoIndex = queue.indexOf(inputValue)
      if (echoIndex !== -1) {
        queue.splice(0, echoIndex + 1)
        return
      }
      if (
        inputRef.current &&
        inputRef.current.value !== inputValue &&
        (prevProp !== inputValue || queue.length === 0)
      ) {
        queue.length = 0
        inputRef.current.value = inputValue
      }
    }, [inputValue])

    React.useLayoutEffect(() => {
      const previous = focusBeforeChange.current
      focusBeforeChange.current = null
      const root = rootRef.current
      if (!previous || !root || disabled) return

      const { activeElement, body } = root.ownerDocument
      if (activeElement !== previous && activeElement !== body) return
      const disabledInput = previous.matches('[data-slot="tag-input-field"]:disabled')
      const removedButton = !previous.isConnected && previous.matches('[data-slot="tag-remove"]')
      if (!disabledInput && !removedButton) return

      const target = limitReached
        ? '[data-slot="tag"]:last-child [data-slot="tag-remove"]'
        : '[data-slot="tag-input-field"]'
      root.querySelector<HTMLElement>(target)?.focus()
    }, [disabled, limitReached, value])

    const setInputText = React.useCallback(
      (next: string, syncDom = true) => {
        if (syncDom && inputRef.current && inputRef.current.value !== next) {
          inputRef.current.value = next
        }
        if (onInputValueChange) {
          if (inputValue !== undefined) {
            pendingEchoesRef.current.push(next)
            if (pendingEchoesRef.current.length > 128) {
              pendingEchoesRef.current.splice(0, pendingEchoesRef.current.length - 128)
            }
          }
          onInputValueChange(next)
        }
      },
      [inputValue, onInputValueChange],
    )

    const commitValue = React.useCallback(
      (next: string[]) => {
        const root = rootRef.current
        const activeElement = root?.ownerDocument.activeElement
        focusBeforeChange.current = activeElement && root?.contains(activeElement) ? activeElement : null
        latestValueRef.current = next
        if (!isControlled) setInternalValue(next)
        onChange?.(next)
      },
      [isControlled, onChange],
    )

    const appendToList = React.useCallback(
      (current: string[], rawTag: string): AppendOutcome => {
        const tag = rawTag.trim()
        if (!tag) return { kind: 'skip' }
        if (!allowDuplicates && current.includes(tag)) return { kind: 'skip' }
        if (typeof maxTags === 'number' && current.length >= maxTags) return { kind: 'limit' }
        if (validate) {
          const result = validate(tag)
          if (result !== true) return { kind: 'error', errorText: result === false ? null : result }
        }
        return { kind: 'added', next: [...current, tag] }
      },
      [allowDuplicates, maxTags, validate],
    )

    const tryAddManyTags = React.useCallback(
      (
        rawTags: string[],
      ): { next: string[]; firstOverflowIndex: number | null; limitReached: boolean; pendingError: string | null } => {
        const current = latestValueRef.current
        let acc = current
        let pendingError: string | null = null
        let firstOverflowIndex: number | null = null
        for (let index = 0; index < rawTags.length; index++) {
          const outcome = appendToList(acc, rawTags[index])
          if (outcome.kind === 'skip') continue
          if (outcome.kind === 'limit') {
            if (firstOverflowIndex === null) firstOverflowIndex = index
            continue
          }
          if (outcome.kind === 'error') {
            pendingError = outcome.errorText
            continue
          }
          acc = outcome.next
        }
        if (acc !== current) commitValue(acc)
        if (pendingError !== null) setValidationError(pendingError)
        else if (acc !== current) setValidationError(null)
        return {
          next: acc,
          firstOverflowIndex,
          limitReached: typeof maxTags === 'number' && acc.length >= maxTags,
          pendingError,
        }
      },
      [appendToList, commitValue, maxTags],
    )

    const removeTagAt = React.useCallback(
      (index: number, expectedTag?: string) => {
        const current = latestValueRef.current
        let targetIndex = index
        if (
          expectedTag !== undefined &&
          (targetIndex < 0 || targetIndex >= current.length || current[targetIndex] !== expectedTag)
        ) {
          targetIndex = current.indexOf(expectedTag)
        }
        if (targetIndex < 0 || targetIndex >= current.length) return
        const next = current.slice(0, targetIndex).concat(current.slice(targetIndex + 1))
        commitValue(next)
        setValidationError(null)
        setLimitErrorActive(false)
      },
      [commitValue],
    )

    const splitter = React.useMemo(() => buildSplitter(separator), [separator])

    const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
      const text = event.target.value
      const parts = splitWithOffsets(text, splitter)
      if (parts.length > 1) {
        const trailingPart = parts.pop()!
        const result = tryAddManyTags(parts.map((part) => part.raw))
        const trailing = trailingPart.raw
        if (result.firstOverflowIndex !== null) {
          const firstOverflowPart = parts[result.firstOverflowIndex]
          const leadingWs = firstOverflowPart.raw.length - firstOverflowPart.raw.trimStart().length
          const overflowStart = firstOverflowPart.start + leadingWs
          const overflowEnd = findLastNonEmptyOverflowEnd(parts, result.firstOverflowIndex, trailingPart)
          setInputText(text.slice(overflowStart, overflowEnd), true)
          setLimitErrorActive(true)
          return
        }
        if (result.limitReached && trailing.trim().length > 0) {
          const isDuplicate = !allowDuplicates && result.next.includes(trailing.trim())
          if (!isDuplicate) {
            const overflowStart = trailingPart.start + trailing.search(/\S/)
            const overflowEnd = trailingPart.start + trailing.trimEnd().length
            setInputText(text.slice(overflowStart, overflowEnd), true)
            setLimitErrorActive(true)
            return
          }
        }
        setLimitErrorActive(false)
        setInputText(result.limitReached ? '' : trailing, true)
        return
      }
      setInputText(text, false)
      if (validationError) setValidationError(null)
      if (limitErrorActive) setLimitErrorActive(false)
    }

    const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
      const currentText = inputRef.current?.value ?? inputValue ?? ''
      if (event.key === 'Enter') {
        event.preventDefault()
        const current = latestValueRef.current
        const outcome = appendToList(current, currentText)
        if (outcome.kind === 'limit') {
          setLimitErrorActive(true)
          return
        }
        if (outcome.kind === 'error') {
          setValidationError(outcome.errorText)
          setLimitErrorActive(false)
          return
        }
        if (outcome.kind === 'added') {
          setValidationError(null)
          setLimitErrorActive(false)
          commitValue(outcome.next)
        }
        setInputText('', true)
        return
      }
      if (event.key === 'Backspace' && currentText.length === 0 && latestValueRef.current.length > 0) {
        event.preventDefault()
        removeTagAt(latestValueRef.current.length - 1)
      }
    }

    return (
      <div ref={rootRef} className={cn('flex w-full flex-col gap-1', className)} data-slot="tag-input">
        <Input
          ref={setMergedInputRef}
          type="text"
          size={size}
          id={id}
          name={name}
          defaultValue={inputValue ?? ''}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          placeholder={limitReached ? resolvedMaxTagsPlaceholder : placeholder}
          disabled={disabled || limitReached}
          aria-label={ariaLabel}
          aria-describedby={describedBy}
          aria-invalid={ariaInvalid || Boolean(error) || undefined}
          rightIcon={rightIcon}
          data-slot="tag-input-field"
        />
        {value.length > 0 ? (
          <div
            className="flex flex-wrap items-center gap-2 pt-1"
            data-slot="tag-input-chips"
          >
            {value.map((tag, index) => (
              <Tag
                key={`${tag}-${index}`}
                variant="default"
                shape="square"
                disabled={disabled}
                onRemove={() => removeTagAt(index, tag)}
                removeAriaLabel={removeTagLabel(tag)}
              >
                {tag}
              </Tag>
            ))}
          </div>
        ) : null}
        {error ? (
          <p
            id={errorId}
            className="text-xs text-status-error-text"
            role="alert"
            data-slot="tag-input-error"
          >
            {error}
          </p>
        ) : limitReached && resolvedMaxTagsMessage ? (
          <p
            id={limitId}
            className="text-xs text-muted-foreground"
            role="status"
            data-slot="tag-input-limit"
          >
            {resolvedMaxTagsMessage}
          </p>
        ) : null}
      </div>
    )
  },
)

TagInput.displayName = 'TagInput'
