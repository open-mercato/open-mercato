"use client"

import * as React from 'react'
import * as SelectPrimitive from '@radix-ui/react-select'
import { Check, ChevronDown, ChevronUp } from 'lucide-react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@open-mercato/shared/lib/utils'
import { useContentSecurityPolicyNonce } from '../theme/ContentSecurityPolicyProvider'
import {
  PopupOwnerProvider,
  markClosingPopupEscapeEvent,
  useMergedRef,
  usePopupLayerRef,
  usePopupOwnerRef,
} from '../hooks/closingPopupEscape'

const selectTriggerVariants = cva(
  'inline-flex w-full items-center justify-between gap-2 rounded-field border border-input bg-control shadow-xs transition-colors outline-none placeholder:text-muted-foreground hover:border-muted-foreground/50 focus:outline-none focus-visible:outline-none focus-visible:shadow-focus focus-visible:border-foreground disabled:cursor-not-allowed disabled:bg-bg-disabled disabled:border-border-disabled disabled:shadow-none disabled:hover:bg-bg-disabled disabled:text-text-disabled disabled:data-[placeholder]:text-text-disabled disabled:[&_svg]:text-text-disabled aria-[invalid=true]:border-destructive aria-[invalid=true]:focus-visible:border-destructive data-[placeholder]:text-muted-foreground [&>span:not([data-slot=select-trigger-leading])]:line-clamp-1 [&>[data-slot=select-trigger-leading]+span]:min-w-0 [&>[data-slot=select-trigger-leading]+span]:flex-1 [&>[data-slot=select-trigger-leading]+span]:text-left [&_svg]:pointer-events-none [&_svg:not([class*=size-])]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      size: {
        32: 'h-8 px-2 text-sm [&_svg:not([class*=size-])]:size-5',
        36: 'h-9 px-3 text-sm [&_svg:not([class*=size-])]:size-5',
        40: 'h-10 rounded-lg px-3 text-sm [&_svg:not([class*=size-])]:size-5',
        xs: 'h-7 px-2 text-xs',
        sm: 'h-8 px-2 text-xs',
        default: 'h-9 px-3 text-sm',
        lg: 'h-10 px-3 text-sm',
      },
    },
    defaultVariants: {
      size: 'default',
    },
  }
)

export type SelectTriggerProps = React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger> &
  VariantProps<typeof selectTriggerVariants>

const SelectTrigger = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  SelectTriggerProps
>(({ className, size, children, onKeyDown, ...props }, ref) => {
  const ownerRef = usePopupOwnerRef()
  const mergedRef = useMergedRef(ref, ownerRef)
  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>) => {
      onKeyDown?.(event)
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent?.isComposing) {
        event.preventDefault()
      }
    },
    [onKeyDown],
  )
  return (
    <SelectPrimitive.Trigger
      ref={mergedRef}
      onKeyDown={handleKeyDown}
      className={cn(selectTriggerVariants({ size }), className)}
      data-slot="select-trigger"
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <ChevronDown className="text-muted-foreground" aria-hidden="true" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  )
})
SelectTrigger.displayName = SelectPrimitive.Trigger.displayName

/**
 * Leading visual slot inside a `SelectTrigger` — render flags, avatars,
 * provider logos, brand marks, or company icons before the `<SelectValue>`.
 *
 * Mirrors the Type variants in the Figma DS (Basic / Country / Avatar /
 * Provider / Brand / Company — Figma `Select [1.1]`, node `270:1085`).
 *
 * Render inside `SelectTrigger`, BEFORE the `<SelectValue>`:
 *
 * ```tsx
 * <SelectTrigger>
 *   <SelectTriggerLeading><Avatar size="sm" label={user.name} /></SelectTriggerLeading>
 *   <SelectValue placeholder="Select user" />
 * </SelectTrigger>
 * ```
 *
 * Sizing follows the trigger: icons render `size-4`, images render `size-5`
 * by default — pass your own classes on the inner element when you need a
 * different visual size (e.g. country flags `h-3 w-4`).
 */
