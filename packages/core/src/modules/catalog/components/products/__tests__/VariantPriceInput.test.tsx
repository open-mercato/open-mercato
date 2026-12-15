/** @jest-environment jsdom */

import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { VariantPriceInput } from "../VariantPriceInput";

describe("VariantPriceInput", () => {
  it("keeps every keystroke while the form commits an older amount", () => {
    const onAmountChange = jest.fn();
    const { rerender } = render(<VariantPriceInput amount="" onAmountChange={onAmountChange} />);
    const input = screen.getByRole<HTMLInputElement>("textbox");
    input.focus();

    for (const character of "12,50") {
      fireEvent.input(input, { target: { value: input.value + character } });
      if (character === ",") {
        rerender(<VariantPriceInput amount="12" onAmountChange={onAmountChange} />);
      }
    }

    expect(onAmountChange.mock.calls).toEqual([["1"], ["12"], ["12,"], ["12,5"], ["12,50"]]);
    expect(input.value).toBe("12,50");
    rerender(<VariantPriceInput amount="12,50" onAmountChange={onAmountChange} />);
    expect(input.value).toBe("12,50");
  });

  it("rejects negative values and publishes cleared and malformed amounts", () => {
    const onAmountChange = jest.fn();
    const { rerender } = render(<VariantPriceInput amount="12,50" onAmountChange={onAmountChange} />);
    const input = screen.getByRole<HTMLInputElement>("textbox");

    fireEvent.input(input, { target: { value: "-12,50" } });
    expect(input.value).toBe("12,50");
    expect(onAmountChange).not.toHaveBeenCalled();

    fireEvent.input(input, { target: { value: "abc" } });
    fireEvent.input(input, { target: { value: "" } });
    expect(onAmountChange.mock.calls).toEqual([["abc"], [""]]);

    rerender(<VariantPriceInput amount="9.95" onAmountChange={onAmountChange} />);
    expect(input.value).toBe("9.95");
  });

  it("keeps a cleared draft while an earlier non-empty edit commits", () => {
    const onAmountChange = jest.fn();
    const { rerender } = render(<VariantPriceInput amount="" onAmountChange={onAmountChange} />);
    const input = screen.getByRole<HTMLInputElement>("textbox");
    input.focus();

    fireEvent.input(input, { target: { value: "1" } });
    fireEvent.input(input, { target: { value: "" } });
    rerender(<VariantPriceInput amount="1" onAmountChange={onAmountChange} />);
    expect(input.value).toBe("");
  });
});
