/**
 * The town runs on Eastern time. A campaign's daily budget must roll at Eastern
 * midnight, not UTC midnight, or an Asheville advertiser's day starts at 7pm.
 */

const ET = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function easternDayKey(nowMs: number): string {
  const parts = ET.formatToParts(new Date(nowMs));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}
