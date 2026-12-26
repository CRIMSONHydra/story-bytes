const DAY_MS = 24 * 60 * 60 * 1000;

const ago = (n: number, unit: string) => `Last read ${n} ${unit}${n === 1 ? '' : 's'} ago`;

/** How long since `updatedAt`, in days, then months. */
export const lastRead = (updatedAt: string, now = Date.now()): string => {
  const days = Math.floor((now - Date.parse(updatedAt)) / DAY_MS);
  if (days < 1) return 'Last read today';
  return days < 30 ? ago(days, 'day') : ago(Math.floor(days / 30), 'month');
};
