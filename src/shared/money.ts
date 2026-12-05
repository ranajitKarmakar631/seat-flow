/** Sum integer currency minor units without JavaScript floating-point rounding. */
export function sumMinorUnits(values: Array<string | number | bigint>): bigint {
  return values.reduce<bigint>((total, value) => total + BigInt(value), 0n);
}

export function toSafeMinorUnitNumber(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(
      "Currency amount is outside the supported safe integer range",
    );
  }
  return Number(value);
}
