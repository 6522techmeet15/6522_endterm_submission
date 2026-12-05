/** Whether two addresses are the same account. Compared without case: a checksum only changes case. A missing one is never the same. */
export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}
