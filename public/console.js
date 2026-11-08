import { readToken, clearToken, apiFetch } from "./session.js";

var POLL_MS = 1200;
var STATUS_LABEL = {
  queued: "Queued",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  interrupted: "Interrupted",
  canceled: "Canceled"
};
var STATUS_TONE = {
  queued: "queued",
  running: "running",
  passed: "passed",
  failed: "failed",
  interrupted: "interrupted",
  canceled: "canceled"
};
var TERMINAL = new Set(["passed", "failed", "interrupted", "canceled"]);
var DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

function node(tag, className, text) {
  var element = document.createElement(tag);
  if (className) {
    element.className = className;
  }
  if (text !== undefined && text !== null) {
    element.textContent = text;
  }
  return element;
}

function initConsole() {
  var gate = document.querySelector("[data-gate]");
  var gateMessage = document.querySelector("[data-gate-message]");
  var app = document.querySelector("[data-console-app]");
  var apiStatePill = document.querySelector("[data-api-state]");
  var apiStateLabel = document.querySelector("[data-api-state-label]");
  var signOutButton = document.querySelector("[data-sign-out]");
  var signedOutControl = document.querySelector("[data-signed-out]");
  var signedInControl = document.querySelector("[data-signed-in]");
  var refreshButton = document.querySelector("[data-refresh]");
  var launchButton = document.querySelector("[data-launch]");
  var launchNote = document.querySelector("[data-launch-note]");
  var noticeBox = document.querySelector("[data-notice]");
  var liveRegion = document.querySelector("[data-live]");
  var currentEmpty = document.querySelector("[data-current-empty]");
  var currentBody = document.querySelector("[data-current-body]");
  var cancelButton = document.querySelector("[data-cancel]");
  var copyButton = document.querySelector("[data-copy-id]");
  var runIdValue = document.querySelector("[data-run-id]");
  var runStatusValue = document.querySelector("[data-run-status]");
  var runCreatedValue = document.querySelector("[data-run-created]");
  var runStartedValue = document.querySelector("[data-run-started]");
  var runFinishedValue = document.querySelector("[data-run-finished]");
  var runDurationValue = document.querySelector("[data-run-duration]");
  var runTriggerValue = document.querySelector("[data-run-trigger]");
  var progressRow = document.querySelector("[data-run-progress]");
  var progressLabel = document.querySelector("[data-progress-label]");
  var errorRow = document.querySelector("[data-run-error]");
  var errorText = document.querySelector("[data-run-error-text]");
  var resultRow = document.querySelector("[data-run-result]");
  var resultText = document.querySelector("[data-run-result-text]");
  var artifactList = document.querySelector("[data-run-artifacts]");
  var artifactsEmpty = document.querySelector("[data-artifacts-empty]");
  var historyList = document.querySelector("[data-history]");
  var historyEmpty = document.querySelector("[data-history-empty]");
  var historyCount = document.querySelector("[data-history-count]");
  var deadLetterList = document.querySelector("[data-dead-letters]");
  var deadLetterEmpty = document.querySelector("[data-dead-letters-empty]");
  var deadLetterCount = document.querySelector("[data-dead-letter-count]");
  var deadLetterRefresh = document.querySelector("[data-dead-letter-refresh]");
  var auditList = document.querySelector("[data-audit]");
  var auditEmpty = document.querySelector("[data-audit-empty]");
  var auditCount = document.querySelector("[data-audit-count]");
  var auditRefresh = document.querySelector("[data-audit-refresh]");

  if (!gate || !app || !apiStatePill || !launchButton || !historyList) {
    return;
  }

  var token = readToken();
  var apiState = "unknown";
  var selectedId = null;
  var selectedStatus = null;
  var currentRun = null;
  var runs = [];
  var pollTimer = null;
  var pollGeneration = 0;
  var busy = false;
  var canceling = false;
  var noticeTimer = null;

  function setApiState(state, label) {
    apiState = state;
    apiStatePill.dataset.state = state;
    if (apiStateLabel) {
      apiStateLabel.textContent = label;
    }
    launchButton.disabled = state !== "online" || busy;
  }

  function renderSession() {
    var hasSession = token !== null;
    if (signedOutControl) {
      signedOutControl.hidden = hasSession;
    }
    if (signedInControl) {
      signedInControl.hidden = !hasSession;
    }
  }

  function setGate(message) {
    gate.hidden = false;
    app.hidden = true;
    if (gateMessage) {
      gateMessage.textContent = message || "";
      gateMessage.hidden = !message;
    }
  }

  function showApp() {
    gate.hidden = true;
    app.hidden = false;
  }

  function notice(message, tone, ttl) {
    if (noticeTimer) {
      window.clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    if (!message) {
      noticeBox.hidden = true;
      noticeBox.textContent = "";
      return;
    }
    noticeBox.hidden = false;
    noticeBox.dataset.tone = tone || "info";
    noticeBox.textContent = message;
    if (ttl) {
      noticeTimer = window.setTimeout(function () {
        noticeBox.hidden = true;
        noticeBox.textContent = "";
      }, ttl);
    }
  }

  function announce(message) {
    if (!liveRegion) {
      return;
    }
    liveRegion.textContent = "";
    window.setTimeout(function () {
      liveRegion.textContent = message;
    }, 40);
  }

  function expire() {
    clearToken();
    token = null;
    stopPoll();
    selectedId = null;
    selectedStatus = null;
    currentRun = null;
    renderSession();
    setApiState("offline", "No session");
    setGate("This token was rejected by the API. Sign in again to continue.");
  }

  async function call(path, options) {
    var response = await apiFetch(path, token, options);
    if (response.status === 401) {
      expire();
      throw new Error("unauthorized");
    }
    return response;
  }

  function stamp(value) {
    if (!value) {
      return "—";
    }
    var date = new Date(value);
    return Number.isNaN(date.valueOf()) ? "—" : DATE_FORMAT.format(date);
  }

  function duration(run) {
    if (!run.startedAt) {
      return "—";
    }
    var start = new Date(run.startedAt).valueOf();
    var end = run.finishedAt ? new Date(run.finishedAt).valueOf() : Date.now();
    if (Number.isNaN(start) || Number.isNaN(end) || end < start) {
      return "—";
    }
    var seconds = (end - start) / 1000;
    if (seconds < 60) {
      return seconds.toFixed(1) + "s";
    }
    var minutes = Math.floor(seconds / 60);
    return minutes + "m " + String(Math.round(seconds % 60)).padStart(2, "0") + "s";
  }

  function statusLabel(status) {
    return STATUS_LABEL[status] || "Unknown";
  }

  function statusClass(status) {
    return "status status--" + (STATUS_TONE[status] || "unknown");
  }

  function triggerLabel(run) {
    if (run.trigger === "github") {
      var target = [run.repository, run.pullNumber ? "#" + run.pullNumber : ""].filter(Boolean).join("");
      return target ? "github · " + target : "github";
    }
    return "api";
  }

  function renderStatus(element, status) {
    element.className = statusClass(status);
    element.textContent = statusLabel(status);
  }

  function renderCancelControl() {
    if (!cancelButton) {
      return;
    }
    var active = currentRun && (currentRun.status === "queued" || currentRun.status === "running");
    if (!active) {
      cancelButton.hidden = true;
      return;
    }
    var pending = canceling || Boolean(currentRun.cancelRequestedAt);
    cancelButton.hidden = false;
    cancelButton.disabled = pending;
    cancelButton.textContent = pending ? "Canceling…" : "Cancel run";
    cancelButton.setAttribute("aria-label", pending ? "Cancellation requested" : "Cancel this run");
  }

  function renderRun(run) {
    currentRun = run;
    selectedId = run.id;
    currentEmpty.hidden = true;
    currentBody.hidden = false;
    if (copyButton) {
      copyButton.hidden = false;
    }
    renderCancelControl();

    runIdValue.textContent = run.id;
    runIdValue.title = run.id;
    renderStatus(runStatusValue, run.status);
    runCreatedValue.textContent = stamp(run.createdAt);
    runStartedValue.textContent = stamp(run.startedAt);
    runFinishedValue.textContent = stamp(run.finishedAt);
    runDurationValue.textContent = duration(run);
    runTriggerValue.textContent = triggerLabel(run);

    var active = run.status === "queued" || run.status === "running";
    progressRow.hidden = !active;
    if (active && progressLabel) {
      progressLabel.textContent = run.cancelRequestedAt
        ? "Cancellation requested — waiting for the worker to stop."
        : run.status === "queued"
          ? "Queued — waiting for a dispatch slot."
          : "Running — waiting for the Chromium worker.";
    }

    errorRow.hidden = !run.error || run.status === "canceled";
    errorText.textContent = run.status === "canceled" ? "" : run.error || "";

    resultRow.hidden = !run.result;
    if (run.result) {
      var serialized = JSON.stringify(run.result, null, 2);
      resultText.textContent = serialized.length > 6000 ? serialized.slice(0, 6000) + "\n…" : serialized;
    } else {
      resultText.textContent = "";
    }

    artifactList.textContent = "";
    var artifacts = Array.isArray(run.artifacts) ? run.artifacts : [];
    artifactsEmpty.hidden = artifacts.length > 0;
    artifacts.forEach(function (name) {
      var row = node("li", "artifact-row");
      var meta = node("span", "artifact-row__meta");
      meta.append(node("span", "artifact-row__name", name), node("span", "artifact-row__kind", name.slice(name.lastIndexOf(".") + 1).toUpperCase()));
      var button = node("button", "button button--quiet button--small", "Download");
      button.type = "button";
      button.dataset.artifact = name;
      button.setAttribute("aria-label", "Download " + name);
      row.append(meta, button);
      artifactList.append(row);
    });

    if (selectedStatus !== run.status) {
      selectedStatus = run.status;
      announce("Run " + run.id.slice(0, 8) + " is " + statusLabel(run.status).toLowerCase() + ".");
    }

    markSelected();
  }

  function markSelected() {
    historyList.querySelectorAll("[data-run-select]").forEach(function (button) {
      var isCurrent = button.dataset.runSelect === selectedId;
      if (isCurrent) {
        button.setAttribute("aria-current", "true");
      } else {
        button.removeAttribute("aria-current");
      }
    });
  }

  function renderHistory() {
    historyList.textContent = "";
    var ordered = runs.slice().reverse();
    historyEmpty.hidden = ordered.length > 0;
    if (historyCount) {
      historyCount.textContent = ordered.length + (ordered.length === 1 ? " run" : " runs");
    }

    ordered.forEach(function (run) {
      var row = node("button", "history-row");
      row.type = "button";
      row.dataset.runSelect = run.id;
      row.setAttribute("aria-label", "Open run " + run.id.slice(0, 8) + ", " + statusLabel(run.status).toLowerCase());

      row.append(
        node("span", "history-row__id mono", run.id.slice(0, 8)),
        (function () {
          var status = node("span", statusClass(run.status), statusLabel(run.status));
          return status;
        })(),
        node("span", "history-row__trigger", triggerLabel(run)),
        node("span", "history-row__time", stamp(run.createdAt)),
        node("span", "history-row__artifacts mono", String(Array.isArray(run.artifacts) ? run.artifacts.length : 0))
      );

      if (run.id === selectedId) {
        row.setAttribute("aria-current", "true");
      }
      historyList.append(row);
    });
  }

  function outcomeTone(outcome) {
    if (outcome === "succeeded" || outcome === "accepted") {
      return "passed";
    }
    if (outcome === "denied") {
      return "failed";
    }
    return "unknown";
  }

  function shortId(value) {
    return typeof value === "string" && value.length > 8 ? value.slice(0, 8) : value;
  }

  function renderDeadLetters(items) {
    if (!deadLetterList) {
      return;
    }
    deadLetterList.textContent = "";
    if (deadLetterEmpty) {
      deadLetterEmpty.hidden = items.length > 0;
    }
    if (deadLetterCount) {
      deadLetterCount.textContent = items.length ? String(items.length) : "";
    }

    items.forEach(function (item) {
      var row = node("li", "ops-row");
      var main = node("div", "ops-row__main");
      var target = item.repository
        ? item.repository + (item.pullNumber ? "#" + item.pullNumber : "")
        : "Run " + shortId(item.id);
      main.append(
        node("span", "ops-row__title", target),
        node("span", "ops-row__meta", (item.status || "unknown") + " · " + (item.statusReportAttempts || 0) + " attempts · " + (item.statusReportLastError || "no error recorded"))
      );

      var side = node("div", "ops-row__side");
      side.append(node("span", "ops-row__time", stamp(item.finishedAt || item.statusReportDeadLetteredAt)));
      var retry = node("button", "button button--quiet button--small", "Retry");
      retry.type = "button";
      retry.dataset.deadLetterRetry = item.id;
      retry.setAttribute("aria-label", "Retry status report for " + target);
      side.append(retry);

      row.append(main, side);
      deadLetterList.append(row);
    });
  }

  function renderAudit(items) {
    if (!auditList) {
      return;
    }
    auditList.textContent = "";
    if (auditEmpty) {
      auditEmpty.hidden = items.length > 0;
    }
    if (auditCount) {
      auditCount.textContent = items.length ? String(items.length) : "";
    }

    items.forEach(function (item) {
      var row = node("li", "ops-row");
      var main = node("div", "ops-row__main");
      var detail = [
        item.resourceType,
        item.resourceId ? shortId(item.resourceId) : "",
        item.detail && item.detail.reason ? item.detail.reason : ""
      ].filter(Boolean).join(" · ");
      main.append(
        node("span", "ops-row__title", item.operation || "unknown"),
        node("span", "ops-row__meta", detail || item.requestId || "")
      );

      var side = node("div", "ops-row__side");
      var outcome = node("span", "status status--" + outcomeTone(item.outcome), item.outcome || "unknown");
      side.append(outcome, node("span", "ops-row__time", stamp(item.createdAt)));
      row.append(main, side);
      auditList.append(row);
    });
  }

  async function loadDeadLetters() {
    if (!deadLetterList) {
      return;
    }
    var response = await call("/github/status-reports/dead-letters");
    if (!response.ok) {
      throw new Error("Could not load status dead letters.");
    }
    var items = await response.json();
    renderDeadLetters(Array.isArray(items) ? items : []);
  }

  async function loadAudit() {
    if (!auditList) {
      return;
    }
    var response = await call("/audit-events");
    if (!response.ok) {
      throw new Error("Could not load the audit trail.");
    }
    var items = await response.json();
    renderAudit(Array.isArray(items) ? items : []);
  }

  async function loadOps() {
    await Promise.all([loadDeadLetters(), loadAudit()]).catch(function (error) {
      if (error.message === "unauthorized") {
        throw error;
      }
      notice(error.message || "Could not load operations data.", "error");
    });
  }

  async function retryStatusReport(runId, button) {
    if (!runId) {
      return;
    }
    button.disabled = true;
    button.textContent = "Retrying…";
    try {
      var response = await call("/runs/" + runId + "/status-report/retry", { method: "POST" });
      if (response.status === 202) {
        notice("Status report re-queued.", "ok", 4000);
        announce("Status report re-queued.");
      } else if (response.status === 409) {
        notice("That status report is no longer dead-lettered.", "info", 4000);
      } else if (response.status === 404) {
        notice("That run no longer exists.", "error");
      } else {
        throw new Error("Could not retry the status report.");
      }
      await loadOps();
      await loadRuns().catch(function () {});
    } catch (error) {
      if (error.message !== "unauthorized") {
        notice(error.message || "Could not retry the status report.", "error");
        button.disabled = false;
        button.textContent = "Retry";
      }
    }
  }

  async function loadRuns() {
    var response = await call("/runs");
    if (!response.ok) {
      throw new Error("Could not load runs.");
    }
    runs = await response.json();
    if (!Array.isArray(runs)) {
      runs = [];
    }
    renderHistory();
    if (!selectedId && runs.length > 0) {
      await selectRun(runs[runs.length - 1].id);
    }
  }

  function stopPoll() {
    pollGeneration += 1;
    if (pollTimer) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function poll(runId) {
    stopPoll();
    var generation = pollGeneration;

    async function tick() {
      if (generation !== pollGeneration || !token) {
        return;
      }
      try {
        var response = await call("/runs/" + runId);
        if (generation !== pollGeneration) {
          return;
        }
        if (response.status === 404) {
          stopPoll();
          notice("That run no longer exists.", "error");
          return;
        }
        if (!response.ok) {
          throw new Error("Could not refresh the run.");
        }
        var run = await response.json();
        if (generation !== pollGeneration) {
          return;
        }
        if (selectedId === run.id) {
          renderRun(run);
        }
        if (TERMINAL.has(run.status)) {
          stopPoll();
          if (run.status === "passed") {
            notice("Run passed.", "ok", 5000);
          } else if (run.status === "failed") {
            notice(run.error || "Run failed.", "error");
          } else if (run.status === "canceled") {
            notice("Run canceled.", "info", 4000);
          } else {
            notice("Run was interrupted by an API restart.", "error");
          }
          await loadRuns().catch(function () {});
          await loadOps().catch(function () {});
        }
      } catch (error) {
        if (error.message === "unauthorized") {
          stopPoll();
        }
      }
    }

    tick();
    pollTimer = window.setInterval(tick, POLL_MS);
  }

  async function selectRun(runId) {
    stopPoll();
    var previousId = selectedId;
    selectedId = runId;
    selectedStatus = null;
    try {
      var response = await call("/runs/" + runId);
      if (!response.ok) {
        throw new Error("Could not open that run.");
      }
      var run = await response.json();
      renderRun(run);
      markSelected();
      if (!TERMINAL.has(run.status)) {
        poll(run.id);
      }
    } catch (error) {
      selectedId = previousId;
      markSelected();
      if (error.message !== "unauthorized") {
        notice("Could not open that run.", "error");
      }
    }
  }

  async function launch() {
    if (busy || apiState !== "online" || !token) {
      return;
    }
    busy = true;
    launchButton.disabled = true;
    launchButton.classList.add("is-loading");
    if (launchNote) {
      launchNote.textContent = "Submitting run…";
    }

    try {
      var response = await call("/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ suite: "smoke" })
      });
      if (response.status !== 202) {
        var failure = await response.json().catch(function () { return null; });
        throw new Error((failure && failure.error) || "Could not start the run.");
      }
      var run = await response.json();
      notice("Smoke run queued.", "ok", 4000);
      announce("Smoke run queued.");
      renderRun(run);
      poll(run.id);
      await loadRuns().catch(function () {});
      await loadOps().catch(function () {});
    } catch (error) {
      if (error.message !== "unauthorized") {
        notice(error.message || "Could not start the run.", "error");
      }
    } finally {
      busy = false;
      launchButton.disabled = apiState !== "online";
      launchButton.classList.remove("is-loading");
      if (launchNote) {
        launchNote.textContent = "Only the checked-in smoke suite can run.";
      }
    }
  }

  async function cancelRun() {
    if (!selectedId || canceling) {
      return;
    }
    if (apiState !== "online" || !token) {
      notice("Cannot cancel while the API is offline.", "error");
      return;
    }
    var runId = selectedId;
    canceling = true;
    renderCancelControl();
    try {
      var response = await call("/runs/" + runId + "/cancel", { method: "POST" });
      if (response.status === 404) {
        if (selectedId === runId) {
          stopPoll();
          notice("That run no longer exists.", "error");
          await loadRuns().catch(function () {});
        }
        return;
      }
      if (response.status === 409) {
        notice("That run already finished.", "info");
        if (selectedId === runId) {
          await selectRun(runId);
        }
        await loadRuns().catch(function () {});
        return;
      }
      if (!response.ok) {
        throw new Error("Could not cancel the run.");
      }
      var run = await response.json();
      if (selectedId === run.id) {
        renderRun(run);
        if (!TERMINAL.has(run.status)) {
          poll(run.id);
        }
      }
      if (run.status === "canceled") {
        notice("Run canceled.", "ok", 4000);
        announce("Run canceled.");
      } else {
        notice("Cancellation requested. The worker will stop shortly.", "info", 4000);
        announce("Cancellation requested.");
      }
      await loadRuns().catch(function () {});
      await loadOps().catch(function () {});
    } catch (error) {
      if (error.message !== "unauthorized") {
        notice(error.message || "Could not cancel the run.", "error");
      }
    } finally {
      canceling = false;
      renderCancelControl();
    }
  }

  async function refresh() {
    if (busy || !token) {
      return;
    }
    busy = true;
    refreshButton.disabled = true;
    try {
      if (apiState !== "online") {
        await connect();
      } else {
        await loadRuns();
        if (selectedId) {
          await selectRun(selectedId);
        }
        await loadOps().catch(function () {});
        notice("Console refreshed.", "ok", 2500);
      }
    } catch (error) {
      if (error.message !== "unauthorized") {
        notice("Could not refresh the console.", "error");
      }
    } finally {
      busy = false;
      refreshButton.disabled = false;
    }
  }

  async function downloadArtifact(name) {
    if (!selectedId) {
      return;
    }
    try {
      var response = await call("/runs/" + selectedId + "/artifacts/" + encodeURIComponent(name));
      if (!response.ok) {
        throw new Error("Artifact is no longer available.");
      }
      var blob = await response.blob();
      var url = URL.createObjectURL(blob);
      var link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
      announce("Downloading " + name + ".");
    } catch (error) {
      if (error.message !== "unauthorized") {
        notice(error.message || "Could not download the artifact.", "error");
      }
    }
  }

  async function connect() {
    setApiState("checking", "Checking API");
    notice("");
    try {
      var response = await call("/health");
      if (response.status === 503) {
        setApiState("offline", "API degraded");
        showApp();
        notice("The API is reachable but its durable store is unavailable. Try again after the database recovers.", "error");
        return;
      }
      if (!response.ok) {
        throw new Error("API returned " + response.status);
      }
      setApiState("online", "API online");
      showApp();
      await loadRuns();
      await loadOps();
    } catch (error) {
      if (error.message === "unauthorized") {
        return;
      }
      setApiState("offline", "API unreachable");
      showApp();
      notice("Cannot reach the API. Start the local server, then press Refresh.", "error");
    }
  }

  signOutButton.addEventListener("click", function () {
    clearToken();
    token = null;
    stopPoll();
    selectedId = null;
    selectedStatus = null;
    currentRun = null;
    renderSession();
    setApiState("offline", "Signed out");
    setGate("");
  });

  launchButton.addEventListener("click", launch);
  refreshButton.addEventListener("click", refresh);

  if (deadLetterRefresh) {
    deadLetterRefresh.addEventListener("click", async function () {
      deadLetterRefresh.disabled = true;
      try {
        await loadDeadLetters();
        announce("Status dead letters refreshed.");
      } catch (error) {
        if (error.message !== "unauthorized") {
          notice("Could not refresh status dead letters.", "error");
        }
      } finally {
        deadLetterRefresh.disabled = false;
      }
    });
  }

  if (auditRefresh) {
    auditRefresh.addEventListener("click", async function () {
      auditRefresh.disabled = true;
      try {
        await loadAudit();
        announce("Audit trail refreshed.");
      } catch (error) {
        if (error.message !== "unauthorized") {
          notice("Could not refresh the audit trail.", "error");
        }
      } finally {
        auditRefresh.disabled = false;
      }
    });
  }

  if (deadLetterList) {
    deadLetterList.addEventListener("click", function (event) {
      var button = event.target.closest("[data-dead-letter-retry]");
      if (button) {
        retryStatusReport(button.dataset.deadLetterRetry, button);
      }
    });
  }
  if (cancelButton) {
    cancelButton.addEventListener("click", cancelRun);
  }

  if (copyButton) {
    copyButton.addEventListener("click", async function () {
      if (!selectedId) {
        return;
      }
      try {
        await navigator.clipboard.writeText(selectedId);
        announce("Run ID copied.");
        notice("Run ID copied.", "ok", 2000);
      } catch (error) {
        notice("Clipboard is unavailable in this browser.", "error");
      }
    });
  }

  historyList.addEventListener("click", function (event) {
    var button = event.target.closest("[data-run-select]");
    if (button) {
      selectRun(button.dataset.runSelect);
    }
  });

  artifactList.addEventListener("click", function (event) {
    var button = event.target.closest("[data-artifact]");
    if (button) {
      downloadArtifact(button.dataset.artifact);
    }
  });

  window.addEventListener("beforeunload", stopPoll);

  renderSession();

  if (!token) {
    setApiState("offline", "No session");
    setGate("");
    return;
  }
  connect();
}

if (document.body && document.body.getAttribute("data-page") === "console") {
  initConsole();
}
