import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, clearToken, readToken } from '../public/session.js';

const TERMINAL = new Set(['passed', 'failed', 'interrupted', 'canceled']);
const STATUS_LABEL = {
  queued: 'Queued',
  running: 'Running',
  passed: 'Passed',
  failed: 'Failed',
  interrupted: 'Interrupted',
  canceled: 'Canceled',
};
const OUTCOME_LABEL = { accepted: 'Accepted', denied: 'Denied', succeeded: 'Succeeded', failed: 'Failed' };
const HEALTH_LABEL = { ok: 'Online', degraded: 'Degraded', offline: 'Offline', 'no-session': 'No session', checking: 'Checking…' };
const ARTIFACT_KIND = { json: 'JSON', zip: 'ZIP', png: 'PNG', txt: 'TXT', webm: 'WEBM' };
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const DATE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

function pad(value) {
  return String(value).padStart(2, '0');
}

function validDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date;
}

function absolute(value) {
  const date = validDate(value);
  return date ? DATE_TIME_FORMAT.format(date) : '';
}

function timeOfDay(value) {
  const date = validDate(value);
  return date ? TIME_FORMAT.format(date) : '';
}

function relativeTime(value) {
  const date = validDate(value);
  if (!date) return '—';
  const seconds = Math.round((date.valueOf() - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return RELATIVE.format(0, 'second');
  if (abs < 3600) return RELATIVE.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return RELATIVE.format(Math.round(seconds / 3600), 'hour');
  return RELATIVE.format(Math.round(seconds / 86400), 'day');
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`;
  return `${Math.floor(seconds / 60)}m ${pad(Math.round(seconds % 60))}s`;
}

function runDuration(run) {
  if (!run?.startedAt) return '—';
  const start = new Date(run.startedAt).valueOf();
  const end = run.finishedAt ? new Date(run.finishedAt).valueOf() : Date.now();
  return Number.isNaN(start) || Number.isNaN(end) || end < start ? '—' : formatDuration(end - start);
}

function formatBytes(size) {
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function shortId(value) {
  return typeof value === 'string' && value.length > 8 ? value.slice(0, 8) : value || '';
}

function targetLabel(run) {
  return run.repository
    ? `${run.repository}${run.pullNumber ? `#${run.pullNumber}` : ''}`
    : run.trigger === 'github' ? 'GitHub' : 'Manual';
}

function runStatus(run) {
  return STATUS_LABEL[run?.status] || run?.status || 'Unknown';
}

function statusClass(status) {
  return `status status--${STATUS_LABEL[status] ? status : 'unknown'}`;
}

function triggerLabel(run) {
  return run?.trigger === 'github' ? 'github' : 'api';
}

function isAbort(error) {
  return error?.name === 'AbortError';
}

class UnauthorizedError extends Error {
  constructor() {
    super('Signed out: the API rejected this token.');
    this.code = 'unauthorized';
  }
}

async function httpError(response, sentence) {
  let detail = '';
  try {
    const body = await response.clone().json();
    if (typeof body?.error === 'string') detail = body.error;
  } catch {
    // Error responses are allowed to have no JSON body.
  }
  const error = new Error(sentence || 'Request failed.');
  error.code = 'http';
  error.status = response.status;
  const retryAfter = response.headers.get('retry-after');
  const retryText = retryAfter && /^\d+$/.test(retryAfter) ? ` in about ${retryAfter} seconds.` : '.';
  if (response.status === 429) {
    error.hint = detail === 'Too many queued runs'
      ? `The run queue is full. Wait for a slot and try again${retryText}`
      : `Too many launches from this client. Wait before trying again${retryText}`;
  } else if (response.status === 503 && detail === 'No worker capacity available') {
    error.hint = 'No worker is currently available. Retry this launch after worker health recovers.';
  } else if (response.status === 503 && detail === 'Audit unavailable') {
    error.hint = 'The API could not record this action in the audit trail, so it was not accepted.';
  } else {
    error.hint = detail || `The API returned ${response.status}.`;
  }
  return error;
}

function phaseState(run) {
  const states = { queued: '', running: '', terminal: '' };
  const status = run.status;
  const terminal = TERMINAL.has(status);
  const canceling = Boolean(run.cancelRequestedAt);
  if (status === 'queued') states.queued = canceling ? 'warn' : 'active';
  if (status === 'running') {
    states.running = 'active';
    if (canceling) states.terminal = 'warn';
  }
  if (terminal) {
    states.queued = 'done';
    states.running = canceling ? 'warn' : 'done';
    states.terminal = status === 'passed' ? 'done' : status === 'canceled' ? 'warn' : 'failed';
  } else if (status !== 'queued' && status !== 'running') {
    states.queued = 'done';
  }
  return { states, current: terminal ? 'terminal' : status === 'running' ? 'running' : 'queued' };
}

function runActivity(run) {
  if (run.status === 'passed') return `Passed in ${runDuration(run)}.`;
  if (run.status === 'failed') return run.error ? `Failed: ${run.error}` : 'Failed.';
  if (run.status === 'canceled') {
    return run.cancelRequestedAt
      ? 'Canceled — cancellation was requested and the worker stopped.'
      : 'Canceled before the worker started.';
  }
  if (run.status === 'interrupted') return 'Interrupted by an API restart while the run was executing.';
  if (run.status === 'queued') {
    return run.cancelRequestedAt
      ? 'Queued — cancellation requested; the run is canceled before dispatch.'
      : 'Queued — waiting for a dispatch slot (one run at a time).';
  }
  return run.cancelRequestedAt
    ? 'Running — cancellation requested. Waiting for the worker to stop.'
    : 'Running — the Chromium worker is executing the smoke suite.';
}

function detailEntries(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return [];
  return Object.entries(detail).flatMap(([key, original]) => {
    if (original === null || original === undefined) return [];
    let value = original;
    if (typeof value === 'object') {
      try {
        value = JSON.stringify(value);
      } catch {
        value = String(value);
      }
    }
    return [{ key, value: String(value) }];
  });
}

function Trigger({ run }) {
  return <span className={`trigger trigger--${triggerLabel(run)}`}>{triggerLabel(run)}</span>;
}

function Status({ status }) {
  return <span className={statusClass(status)}>{runStatus({ status })}</span>;
}

function Banner({ type, alert = false, title, copy, children }) {
  return (
    <section className={`banner${type ? ` banner--${type}` : ''}`} role={alert || type === 'danger' ? 'alert' : undefined}>
      <p className="banner__title">{title}</p>
      <p className="banner__copy">{copy}</p>
      {children && <p className="banner__action">{children}</p>}
    </section>
  );
}

function PanelState({ error, loading, empty, emptyCopy, retry, children }) {
  if (loading) {
    return <div className="skeleton" aria-label="Loading"><div className="skel skel--row" /><div className="skel skel--row" /><div className="skel skel--row" /></div>;
  }
  if (error) {
    return (
      <div className="panel__empty panel__empty--error" role="alert">
        <p className="panel__empty-title">{error.title}</p>
        <p className="panel__empty-copy">{error.message}</p>
        <p><button className="ops-button ops-button--sm" type="button" onClick={retry}>Retry</button></p>
      </div>
    );
  }
  if (empty) {
    return <div className="panel__empty"><p className="panel__empty-title">{empty}</p><p className="panel__empty-copy">{emptyCopy}</p></div>;
  }
  return children;
}

function RunHistory({ runs, selectedId, state, onRefresh, onRetry, onSelect }) {
  const newestFirst = [...runs].reverse();
  return (
    <section className="history-panel" aria-labelledby="history-title">
      <div className="panel__head">
        <h2 id="history-title">History <span className="panel__count">{runs.length || ''}</span></h2>
        <div className="panel__tools"><button className="ops-button ops-button--sm" type="button" onClick={onRefresh}>Refresh</button></div>
      </div>
      <PanelState
        loading={state.status === 'loading'}
        error={state.status === 'error' ? { title: 'History unavailable', message: state.error } : null}
        empty={state.status === 'ready' && newestFirst.length === 0 ? 'No runs yet' : null}
        emptyCopy="Launch the smoke suite to create the first run. GitHub-triggered runs appear here too."
        retry={onRetry}
      >
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Status</th><th scope="col">Trigger</th><th scope="col">Target</th><th scope="col">Created</th><th scope="col">Duration</th></tr></thead>
            <tbody>
              {newestFirst.map((run) => (
                <tr
                  key={run.id}
                  data-run-id={run.id}
                  data-status={STATUS_LABEL[run.status] ? run.status : 'unknown'}
                  data-selected={run.id === selectedId ? 'true' : undefined}
                  aria-current={run.id === selectedId ? 'true' : undefined}
                >
                  <td>
                    <button className="row-select" type="button" aria-label={`Open run ${shortId(run.id)}, ${targetLabel(run)}, ${runStatus(run).toLowerCase()}`} onClick={() => onSelect(run.id)}>
                      <Status status={run.status} />
                      {run.cancelRequestedAt && <span className="row-select__flag">cancel req.</span>}
                    </button>
                  </td>
                  <td><Trigger run={run} /></td>
                  <td className="cell-target"><span className="cell-target__name">{targetLabel(run)}</span><span className="cell-target__id mono-inline">{shortId(run.id)}</span></td>
                  <td className="cell-time"><span className="cell-time__rel">{relativeTime(run.createdAt)}</span><span className="cell-time__abs">{absolute(run.createdAt)}</span></td>
                  <td className="cell-duration">{runDuration(run)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </PanelState>
      <p className="panel__foot">Newest first · API returns the last 100 runs</p>
    </section>
  );
}

function Evidence({ result }) {
  const fields = ['finalUrl', 'httpStatus', 'readyState', 'title'];
  if (!result || typeof result !== 'object' || !fields.some((key) => result[key] !== undefined)) return null;
  const lists = ['consoleErrors', 'pageErrors', 'failedRequests'];
  return (
    <section className="block" aria-labelledby="evidence-title">
      <h3 className="block__title" id="evidence-title">Evidence <span className="block__hint">Reported by the worker</span></h3>
      <dl className="evidence">
        <div className="evidence__item evidence__item--wide"><dt>Page title</dt><dd>{result.title ?? '—'}</dd></div>
        <div className="evidence__item"><dt>Final URL</dt><dd className="mono-inline">{result.finalUrl ?? '—'}</dd></div>
        <div className="evidence__item"><dt>HTTP status</dt><dd className="mono-inline">{result.httpStatus === undefined ? '—' : String(result.httpStatus)}</dd></div>
        <div className="evidence__item"><dt>Ready state</dt><dd className="mono-inline">{result.readyState ?? '—'}</dd></div>
        <div className="evidence__item"><dt>Suite duration</dt><dd>{Number.isFinite(result.durationMs) ? formatDuration(result.durationMs) : '—'}</dd></div>
      </dl>
      <div className="evidence__lists">
        {lists.map((key) => {
          const items = Array.isArray(result[key]) ? result[key] : [];
          const shown = items.slice(0, 5);
          return (
            <div className={`evidence__list${items.length === 0 ? ' is-empty' : ''}`} data-tone={items.length === 0 ? 'ok' : 'warn'} key={key}>
              <p className="evidence__label">{key === 'consoleErrors' ? 'Console errors' : key === 'pageErrors' ? 'Page errors' : 'Failed requests'} <span className="evidence__count">{items.length === 0 ? 'none' : items.length > 5 ? `${items.length} · showing first 5` : items.length}</span></p>
              <ul className="evidence__items">
                {shown.map((item, index) => {
                  const text = typeof item === 'string' ? item : item && typeof item === 'object' ? JSON.stringify(item) : String(item);
                  return <li className="evidence__item-row" key={`${index}-${text.slice(0, 24)}`} title={text.length > 280 ? text : undefined}><code>{text}</code></li>;
                })}
                {items.length > 5 && <li className="evidence__more">+{items.length - 5} more not shown</li>}
              </ul>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function RunDetails({ run, loading, onDownload, updatesPaused }) {
  const [downloadState, setDownloadState] = useState({});
  const download = async (name) => {
    setDownloadState((previous) => ({ ...previous, [name]: 'Fetching…' }));
    try {
      const label = await onDownload(name);
      setDownloadState((previous) => ({ ...previous, [name]: label }));
    } catch {
      setDownloadState((previous) => ({ ...previous, [name]: 'Retry' }));
    } finally {
      window.setTimeout(() => setDownloadState((previous) => ({ ...previous, [name]: '' })), 3500);
    }
  };
  if (loading) {
    return <div className="panel__state" aria-label="Loading run details"><div className="skel skel--title" /><div className="skel skel--steps" /><div className="skel skel--grid" /><div className="skel skel--rows" /></div>;
  }
  if (!run) {
    return <div className="panel__empty"><p className="panel__empty-title">No run open</p><p className="panel__empty-copy">Launch the smoke suite, or choose a run from history to inspect its state and evidence.</p></div>;
  }
  const terminal = TERMINAL.has(run.status);
  const { states, current } = phaseState(run);
  const artifacts = Array.isArray(run.artifacts) ? run.artifacts.filter((name) => typeof name === 'string' && name) : [];
  const result = run.result && typeof run.result === 'object' ? JSON.stringify(run.result, null, 2) : null;
  const resultText = result && result.length > 8000 ? `${result.slice(0, 8000)}\n… truncated for display` : result;
  return (
    <div className="run">
      <div className="run__lead">
        <div className="run__id"><p className="eyebrow">Run</p><code className="run__uuid" title={run.id}>{run.id}</code></div>
        <Status status={run.status} />
      </div>
      <ol className="phases" aria-label="Run lifecycle">
        {[
          ['queued', 'Queued', run.createdAt],
          ['running', 'Running', run.startedAt],
          ['terminal', terminal ? runStatus(run) : 'Terminal', run.finishedAt],
        ].map(([key, label, time]) => (
          <li className={`phase${states[key] ? ` is-${states[key]}` : ''}`} aria-current={key === current ? 'step' : undefined} key={key}>
            <span className="phase__node" aria-hidden="true" /><span className="phase__name">{label}</span><span className="phase__time">{time ? timeOfDay(time) : ''}</span>
          </li>
        ))}
      </ol>
      <p className="run__activity" role="status">{updatesPaused ? 'Run updates paused after repeated failures. Retrying with backoff…' : runActivity(run)}</p>
      <dl className="facts">
        <div className="fact"><dt>Trigger</dt><dd><Trigger run={run} /></dd></div>
        <div className="fact fact--wide"><dt>Repository</dt><dd>{run.repository || '—'}</dd></div>
        <div className="fact"><dt>Pull request</dt><dd>{run.pullNumber !== undefined && run.pullNumber !== null ? `#${run.pullNumber}` : '—'}</dd></div>
        <div className="fact fact--wide"><dt>Head SHA</dt><dd className="mono-inline" title={run.headSha || undefined}>{run.headSha || '—'}</dd></div>
        <div className="fact"><dt>Created</dt><dd>{absolute(run.createdAt) || '—'}</dd></div>
        <div className="fact"><dt>Started</dt><dd>{absolute(run.startedAt) || '—'}</dd></div>
        <div className="fact"><dt>Finished</dt><dd>{absolute(run.finishedAt) || '—'}</dd></div>
        <div className="fact"><dt>Duration</dt><dd>{terminal ? runDuration(run) : run.startedAt ? `${runDuration(run)} (elapsed)` : '—'}</dd></div>
      </dl>
      {run.error && run.status !== 'canceled' && <section className="block block--error" aria-labelledby="run-error-title"><h3 className="block__title" id="run-error-title"><span className="block__dot" aria-hidden="true" />Run error</h3><p className="block__text">{run.error}</p></section>}
      {run.status === 'interrupted' && <section className="block"><p className="block__text">This run was interrupted: the API restarted while the worker was executing it.</p></section>}
      <Evidence result={run.result} />
      <section className="block" aria-labelledby="artifacts-title">
        <h3 className="block__title" id="artifacts-title">Artifacts <span className="block__hint">Bearer-authenticated download</span></h3>
        <ul className="artifacts">
          {artifacts.map((name) => {
            const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
            return (
              <li className="artifact" key={name}>
                <span className="artifact__meta"><span className="artifact__kind">{ARTIFACT_KIND[extension] || (extension ? extension.toUpperCase().slice(0, 4) : 'FILE')}</span><span className="artifact__name">{name}</span></span>
                <button className="ops-button ops-button--sm artifact__button" type="button" aria-label={`Download ${name} for run ${shortId(run.id)}`} disabled={downloadState[name] === 'Fetching…'} onClick={() => download(name)}>{downloadState[name] || 'Download'}</button>
              </li>
            );
          })}
        </ul>
        {artifacts.length === 0 && <p className="block__empty">No artifacts recorded for this run.</p>}
      </section>
      {resultText && <section className="block"><details className="disclosure"><summary>Raw <code>result.json</code> as returned by the API</summary><pre className="disclosure__body">{resultText}</pre></details></section>}
    </div>
  );
}

function AuditPanel({ state, onRefresh, onRetry }) {
  const items = state.items || [];
  return (
    <section className="panel" aria-labelledby="audit-title">
      <div className="panel__head"><h2 id="audit-title">Audit trail <span className="panel__count">{items.length || ''}</span></h2><div className="panel__tools"><button className="ops-button ops-button--sm" type="button" onClick={onRefresh}>Refresh</button></div></div>
      <PanelState
        loading={state.status === 'loading'}
        error={state.status === 'error' ? { title: 'Audit unavailable', message: state.error } : null}
        empty={state.status === 'ready' && items.length === 0 ? 'No audit events' : null}
        emptyCopy="The JSONL store writes no audit events, so this panel stays empty in local JSONL mode. Audit events appear when the API runs on the PostgreSQL store."
        retry={onRetry}
      >
        <ol className="audit" role="list">
          {items.map((event, index) => {
            const outcome = event.outcome || 'unknown';
            const target = event.repository
              ? `${event.repository}${event.pullNumber ? `#${event.pullNumber}` : ''}`
              : event.resourceType ? `${event.resourceType}${event.resourceId ? ` ${shortId(event.resourceId)}` : ''}` : '';
            return (
              <li className="audit__row" data-outcome={event.outcome || 'unknown'} key={`${event.requestId || event.resourceId || 'audit'}-${event.createdAt || index}`}>
                <div className="audit__head"><span className="audit__op">{event.operation || 'unknown'}</span>{target && <span className="audit__target mono-inline">{target}</span>}<span className="audit__outcome">{OUTCOME_LABEL[outcome] || outcome}</span></div>
                <div className="audit__meta">
                  {event.requestId && <><span className="audit__meta-label">req</span><code className="audit__request" title={event.requestId}>{shortId(event.requestId)}</code></>}
                  <time className="audit__time" dateTime={event.createdAt || undefined}>{relativeTime(event.createdAt)} · {absolute(event.createdAt)}</time>
                </div>
                {detailEntries(event.detail).length > 0 && <dl className="audit__detail">{detailEntries(event.detail).map(({ key, value }) => <div className="audit__pair" key={key}><dt>{key}</dt><dd className="mono-inline">{value}</dd></div>)}</dl>}
              </li>
            );
          })}
        </ol>
      </PanelState>
      <p className="panel__foot">Newest first · last 100 events</p>
    </section>
  );
}

function DeadLettersPanel({ state, audit, confirming, busyId, retryError, onRefresh, onRetry, onConfirm, onKeep }) {
  const items = state.items || [];
  const focusConfirm = useRef(null);
  const retryButtons = useRef(new Map());
  const previousConfirm = useRef(null);
  useEffect(() => {
    if (confirming) focusConfirm.current?.focus({ preventScroll: true });
    else if (previousConfirm.current) retryButtons.current.get(previousConfirm.current)?.focus({ preventScroll: true });
    previousConfirm.current = confirming;
  }, [confirming]);
  const attemptsByRun = {};
  (audit.items || []).forEach((event) => {
    const runId = event?.detail?.runId;
    if (!event || event.operation !== 'status_report.final' || typeof runId !== 'string' || event.outcome !== 'failed') return;
    const attempt = Number(event.detail.attempt);
    const existing = attemptsByRun[runId];
    if (!existing || (Number.isFinite(attempt) && (!Number.isFinite(existing.attempt) || attempt > existing.attempt))) attemptsByRun[runId] = event;
  });
  return (
    <section className="panel" aria-labelledby="dead-letter-title">
      <div className="panel__head"><h2 id="dead-letter-title">Status dead letters <span className="panel__count">{items.length || ''}</span></h2><div className="panel__tools"><button className="ops-button ops-button--sm" type="button" onClick={onRefresh}>Refresh</button></div></div>
      <PanelState
        loading={state.status === 'loading'}
        error={state.status === 'error' ? { title: 'Dead letters unavailable', message: state.error } : null}
        empty={state.status === 'ready' && items.length === 0 ? 'No dead-lettered status reports' : null}
        emptyCopy="A GitHub commit-status report is dead-lettered after five failed attempts. This list is empty in JSONL mode and whenever nothing has exhausted its retries."
        retry={onRetry}
      >
        <ul className="dead-letters">
          {items.map((item) => {
            const runId = item.id;
            const target = item.repository ? `${item.repository}${item.pullNumber ? `#${item.pullNumber}` : ''}` : `Run ${shortId(item.id)}`;
            const isConfirming = confirming === runId;
            const attempt = attemptsByRun[item.id];
            return (
              <li className="dead-letter" data-run-id={runId} key={runId}>
                <div className="dead-letter__head"><span className="dead-letter__target">{target}</span><span className="dead-letter__attempts">{Number.isFinite(item.statusReportAttempts) ? `${item.statusReportAttempts} ${item.statusReportAttempts === 1 ? 'attempt' : 'attempts'}` : 'attempts unknown'}</span></div>
                <div className="dead-letter__times">
                  {item.statusReportDeadLetteredAt && <span>Dead-lettered {absolute(item.statusReportDeadLetteredAt)}</span>}
                  {item.finishedAt && <span>Run finished {absolute(item.finishedAt)}</span>}
                  {item.headSha && <code className="mono-inline" title={item.headSha}>{shortId(item.headSha)}</code>}
                </div>
                <p className="dead-letter__error">{item.statusReportLastError || 'No error recorded for the last attempt.'}</p>
                {attempt?.createdAt && <p className="dead-letter__audit"><span>Last attempt logged {absolute(attempt.createdAt)}</span><span className="audit__outcome">Audit · failed</span></p>}
                {retryError?.runId === runId && <p className="dead-letter__retry-error">{retryError.message}</p>}
                <div className="dead-letter__actions">
                  {isConfirming ? (
                    <>
                      <p className="dead-letter__confirm" id={`dead-letter-confirm-${shortId(runId)}`}>Retry republishes the final status to {item.headSha ? shortId(item.headSha) : 'the PR head SHA'} and clears the dead-letter state.</p>
                      <div className="dead-letter__confirm-row">
                        <button className="ops-button ops-button--sm ops-button--primary" type="button" aria-describedby={`dead-letter-confirm-${shortId(runId)}`} data-dead-letter-confirm={runId} ref={focusConfirm} disabled={busyId === runId} onClick={() => onConfirm(runId)}>Confirm retry</button>
                          <button className="ops-button ops-button--sm" type="button" data-dead-letter-cancel={runId} disabled={busyId === runId} onClick={() => onKeep(runId)}>Keep</button>
                      </div>
                    </>
                  ) : (
                    <button
                      className="ops-button ops-button--sm"
                      type="button"
                      data-dead-letter-retry={runId}
                      aria-label={`Retry the GitHub status report for ${target}`}
                      ref={(element) => element ? retryButtons.current.set(runId, element) : retryButtons.current.delete(runId)}
                      disabled={busyId === runId}
                      onClick={() => busyId === runId ? null : onRetry(runId)}
                    >{busyId === runId ? 'Retrying…' : 'Retry status report'}</button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </PanelState>
      {items.length > 0 && audit.status !== 'ready' && <p className="panel__note">Per-attempt history is not exposed by this list. Last-attempt status appears only when the audit trail reports a failed final status.</p>}
      <p className="panel__foot">Retry clears the dead-letter state and republishes · last 100</p>
    </section>
  );
}

const loadingPanel = () => ({ status: 'loading', items: [], error: '' });
const readyPanel = (items) => ({ status: 'ready', items, error: '' });
const errorPanel = (error) => ({ status: 'error', items: [], error });

export default function ConsoleApp() {
  const [token, setToken] = useState(() => readToken());
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const [health, setHealth] = useState(token ? 'checking' : 'no-session');
  const [healthDetail, setHealthDetail] = useState('');
  const [history, setHistory] = useState(loadingPanel());
  const [audit, setAudit] = useState(loadingPanel());
  const [deadLetters, setDeadLetters] = useState(loadingPanel());
  const [selectedId, setSelectedId] = useState(null);
  const [currentRun, setCurrentRun] = useState(null);
  const [detailLoading, setDetailLoading] = useState(Boolean(token));
  const [launchBusy, setLaunchBusy] = useState(false);
  const [launchContext, setLaunchContext] = useState('');
  const [launchError, setLaunchError] = useState('');
  const [cancelBusy, setCancelBusy] = useState(false);
  const [confirming, setConfirming] = useState(null);
  const [retryBusy, setRetryBusy] = useState(null);
  const [retryError, setRetryError] = useState(null);
  const [fetchFailures, setFetchFailures] = useState(0);
  const [lastSessionAt, setLastSessionAt] = useState(null);
  const [actionError, setActionError] = useState('');
  const [liveMessage, setLiveMessage] = useState('');
  const [updatesPaused, setUpdatesPaused] = useState(false);
  const [copiedId, setCopiedId] = useState(null);
  const [healthFailures, setHealthFailures] = useState(0);
  const selectionVersion = useRef(0);
  const historyRef = useRef(history);
  const currentRunRef = useRef(currentRun);
  const selectedIdRef = useRef(selectedId);
  historyRef.current = history;
  currentRunRef.current = currentRun;
  selectedIdRef.current = selectedId;

  const announce = useCallback((message) => {
    setLiveMessage('');
    window.setTimeout(() => setLiveMessage(message), 30);
  }, []);

  const enterUnauthorized = useCallback(() => {
    clearToken();
    tokenRef.current = null;
    setToken(null);
    setSelectedId(null);
    selectedIdRef.current = null;
    setCurrentRun(null);
    currentRunRef.current = null;
    setHistory(loadingPanel());
    setAudit(loadingPanel());
    setDeadLetters(loadingPanel());
    setFetchFailures(0);
    setHealth('no-session');
  }, []);

  const receive = useCallback(async (path, options) => {
    if (!tokenRef.current) throw new UnauthorizedError();
    let response;
    try {
      response = await apiFetch(path, tokenRef.current, options || {});
    } catch (error) {
      if (isAbort(error)) throw error;
      setFetchFailures((count) => count + 1);
      throw error instanceof TypeError ? error : new TypeError(error?.message || 'Network error');
    }
    if (response.status === 401) {
      enterUnauthorized();
      throw new UnauthorizedError();
    }
    if (response.ok || response.status === 409) {
      setFetchFailures(0);
      setLastSessionAt(new Date());
      setActionError('');
    } else {
      setFetchFailures((count) => count + 1);
    }
    return response;
  }, [enterUnauthorized]);

  const checkHealth = useCallback(async (quiet = true) => {
    if (!tokenRef.current) return;
    try {
      const response = await apiFetch('/health', tokenRef.current);
      if (response.status === 401) {
        enterUnauthorized();
        return;
      }
      setHealthFailures(0);
      if (response.status === 200) {
        setHealth('ok');
        setHealthDetail('');
      } else if (response.status === 503) {
        setHealth('degraded');
        setHealthDetail('HTTP 503');
      } else {
        setHealth('offline');
        setHealthDetail(`HTTP ${response.status}`);
      }
    } catch (error) {
      if (isAbort(error)) return;
      setHealthFailures((count) => count + 1);
      setHealth('offline');
      setHealthDetail(error instanceof TypeError ? '' : error.message);
      if (!quiet) announce('API unreachable.');
    }
  }, [announce, enterUnauthorized]);

  const fetchPanel = useCallback(async (path, setter, label) => {
    setter((state) => ({ ...state, status: state.items.length ? state.status : 'loading', error: '' }));
    try {
      const response = await receive(path);
      if (!response.ok) throw await httpError(response, `${label} could not be loaded.`);
      const body = await response.json();
      const items = Array.isArray(body) ? body : [];
      setter(readyPanel(items));
      return items;
    } catch (error) {
      if (error?.code === 'unauthorized' || isAbort(error)) return null;
      const message = error instanceof TypeError
        ? 'The API could not be reached. Start the local API, then retry.'
        : error.status ? `The API returned ${error.status}.` : error.message || 'Request failed.';
      setter(errorPanel(message));
      if (error instanceof TypeError) setActionError(`${label} could not be reached.`);
      return null;
    }
  }, [receive]);

  const loadHistory = useCallback(() => fetchPanel('/runs', setHistory, 'History'), [fetchPanel]);
  const loadAudit = useCallback(() => fetchPanel('/audit-events', setAudit, 'Audit events'), [fetchPanel]);
  const loadDeadLetters = useCallback(() => fetchPanel('/github/status-reports/dead-letters', setDeadLetters, 'Dead letters'), [fetchPanel]);
  const loadAll = useCallback(async () => Promise.all([loadHistory(), loadAudit(), loadDeadLetters()]), [loadAudit, loadDeadLetters, loadHistory]);

  const selectRun = useCallback(async (runId, { auto = false } = {}) => {
    const version = ++selectionVersion.current;
    setSelectedId(runId);
    selectedIdRef.current = runId;
    setUpdatesPaused(false);
    if (!auto) announce(`Opening run ${shortId(runId)}.`);
    const known = historyRef.current.items.find((run) => run.id === runId);
    if (known) setCurrentRun(known);
    else if (currentRunRef.current?.id !== runId) setCurrentRun(null);
    setDetailLoading(!known);
    try {
      const response = await receive(`/runs/${encodeURIComponent(runId)}`);
      if (selectionVersion.current !== version || selectedIdRef.current !== runId) return;
      if (response.status === 404) {
        setCurrentRun(null);
        setDetailLoading(false);
        announce('Run not found.');
        return;
      }
      if (!response.ok) throw await httpError(response, 'Could not open that run.');
      const run = await response.json();
      if (selectionVersion.current !== version || selectedIdRef.current !== run.id) return;
      setCurrentRun(run);
      setDetailLoading(false);
      if (!TERMINAL.has(run.status)) {
        setHistory((state) => state.status === 'ready'
          ? readyPanel(state.items.map((item) => item.id === run.id ? run : item))
          : state);
      }
    } catch (error) {
      if (error?.code === 'unauthorized' || isAbort(error) || selectionVersion.current !== version) return;
      setDetailLoading(false);
      if (!known) setCurrentRun(null);
      setActionError(error instanceof TypeError ? 'The API could not be reached.' : error.message);
      announce('Could not open that run.');
    }
  }, [announce, receive]);

  const refreshAll = useCallback(async () => {
    if (!tokenRef.current) return;
    await checkHealth(true);
    if (!tokenRef.current) return;
    await loadAll();
    if (selectedIdRef.current) await selectRun(selectedIdRef.current, { auto: true });
  }, [checkHealth, loadAll, selectRun]);

  const connect = useCallback(async () => {
    if (!tokenRef.current) {
      setHealth('no-session');
      return;
    }
    setHealth('checking');
    await checkHealth(true);
    if (!tokenRef.current) return;
    const [runs] = await loadAll();
    if (!tokenRef.current) return;
    if (runs?.length && !selectedIdRef.current) {
      await selectRun(runs[runs.length - 1].id, { auto: true });
    } else if (!runs?.length && !selectedIdRef.current) {
      setCurrentRun(null);
      setDetailLoading(false);
    }
  }, [checkHealth, loadAll, selectRun]);

  useEffect(() => {
    if (token) void connect();
    else setHealth('no-session');
    return () => { selectionVersion.current += 1; };
  }, [token, connect]);

  useEffect(() => {
    if (!token) return undefined;
    if (health === 'offline' && healthFailures > 0) {
      const delay = Math.min(30000, 3000 * (2 ** Math.max(0, healthFailures - 1)));
      const timer = window.setTimeout(() => {
        if (document.visibilityState !== 'hidden') void checkHealth(true);
      }, delay);
      return () => window.clearTimeout(timer);
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void checkHealth(true);
    }, 30000);
    return () => window.clearInterval(timer);
  }, [token, health, healthFailures, checkHealth]);

  useEffect(() => {
    if (!token || !selectedId || detailLoading) return undefined;
    const displayedRun = currentRunRef.current;
    if (!displayedRun || displayedRun.id !== selectedId || TERMINAL.has(displayedRun.status)) return undefined;
    let active = true;
    let timer;
    let controller;
    let failures = 0;
    const stop = () => {
      active = false;
      window.clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
    };
    const schedule = (delay) => {
      if (!active || document.visibilityState === 'hidden') return;
      timer = window.setTimeout(poll, delay);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        window.clearTimeout(timer);
        controller?.abort();
      } else if (active && !TERMINAL.has(currentRunRef.current?.status)) {
        schedule(1200);
      }
    };
    const onPageHide = () => {
      window.clearTimeout(timer);
      controller?.abort();
    };
    const poll = async () => {
      if (!active || document.visibilityState === 'hidden') return;
      controller = new AbortController();
      try {
        const response = await receive(`/runs/${encodeURIComponent(selectedId)}`, { signal: controller.signal });
        if (!active) return;
        if (response.status === 404) {
          setCurrentRun(null);
          setDetailLoading(false);
          stop();
          await loadHistory();
          return;
        }
        if (!response.ok) throw await httpError(response, 'Could not refresh the run.');
        const run = await response.json();
        failures = 0;
        setUpdatesPaused(false);
        if (selectedIdRef.current === run.id) setCurrentRun(run);
        setHistory((state) => state.status === 'ready'
          ? readyPanel(state.items.map((item) => item.id === run.id ? run : item))
          : state);
        if (TERMINAL.has(run.status)) {
          if (selectedIdRef.current === run.id) {
            announce(`Run ${shortId(run.id)} ${runStatus(run).toLowerCase()}.`);
            void Promise.all([loadHistory(), loadAudit(), loadDeadLetters()]);
          }
          stop();
          return;
        }
        schedule(1200);
      } catch (error) {
        if (!active || isAbort(error) || error?.code === 'unauthorized') return;
        failures += 1;
        if (failures === 3) {
          setUpdatesPaused(true);
          setActionError('Run updates paused after repeated failures.');
          announce('Run updates paused.');
        }
        schedule(Math.min(30000, 1200 * (2 ** failures)));
      }
    };
    timer = window.setTimeout(poll, 1200);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      stop();
    };
  }, [token, selectedId, detailLoading, receive, loadHistory, loadAudit, loadDeadLetters, announce]);

  useEffect(() => {
    if (!token) return undefined;
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') void refreshAll();
    };
    const onOnline = () => { setFetchFailures(0); void refreshAll(); };
    const onOffline = () => setHealth('offline');
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [token, refreshAll]);

  const launch = async (event) => {
    event?.preventDefault();
    if (!tokenRef.current || launchBusy) return;
    setLaunchBusy(true);
    setLaunchError('');
    try {
      const response = await receive('/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ suite: 'smoke', ...(launchContext.trim() ? { conversationContext: launchContext } : {}) }),
      });
      if (response.status !== 202) {
        if (response.status === 503) setHealth('degraded');
        throw await httpError(response, response.status === 503
          ? 'The API could not persist the run because its store is degraded.'
          : 'The API rejected the launch.');
      }
      const run = await response.json();
      setSelectedId(run.id);
      selectedIdRef.current = run.id;
      setCurrentRun(run);
      currentRunRef.current = run;
      setDetailLoading(false);
      setLaunchContext('');
      announce('Smoke run queued.');
      await Promise.all([loadHistory(), loadAudit()]);
    } catch (error) {
      if (error?.code !== 'unauthorized') {
        const message = error.hint || (error instanceof TypeError ? 'The API could not be reached.' : 'Could not start the run.');
        setLaunchError(message);
        setActionError(error.message);
        announce(message);
      }
    } finally {
      setLaunchBusy(false);
    }
  };

  const cancel = async () => {
    const run = currentRunRef.current;
    if (!run || cancelBusy || !['queued', 'running'].includes(run.status)) return;
    setCancelBusy(true);
    try {
      const response = await receive(`/runs/${encodeURIComponent(run.id)}/cancel`, { method: 'POST' });
      if (response.status === 404) {
        announce('That run no longer exists.');
        if (selectedIdRef.current === run.id) setCurrentRun(null);
        await loadHistory();
        return;
      }
      if (response.status === 409) {
        announce('That run already finished. Refreshing.');
        if (selectedIdRef.current === run.id) await selectRun(run.id, { auto: true });
        await loadHistory();
        return;
      }
      if (response.status !== 202) throw await httpError(response, 'The API refused to cancel the run.');
      const updated = await response.json();
      if (!updated || typeof updated.id !== 'string') throw new Error('The API returned an unreadable cancel response.');
      if (selectedIdRef.current === updated.id) setCurrentRun(updated);
      announce(updated.status === 'canceled' ? 'Run canceled.' : 'Cancellation requested. Waiting for the worker to stop.');
      await Promise.all([loadHistory(), loadAudit()]);
    } catch (error) {
      if (error?.code !== 'unauthorized') {
        setActionError(error instanceof TypeError ? 'The API could not be reached.' : error.message);
        announce('Could not cancel the run.');
      }
    } finally {
      setCancelBusy(false);
    }
  };

  const copyId = async (id) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((current) => current === id ? null : current), 1600);
      announce('Run ID copied.');
    } catch {
      announce('Clipboard unavailable; select the run ID text instead.');
    }
  };

  const downloadArtifact = async (name) => {
    if (!selectedIdRef.current) return '';
    try {
      const response = await receive(`/runs/${encodeURIComponent(selectedIdRef.current)}/artifacts/${encodeURIComponent(name)}`);
      if (response.status === 404) throw await httpError(response, `The API reports that ${name} is no longer available for this run.`);
      if (!response.ok) throw await httpError(response, 'The API could not serve that artifact.');
      const length = Number(response.headers.get('content-length'));
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.hidden = true;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      const size = formatBytes(length > 0 ? length : blob.size);
      announce(`${name} downloaded${size ? ` (${size})` : ''}.`);
      return size ? `Downloaded · ${size}` : 'Downloaded';
    } catch (error) {
      if (error?.code !== 'unauthorized') {
        setActionError(error instanceof TypeError ? 'The API could not be reached.' : error.message);
        announce(`Could not download ${name}.`);
      }
      throw error;
    }
  };

  const retryStatusReport = async (runId) => {
    if (!runId || retryBusy) return;
    setRetryError(null);
    setRetryBusy(runId);
    setConfirming(null);
    try {
      const response = await receive(`/runs/${encodeURIComponent(runId)}/status-report/retry`, { method: 'POST' });
      if (response.status === 202) announce('Status report republished. Refreshing dead letters.');
      else if (response.status === 409) setRetryError({ runId, message: 'The API reports this status report is no longer dead-lettered (409). Refreshing the list.' });
      else if (response.status === 404) setRetryError({ runId, message: 'The API reports this run no longer exists (404). Refreshing the list.' });
      else throw await httpError(response, 'Could not retry the status report.');
      await Promise.all([loadDeadLetters(), loadAudit()]);
    } catch (error) {
      if (error?.code !== 'unauthorized') {
        const message = error instanceof TypeError
          ? 'The API could not be reached. The status report was not retried.'
          : error.status === 404
            ? 'The API reports that run no longer exists.'
            : error.status
              ? `The API returned ${error.status}. The status report was not republished.`
              : 'The status report could not be retried.';
        setRetryError({ runId, message });
        announce('Could not retry the status report.');
      }
    } finally {
      setRetryBusy(null);
    }
  };

  const signOut = () => {
    clearToken();
    tokenRef.current = null;
    setToken(null);
    setSelectedId(null);
    selectedIdRef.current = null;
    setCurrentRun(null);
    currentRunRef.current = null;
    setHistory(loadingPanel());
    setAudit(loadingPanel());
    setDeadLetters(loadingPanel());
    setHealth('no-session');
    setFetchFailures(0);
    announce('Signed out. The token was removed from this tab.');
  };

  const retryConnection = () => {
    setFetchFailures(0);
    setActionError('');
    setHealthFailures(0);
    void connect();
  };
  const retryRefresh = () => {
    setFetchFailures(0);
    setActionError('');
    void refreshAll();
  };
  const online = health === 'ok' || health === 'degraded';
  const refreshVisible = (fetchFailures >= 2 || Boolean(actionError)) && health !== 'offline' && health !== 'no-session';
  const refreshCopy = actionError
    ? `${actionError}${lastSessionAt ? ` Last update ${TIME_FORMAT.format(lastSessionAt)}.` : ''}`
    : health === 'degraded'
      ? `The store is degraded (HTTP 503).${lastSessionAt ? ` Last update ${TIME_FORMAT.format(lastSessionAt)}.` : ''}`
      : `Could not reach the API for the last ${fetchFailures} attempts.${lastSessionAt ? ` Last update ${TIME_FORMAT.format(lastSessionAt)}.` : ''}`;

  return (
    <>
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="ops-bar">
        <div className="ops-shell ops-bar__inner">
          <a className="brand" href="/" aria-label="Agnos home">
            <svg className="brand-mark" viewBox="0 0 34 34" width="30" height="30" aria-hidden="true" focusable="false"><rect className="brand-mark__bg" width="34" height="34" rx="9" /><path className="brand-mark__line" d="M10 12l5 5-5 5M18 22h7" /></svg>
            <span className="brand-type"><span className="brand-name">Agnos</span><span className="brand-sub">Operator console</span></span>
          </a>
          <div className="ops-bar__aside">
            <span className="health" data-health={health}><span className="health__dot" aria-hidden="true" /><span className="health__label">API</span><span className="health__value">{HEALTH_LABEL[health] || health}</span></span>
            {token && <span className="ops-bar__session">Token · this tab</span>}
            <a className="ops-link" href="/">Overview</a>
            {token && <button className="ops-button ops-button--ghost" type="button" onClick={signOut}>Sign out</button>}
          </div>
        </div>
      </header>
      <main className="ops-main" id="main">
        <div className="ops-shell">
          <h1 className="sr-only">Agnos operator console</h1>
          <p className="sr-only" role="status" aria-live="polite">{liveMessage}</p>
          <div className="banners">
            {health === 'offline' && <Banner alert title="API unreachable" copy={`No response from the control plane${healthDetail ? ` (${healthDetail})` : ''}. Check that the local API is running.${lastSessionAt ? ` Last update ${TIME_FORMAT.format(lastSessionAt)}.` : ''}`}><button className="ops-button" type="button" onClick={retryConnection}>Retry connection</button></Banner>}
            {health === 'degraded' && <Banner type="warn" title="Store degraded" copy="The API is reachable but its durable store is unavailable (HTTP 503). Run state, history, and retries may fail until the store recovers."><button className="ops-button" type="button" onClick={() => void checkHealth(false)}>Recheck health</button></Banner>}
            {health === 'no-session' && token === null && <Banner type="danger" title="Session rejected" copy="The API rejected this token (401). The stored token was cleared."><a className="ops-button ops-button--primary" href="/login?next=/console">Sign in again</a></Banner>}
            {refreshVisible && <Banner type="info" title="Showing the last loaded data" copy={refreshCopy}><button className="ops-button" type="button" onClick={retryRefresh}>Retry refresh</button></Banner>}
          </div>
          {!token ? (
            <section className="gate" aria-labelledby="gate-title">
              <p className="eyebrow">Authentication required</p>
              <h2 className="gate__title" id="gate-title">{health === 'no-session' && fetchFailures > 0 ? <>Reconnect to the <em>control plane.</em></> : <>Sign in to run the <em>control plane.</em></>}</h2>
              <p className="gate__copy">The console uses the single deployment token issued by your local operator. The token is kept in this tab&apos;s session storage only.</p>
              <a className="ops-button ops-button--primary ops-button--lg" href="/login?next=/console">Sign in with token <span className="ops-button__glyph" aria-hidden="true">→</span></a>
              <dl className="gate__facts"><div><dt>Check</dt><dd><code>GET /health</code></dd></div><div><dt>Header</dt><dd><code>Authorization: Bearer …</code></dd></div><div><dt>Storage</dt><dd>Session storage · this tab</dd></div><div><dt>Accounts</dt><dd>None · no cookies · no recovery</dd></div></dl>
            </section>
          ) : (
            <div className="ops">
              <form className="launch" aria-labelledby="launch-title" onSubmit={launch}>
                <div className="launch__main"><p className="eyebrow">Launch</p><h2 className="launch__title" id="launch-title">Smoke suite</h2><p className="launch__copy">One request to the API, one Chromium run against the operator target, one evidence set back. No parameters, no arbitrary targets.</p></div>
                <div className="launch__context"><label htmlFor="conversation-context">Conversation context <span className="launch__optional">optional</span></label><textarea id="conversation-context" name="conversationContext" maxLength={8000} value={launchContext} onChange={(event) => setLaunchContext(event.target.value)} aria-describedby="conversation-context-help" rows={3} placeholder="Add bounded operator context for this run." /><p id="conversation-context-help">Stored with run as inert operator text. Never used to select target or execute commands. 8,000 characters maximum.</p></div>
                <div className="launch__side"><button className={`ops-button ops-button--primary ops-button--launch${launchBusy ? ' is-busy' : ''}`} type="submit" disabled={!online || launchBusy}><span>{launchBusy ? 'Submitting…' : 'Run smoke suite'}</span><span className="ops-button__glyph" aria-hidden="true">→</span></button><p className="launch__note" role="status" aria-live="polite">{launchBusy ? 'Submitting run…' : health === 'offline' ? 'Disabled while the API is unreachable.' : launchError || (health === 'checking' ? 'Waiting for the API.' : health === 'degraded' ? 'Store degraded — launches may fail.' : 'Only the checked-in smoke suite can run.')}</p></div>
              </form>
              <div className="ops-grid">
                <section className="run-panel" aria-labelledby="current-title">
                  <div className="panel__head"><h2 id="current-title">Current run</h2><div className="panel__tools">{currentRun && <><button className="ops-button ops-button--sm" type="button" onClick={() => void copyId(currentRun.id)}>{copiedId === currentRun.id ? 'Copied' : 'Copy ID'}</button>{(currentRun.status === 'queued' || currentRun.status === 'running') && <button className="ops-button ops-button--sm ops-button--danger" type="button" disabled={cancelBusy || Boolean(currentRun.cancelRequestedAt) || health === 'offline'} aria-label={cancelBusy || currentRun.cancelRequestedAt ? 'Cancellation requested, waiting for the worker' : `Cancel this run, ${shortId(currentRun.id)}`} onClick={cancel}>{cancelBusy || currentRun.cancelRequestedAt ? 'Canceling…' : 'Cancel run'}</button>}</>}</div></div>
                  <RunDetails run={currentRun} loading={detailLoading} onDownload={downloadArtifact} updatesPaused={updatesPaused && currentRun?.id === selectedId} />
                </section>
                <RunHistory runs={history.items} selectedId={selectedId} state={history} onRefresh={() => void loadHistory()} onRetry={() => void loadHistory()} onSelect={(id) => void selectRun(id)} />
              </div>
              <div className="ops-grid ops-grid--even">
                <AuditPanel state={audit} onRefresh={() => void loadAudit()} onRetry={() => void loadAudit()} />
                <DeadLettersPanel
                  state={deadLetters}
                  audit={audit}
                  confirming={confirming}
                  busyId={retryBusy}
                  retryError={retryError}
                  onRefresh={() => void loadDeadLetters()}
                  onRetry={(id) => { setConfirming(id); setRetryError(null); }}
                  onConfirm={retryStatusReport}
                  onKeep={() => setConfirming(null)}
                />
              </div>
            </div>
          )}
        </div>
      </main>
      <footer className="site-footer">
        <div className="shell">
          <div className="footer-plate">
            <div className="footer-top">
              <div>
                <a className="brand" href="/" aria-label="Agnos home">
                  <svg className="brand-mark" viewBox="0 0 34 34" width="30" height="30" aria-hidden="true" focusable="false">
                    <rect className="brand-mark__bg" width="34" height="34" rx="9" />
                    <path className="brand-mark__line" d="M10 12l5 5-5 5M18 22h7" />
                  </svg>
                  <span className="brand-name">Agnos</span>
                </a>
                <p className="brand-sub">Evidence control</p>
                <p className="footer-tagline">Local-first QA control plane. One fixed suite, a separate Chromium worker, and an authenticated evidence trail.</p>
              </div>

              <nav className="footer-nav" aria-label="Footer">
                <div className="footer-col">
                  <h2>Product</h2>
                  <ul>
                    <li><a href="/">Overview</a></li>
                    <li><a href="/#station-1">The loop</a></li>
                    <li><a href="/console">Console</a></li>
                  </ul>
                </div>
                <div className="footer-col">
                  <h2>Evidence</h2>
                  <ul>
                    <li><a href="/#station-3">result.json</a></li>
                    <li><a href="/#station-3">Trace status</a></li>
                    <li><a href="/#station-3">failure.png</a></li>
                  </ul>
                </div>
                <div className="footer-col">
                  <h2>System</h2>
                  <ul>
                    <li><a href="/#station-4">Limits</a></li>
                    <li><a href="/login?next=/console">Sign in</a></li>
                    <li><a href="/#capabilities-title">Capabilities</a></li>
                  </ul>
                </div>
              </nav>
            </div>

            <div className="footer-status">
              <div className="footer-status__group">
                <span className="lamp" aria-hidden="true" />
                <span className="footer-status__strong">Local control plane</span>
                <span className="footer-status__detail">Loopback-bound · development software</span>
              </div>
              <a className="footer-status__link" href="/">Back to overview <span aria-hidden="true">→</span></a>
            </div>

            <div className="footer-monogram footer-liquid-word" aria-hidden="true">Agnos</div>

            <div className="footer-base">
              <p className="footer-legal">Phase 0 developer preview. Not production-ready. Use only operator-controlled systems and synthetic data; do not expose the API or worker publicly.</p>
              <span className="footer-stamp">Rev 0.1 · Local</span>
            </div>
          </div>
        </div>
      </footer>
    </>
  );
}
