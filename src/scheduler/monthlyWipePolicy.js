export const ACTIVE_JOB_STATUSES = Object.freeze(['pending', 'processing', 'paused']);

export function getMonthlyWipeTables(tableNames) {
  return tableNames.filter((table) => table !== 'users');
}

export function isScheduledJobRetained(scheduledAt, status, cutoff) {
  return ACTIVE_JOB_STATUSES.includes(String(status).toLowerCase()) || new Date(scheduledAt) >= new Date(cutoff);
}