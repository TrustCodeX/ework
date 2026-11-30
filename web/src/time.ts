// Time zones. Instants are stored in UTC, and a person reads them in their own
// zone: the one their browser last reported, or the site's (`TIME_ZONE`). The
// server runs in UTC, so a format without a zone shows UTC to everybody.

/** Whether a name is an IANA time zone this runtime knows. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function partsIn(when: Date, timeZone: string): Record<string, string> {
  return Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(when)
      .map((p) => [p.type, p.value]),
  );
}

/** The calendar day of an instant in a time zone, as 2026-11-10. */
export function dayIn(when: Date, timeZone: string): string {
  const p = partsIn(when, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** An instant as the local date-time of a time zone, without offset: 2026-11-06T17:00:00. */
export function isoToZoned(iso: string, timeZone: string): string {
  const p = partsIn(new Date(iso), timeZone);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

/** A local date-time in a time zone, as an instant. */
export function zonedToIso(local: string, timeZone: string): string {
  const [date, time = '00:00:00'] = local.split('T');
  const [y, m, d] = date.split('-').map(Number);
  // "17:00" has no seconds: without the defaults, Date.UTC gets undefined and the date is invalid.
  const [hh = 0, mm = 0, ss = 0] = time.split(':').map((v) => Number(v) || 0);
  const guess = Date.UTC(y, m - 1, d, hh, mm, ss);
  const p = partsIn(new Date(guess), timeZone);
  const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return new Date(guess - (shown - guess)).toISOString();
}
