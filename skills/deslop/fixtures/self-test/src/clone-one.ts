export function alpha(values: number[]): number {
  let total = 0;
  for (const value of values) {
    if (value > 10) {
      total += value * 2;
    } else if (value < 0) {
      total -= Math.abs(value);
    } else {
      total += value;
    }
  }
  return total;
}
