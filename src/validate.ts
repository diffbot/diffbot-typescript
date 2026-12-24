/** Range checks for numbers. The SDK rejects an out-of-range number; it never clamps or drops one. */
import { ValidationError } from "./errors.js";

/** The longest delay a JavaScript timer can hold; a longer one fires at once. */
export const MAX_TIMER_MS = 2_147_483_647;

interface NumberRange {
  min: number;
  max?: number;
  integer?: boolean;
  /** A documented special value outside the range, e.g. `-1`. */
  special?: number;
}

/** Throws `ValidationError` unless `value` is `undefined` or a number in range, which NaN and the infinities never are. */
export function checkNumber(name: string, value: unknown, range: NumberRange): void {
  if (value === undefined) return;
  const { min, max = Number.MAX_SAFE_INTEGER, integer = false, special } = range;
  if (typeof value === "number") {
    if (value === special) return;
    if (value >= min && value <= max && (!integer || Number.isInteger(value))) return;
  }
  const kind = integer ? "an integer" : "a finite number";
  const upper = max === Number.MAX_SAFE_INTEGER ? "" : ` and at most ${max.toString()}`;
  const other = special === undefined ? "" : `, or ${special.toString()}`;
  const got = typeof value === "number" ? value.toString() : typeof value;
  throw new ValidationError(`${name} must be ${kind} of at least ${min.toString()}${upper}${other}; got ${got}`);
}

/** A request timeout in ms. */
export function checkTimeout(name: string, value: unknown): void {
  checkNumber(name, value, { min: 1, max: MAX_TIMER_MS, integer: true });
}

/** A wait in ms, which may be zero. */
export function checkDelay(name: string, value: unknown): void {
  checkNumber(name, value, { min: 0, max: MAX_TIMER_MS });
}
