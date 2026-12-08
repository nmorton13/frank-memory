/** Fail the test and narrow `{ ok: true }` so later lines can read the success fields. */
export function assertOk<R extends { ok: boolean }>(r: R): asserts r is Extract<R, { ok: true }> {
  if (r.ok) return;
  const error = "error" in r && typeof r.error === "string" ? r.error : JSON.stringify(r);
  throw new Error(error);
}
