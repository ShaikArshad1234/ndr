// All delivery dates are calendar dates in IST.
export function todayIST(now = new Date()) {
  return new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
}
export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday

// TMS rule: today .. today+3, never a Sunday.
export function allowedDates(today = todayIST()) {
  return [0, 1, 2, 3].map((n) => addDays(today, n)).filter((d) => weekday(d) !== 0);
}

export function prettyDate(date) {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
