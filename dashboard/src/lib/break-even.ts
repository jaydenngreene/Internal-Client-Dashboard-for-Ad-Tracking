// Overview break-even color (2026-12-16): the ROAS at which ads stop losing money on product
// cost, payment fees and fulfillment (never the agency fee). Green at or above
// it, red below, same colors as the Creative tab, always with the words.
export function breakEvenStatus(roas: number | null | undefined, breakEven: number | null | undefined, known: boolean | undefined) {
  if (!known || breakEven == null || !(breakEven > 0)) {
    return { status: null, note: "Break-even unknown: set product costs in Settings" } as const;
  }
  if (roas == null || !Number.isFinite(roas)) return { status: null, note: `Break-even ${breakEven.toFixed(2)}x` } as const;
  return roas >= breakEven
    ? ({ status: "good", note: `Above break-even (${breakEven.toFixed(2)}x)` } as const)
    : ({ status: "bad", note: `Below break-even (${breakEven.toFixed(2)}x)` } as const);
}
