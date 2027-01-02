"use client";

import * as React from "react";
import { useOptionalLocale } from "@open-mercato/shared/lib/i18n/context";
import { Input } from "@open-mercato/ui/primitives/input";
import {
  formatVariantPriceDisplay,
  formatVariantPricePlaceholder,
} from "./variantForm";

type VariantPriceInputProps = {
  id?: string;
  className?: string;
  amount: string;
  currencyCode?: string | null;
  locale?: string;
  disabled?: boolean;
  readOnly?: boolean;
  onAmountChange: (amount: string) => void;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
};

export function VariantPriceInput({
  id,
  className = "min-w-0 flex-1",
  amount,
  currencyCode,
  locale,
  disabled = false,
  readOnly = false,
  onAmountChange,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedBy,
}: VariantPriceInputProps) {
  const contextLocale = useOptionalLocale();
  const effectiveLocale = locale ?? contextLocale ?? "en";
  const displayAmount = formatVariantPriceDisplay(amount, currencyCode, effectiveLocale);
  const placeholder = formatVariantPricePlaceholder(currencyCode, effectiveLocale);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const draftAmountRef = React.useRef(amount);
  const displayedValueRef = React.useRef(displayAmount);
  const editedWhileFocusedRef = React.useRef(false);

  React.useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;

    const isFocused = input.ownerDocument.activeElement === input;
    if (isFocused && editedWhileFocusedRef.current) return;

    if (input.value !== displayAmount) input.value = displayAmount;
    draftAmountRef.current = amount;
    displayedValueRef.current = displayAmount;
  }, [amount, displayAmount]);

  return (
    <Input
      ref={inputRef}
      id={id}
      className={className}
      type="text"
      inputMode="decimal"
      disabled={disabled}
      readOnly={readOnly}
      aria-invalid={ariaInvalid}
      aria-describedby={ariaDescribedBy}
      defaultValue={displayAmount}
      onChange={(event) => {
        if (disabled || readOnly) return;
        const input = event.currentTarget;
        const nextAmount = input.value;
        if (nextAmount.trim().startsWith("-")) {
          input.value = displayedValueRef.current;
          return;
        }
        draftAmountRef.current = nextAmount;
        displayedValueRef.current = nextAmount;
        editedWhileFocusedRef.current = true;
        onAmountChange(nextAmount);
      }}
      onBlur={(event) => {
        editedWhileFocusedRef.current = false;
        const formatted = formatVariantPriceDisplay(
          draftAmountRef.current,
          currencyCode,
          effectiveLocale,
        );
        if (event.currentTarget.value !== formatted) {
          event.currentTarget.value = formatted;
        }
        displayedValueRef.current = formatted;
      }}
      placeholder={placeholder}
    />
  );
}