const SelectTriggerLeading = React.forwardRef<
  HTMLSpanElement,
  React.HTMLAttributes<HTMLSpanElement>
>(({ className, children, ...props }, ref) => (
  <span
    ref={ref}
    data-slot="select-trigger-leading"
    aria-hidden="true"
    className={cn(
      'flex shrink-0 items-center justify-center',
      '[&>svg]:size-4 [&>svg]:shrink-0 [&>img]:size-5 [&>img]:shrink-0',
      className
    )}
    {...props}
  >
    {children}
  </span>
))
SelectTriggerLeading.displayName = 'SelectTriggerLeading'

const SelectScrollUpButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollUpButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollUpButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollUpButton
    ref={ref}
    className={cn('flex cursor-default items-center justify-center py-1 text-muted-foreground', className)}
    {...props}
  >
    <ChevronUp className="size-4" aria-hidden="true" />
  </SelectPrimitive.ScrollUpButton>
))
SelectScrollUpButton.displayName = SelectPrimitive.ScrollUpButton.displayName

const SelectScrollDownButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollDownButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollDownButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollDownButton
    ref={ref}
    className={cn('flex cursor-default items-center justify-center py-1 text-muted-foreground', className)}
    {...props}
  >
    <ChevronDown className="size-4" aria-hidden="true" />
  </SelectPrimitive.ScrollDownButton>
))
SelectScrollDownButton.displayName = SelectPrimitive.ScrollDownButton.displayName

const SelectContent = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = 'popper', sideOffset = 4, onEscapeKeyDown, ...props }, ref) => {
  const ownerRef = usePopupOwnerRef()
  const contentRef = React.useRef<HTMLElement | null>(null)
  const mergedRef = usePopupLayerRef(ref, contentRef, ownerRef)
  const handleEscapeKeyDown = React.useCallback(
    (event: KeyboardEvent) => {
      onEscapeKeyDown?.(event)
      markClosingPopupEscapeEvent(event, contentRef.current, ownerRef?.current)
    },
    [onEscapeKeyDown, ownerRef],
  )
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        ref={mergedRef}
        position={position}
        sideOffset={sideOffset}
        onEscapeKeyDown={handleEscapeKeyDown}
        className={cn(
          'relative z-popover min-w-[8rem] overflow-hidden rounded-md border border-input bg-popover text-popover-foreground shadow-md outline-none',
          'data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2',
          position === 'popper' && 'w-full min-w-[var(--radix-select-trigger-width)]',
          className
        )}
        {...props}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          nonce={useContentSecurityPolicyNonce()}
          className={cn(
            'p-1 max-h-(--radix-select-content-available-height) overflow-y-auto',
            position === 'popper' && 'w-full min-w-(--radix-select-trigger-width)'
          )}
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  )
})
SelectContent.displayName = SelectPrimitive.Content.displayName

const SelectLabel = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Label
    ref={ref}
    className={cn(
      'px-2 pt-2 pb-1 text-xs text-muted-foreground',
      'select-none',
      className
    )}
    {...props}
  />
))
SelectLabel.displayName = SelectPrimitive.Label.displayName

export type SelectItemProps = React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item> & {
  leading?: React.ReactNode
}

const SelectItem = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Item>,
  SelectItemProps
