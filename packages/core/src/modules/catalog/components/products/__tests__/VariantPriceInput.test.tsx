/** @jest-environment jsdom */

import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { I18nProvider } from "@open-mercato/shared/lib/i18n/context";
import { VariantPriceInput } from "../VariantPriceInput";

describe("VariantPriceInput", () => {
  it("keeps every keystroke while the form commits an older amount", () => {
    const onAmountChange = jest.fn();
    const { rerender } = render(<VariantPriceInput amount="" locale="pl" onAmountChange={onAmountChange} />);
    const input = screen.getByRole<HTMLInputElement>("textbox");
    input.focus();

    for (const character of "12,50") {
      fireEvent.input(input, { target: { value: input.value + character } });
      if (character === ",") {
        rerender(<VariantPriceInput amount="12" locale="pl" onAmountChange={onAmountChange} />);
      }
    }

    expect(onAmountChange.mock.calls).toEqual([["1"], ["12"], ["12,"], ["12,5"], ["12,50"]]);
    expect(input.value).toBe("12,50");
    rerender(<VariantPriceInput amount="12,50" locale="pl" onAmountChange={onAmountChange} />);
    expect(input.value).toBe("12,50");
  });

  it("rejects negative values and publishes cleared and malformed amounts", () => {
    const onAmountChange = jest.fn();
    const { rerender } = render(<VariantPriceInput amount="12,50" locale="pl" onAmountChange={onAmountChange} />);
    const input = screen.getByRole<HTMLInputElement>("textbox");

    fireEvent.input(input, { target: { value: "-12,50" } });
    expect(input.value).toBe("12,50");
    expect(onAmountChange).not.toHaveBeenCalled();

    fireEvent.input(input, { target: { value: "abc" } });
    fireEvent.input(input, { target: { value: "" } });
    expect(onAmountChange.mock.calls).toEqual([["abc"], [""]]);

    rerender(<VariantPriceInput amount="9.95" locale="pl" onAmountChange={onAmountChange} />);
    expect(input.value).toBe("9,95");
  });

  it("keeps a cleared draft while an earlier non-empty edit commits and stays empty on blur", () => {
    const onAmountChange = jest.fn();
    const { rerender } = render(<VariantPriceInput amount="" locale="pl" onAmountChange={onAmountChange} />);
    const input = screen.getByRole<HTMLInputElement>("textbox");
    input.focus();

    fireEvent.input(input, { target: { value: "1" } });
    fireEvent.input(input, { target: { value: "" } });
    rerender(<VariantPriceInput amount="1" locale="pl" onAmountChange={onAmountChange} />);
    expect(input.value).toBe("");
    fireEvent.blur(input);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("0,00");
  });

  it("displays saved prices and placeholders using the I18nProvider locale and currency precision", () => {
    const onAmountChange = jest.fn();
    const { rerender } = render(
      <I18nProvider locale="pl" dict={{}}>
        <VariantPriceInput amount="246.0000" currencyCode="PLN" onAmountChange={onAmountChange} />
      </I18nProvider>,
    );
    const input = screen.getByRole<HTMLInputElement>("textbox");
    expect(input.value).toBe("246,00");
    expect(input.placeholder).toBe("0,00");

    // Rejecting a negative edit restores the formatted display value, not raw storage padding.
    fireEvent.input(input, { target: { value: "-246,00" } });
    expect(input.value).toBe("246,00");
    expect(onAmountChange).not.toHaveBeenCalled();

    // Switching currency/locale while unfocused reformats without emitting edits.
    rerender(
      <I18nProvider locale="pl" dict={{}}>
        <VariantPriceInput amount="246.0000" currencyCode="KWD" onAmountChange={onAmountChange} />
      </I18nProvider>,
    );
    expect(input.value).toBe("246,000");
    expect(input.placeholder).toBe("0,000");

    rerender(
      <I18nProvider locale="pl" dict={{}}>
        <VariantPriceInput amount="246.5000" currencyCode="JPY" onAmountChange={onAmountChange} />
      </I18nProvider>,
    );
    expect(input.value).toBe("246,5");
    expect(input.placeholder).toBe("0");

    rerender(
      <I18nProvider locale="en" dict={{}}>
        <VariantPriceInput amount="246.0000" currencyCode="USD" onAmountChange={onAmountChange} />
      </I18nProvider>,
    );
    expect(input.value).toBe("246.00");
    expect(input.placeholder).toBe("0.00");
    expect(onAmountChange).not.toHaveBeenCalled();
  });

  it("formats valid edits on blur without mutating the draft and leaves partial/invalid edits intact", () => {
    const onAmountChange = jest.fn();
    render(
      <VariantPriceInput
        amount="12345678901234.123456789012345678"
        currencyCode="ETH"
        locale="pl"
        onAmountChange={onAmountChange}
      />,
    );
    const input = screen.getByRole<HTMLInputElement>("textbox");
    expect(input.value).toBe("12345678901234,123456789012345678");
    expect(input.placeholder).toBe("0,00");

    input.focus();
    fireEvent.blur(input);
    expect(input.value).toBe("12345678901234,123456789012345678");
    expect(onAmountChange).not.toHaveBeenCalled();

    input.focus();
    fireEvent.input(input, { target: { value: "246,5" } });
    expect(input.value).toBe("246,5");
    fireEvent.blur(input);
    expect(input.value).toBe("246,50");
    expect(onAmountChange.mock.calls).toEqual([["246,5"]]);

    input.focus();
    fireEvent.input(input, { target: { value: "12," } });
    fireEvent.blur(input);
    expect(input.value).toBe("12,");
    expect(onAmountChange.mock.calls).toEqual([["246,5"], ["12,"]]);
  });

  it("ignores changes and applies disabled/readOnly attributes when non-editable", () => {
    const onAmountChange = jest.fn();
    render(
      <VariantPriceInput
        amount="99.50"
        currencyCode="EUR"
        locale="en"
        disabled
        readOnly
        onAmountChange={onAmountChange}
      />,
    );
    const input = screen.getByRole<HTMLInputElement>("textbox");
    expect(input.value).toBe("99.50");
    expect(input).toBeDisabled();
    expect(input).toHaveAttribute("readonly");

    fireEvent.input(input, { target: { value: "150.00" } });
    expect(onAmountChange).not.toHaveBeenCalled();
  });
});
