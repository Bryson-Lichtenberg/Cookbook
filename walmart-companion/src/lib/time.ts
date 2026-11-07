export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 'some time ago';
  const delta = nowMs - then;
  if (delta < 45_000) return 'just now';
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  const hours = Math.round(delta / 3_600_000);
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  const days = Math.round(delta / 86_400_000);
  if (days <= 1) return 'yesterday';
  return `${days} days ago`;
}

export function formatClockTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 'an unknown time';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(then));
}
