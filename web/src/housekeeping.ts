import type { Services } from './services.ts';

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

/** Drops what only mattered for a while. Runs at start and then hourly. */
export function housekeeping(s: Services): void {
  const now = new Date().toISOString();
  s.db.run(`DELETE FROM login_codes WHERE created_at < :before`, { before: daysAgo(1) });
  s.db.run(`DELETE FROM device_entries WHERE created_at < :before`, { before: daysAgo(1) });
  s.db.run(`DELETE FROM sessions WHERE expires_at < :now`, { now });
  s.db.run(`DELETE FROM idempotency WHERE created_at < :before`, { before: daysAgo(2) });
  s.db.run(`DELETE FROM deliveries WHERE created_at < :before`, { before: daysAgo(14) });
  s.db.run(`DELETE FROM emails WHERE created_at < :before`, { before: daysAgo(30) });
  s.db.run(`DELETE FROM notifications WHERE created_at < :before`, { before: daysAgo(90) });
}
