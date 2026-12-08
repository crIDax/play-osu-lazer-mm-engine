// Strips a trailing run of ASCII digits (e.g. 'NM12' -> 'NM'), without a
// regex quantifier sonarjs flags as super-linear. Not part of the slice's
// public API — used internally by sorting.ts, editing.ts and mirror.ts only.
export function withoutTrailingDigits(value: string): string {
    let end = value.length;
    while (end > 0 && value[end - 1]! >= '0' && value[end - 1]! <= '9') end--;
    return value.slice(0, end);
}