>(({ className, children, leading, ...props }, ref) => (
  <SelectPrimitive.Item
    ref={ref}
    className={cn(
      'relative flex min-h-8 w-full cursor-default select-none items-center gap-2 rounded-md px-2 py-1 text-sm outline-none transition-colors',
      'focus:bg-muted focus:text-foreground',
      'data-[state=checked]:bg-muted/70 data-[state=checked]:text-foreground',
      'data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
      '[&_svg]:pointer-events-none [&_svg:not([class*=size-])]:size-4 [&_svg]:shrink-0',
      className
    )}
    {...props}
  >
    {leading ? <SelectItemLeading>{leading}</SelectItemLeading> : null}
    <SelectPrimitive.ItemText asChild>
      <span className="flex min-w-0 flex-1 items-center gap-2 truncate">
        {children}
      </span>
    </SelectPrimitive.ItemText>
    <SelectPrimitive.ItemIndicator className="ml-auto flex shrink-0 items-center justify-center">
      <Check className="size-4 text-foreground" aria-hidden="true" />
    </SelectPrimitive.ItemIndicator>
  </SelectPrimitive.Item>
))
SelectItem.displayName = SelectPrimitive.Item.displayName

/**
 * Leading visual slot inside a `SelectItem` — mirror of `SelectTriggerLeading`
 * for dropdown rows. Compose with the DS `Avatar`, country flag images, or
 * `lucide-react` icons.
 *
 * Render inside the `<SelectItem>` children, before the row label:
 *
 * ```tsx
 * <SelectItem value="us">
 *   <SelectItemLeading><span className="h-3 w-4 rounded-sm overflow-hidden">🇺🇸</span></SelectItemLeading>
 *   United States
 * </SelectItem>
 * ```
 *
 * Pass `leading` to `SelectItem` to keep its visual outside `ItemText`.
 * Radix copies ItemText into an empty SelectValue; excluding the leading visual
 * avoids duplicating an explicitly rendered SelectTriggerLeading.
 */
const SelectItemLeading = React.forwardRef<
  HTMLSpanElement,
  React.HTMLAttributes<HTMLSpanElement>
>(({ className, children, ...props }, ref) => (
  <span
    ref={ref}
    data-slot="select-item-leading"
    aria-hidden="true"
    className={cn(
      'flex shrink-0 items-center justify-center',
      '[&>svg]:size-4 [&>svg]:shrink-0 [&>img]:size-5 [&>img]:shrink-0',
      className
    )}
    {...props}
  >
    {children}
  </span>
))
SelectItemLeading.displayName = 'SelectItemLeading'

const SelectSeparator = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Separator
    ref={ref}
    className={cn('-mx-1 my-1 h-px bg-border', className)}
    {...props}
  />
))
SelectSeparator.displayName = SelectPrimitive.Separator.displayName

/**
 * Wraps Radix `Select.Root` to absorb the controlled/uncontrolled transition
 * many call sites trigger by passing `value={x || undefined}`. React fires
 * "Select is changing from uncontrolled to controlled" the moment value flips
 * from undefined to a defined string, and Radix's internal state ends up in
 * an inconsistent shape (dropdown flashes, selections no-op). Coercing
 * `undefined` → `''` keeps Radix in stable controlled mode for the lifetime
 * of the component while preserving "no selection" semantics — Radix simply
 * matches no SelectItem and `SelectValue` falls back to the placeholder.
 */
const Select = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Root>
>(({ value, defaultValue, onValueChange, ...props }, _ref) => {
  const isControlled = value !== undefined || onValueChange !== undefined
  if (!isControlled) {
    return (
      <PopupOwnerProvider>
        <SelectPrimitive.Root defaultValue={defaultValue} {...props} />
      </PopupOwnerProvider>
    )
  }
  return (
    <PopupOwnerProvider>
      <SelectPrimitive.Root
        value={value ?? ''}
        onValueChange={onValueChange}
        {...props}
      />
    </PopupOwnerProvider>
  )
}) as unknown as typeof SelectPrimitive.Root
;(Select as React.ComponentType).displayName = 'Select'
const SelectGroup = SelectPrimitive.Group
const SelectValue = SelectPrimitive.Value

export {
  Select,
  SelectGroup,
  SelectValue,
  SelectTrigger,
  SelectTriggerLeading,
  SelectContent,
  SelectLabel,
  SelectItem,
  SelectItemLeading,
  SelectSeparator,
  SelectScrollUpButton,
  SelectScrollDownButton,
  selectTriggerVariants,
}
