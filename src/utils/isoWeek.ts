/** ISO 8601 week "YYYY-Www" (UTC-based; the week of Jan 1 may belong to the adjacent year). Used by venueService.computeActiveWeeks. */
export function getIsoWeekString(date: Date): string {
  // Normalize to a UTC midnight instant, then find the Thursday of that ISO week
  // (Mon=0 .. Sun=6 so Thursday is offset +3 from Monday).
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dayNum + 3);

  const isoYear = d.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const weekNum = Math.ceil(((d.getTime() - yearStart) / 86400000 + 1) / 7);

  return `${isoYear}-W${String(weekNum).padStart(2, '0')}`;
}
