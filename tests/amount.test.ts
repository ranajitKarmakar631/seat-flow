import { describe, expect, it } from "vitest";
import { sumMinorUnits, toSafeMinorUnitNumber } from "../src/shared/money.js";

describe("money calculations", () => {
  it("sums integer minor units without floating-point rounding", () => {
    expect(sumMinorUnits(["1999", "2500", "1"])).toBe(4500n);
  });

  it("handles large totals exactly", () => {
    expect(sumMinorUnits(["9007199254740000", "10"])).toBe(9007199254740010n);
  });

  it("rejects values that cannot safely be converted to a JavaScript number", () => {
    expect(() => toSafeMinorUnitNumber(9007199254740992n)).toThrow(RangeError);
  });
});
