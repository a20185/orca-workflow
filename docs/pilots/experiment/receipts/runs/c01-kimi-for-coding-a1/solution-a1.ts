/** c01-clamp-number 存根：实现见 spec.md。 */
export function clampNumber(value: number, min: number, max: number): number {
  if (min > max) {
    throw new RangeError('min 必须 ≤ max');
  }
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max)) {
    throw new RangeError('参数必须是有限数');
  }
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}
