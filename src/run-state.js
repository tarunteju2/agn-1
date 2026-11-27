export function markCanceled(run) {
  run.status = 'canceled';
  run.error = 'Canceled';
  run.result = undefined;
  run.finishedAt ||= new Date().toISOString();
}
