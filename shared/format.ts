/** Formats a numeric album rating consistently across UI, policy labels, recommendations, and notifications. */
export function formatSourceScore(score: number, scale = 10): string {
  if (!Number.isFinite(score)) return '';
  if (scale >= 100) return String(Math.round(score));
  return score.toFixed(1);
}
