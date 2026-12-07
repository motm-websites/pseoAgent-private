// 0-23 → "9:00 AM" (daily drip publish time).
export function formatHour(hour) {
  const h = Number(hour) || 0;
  const suffix = h < 12 ? 'AM' : 'PM';
  return `${h % 12 === 0 ? 12 : h % 12}:00 ${suffix}`;
}
