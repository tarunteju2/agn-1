import { readToken, saveToken, clearToken } from "./session.js";

var NEXT_TARGETS = new Set(["/console"]);

function initLanding() {
  var signedOutControl = document.querySelector("[data-signed-out]");
  var signedInControl = document.querySelector("[data-signed-in]");
  var signOutButton = document.querySelector("[data-sign-out]");
  var primaryCta = document.querySelector("[data-primary-cta]");

  if (!signedOutControl || !signedInControl || !signOutButton) {
    return;
  }

  function renderSession() {
    var hasSession = readToken() !== null;
    signedOutControl.hidden = hasSession;
    signedInControl.hidden = !hasSession;

    if (primaryCta) {
      primaryCta.setAttribute("href", hasSession ? "/console" : "/login?next=/console");
    }
  }

  signOutButton.addEventListener("click", function () {
    clearToken();
    renderSession();
    if (!signedOutControl.hidden) {
      signedOutControl.focus({ preventScroll: true });
    }
  });

  renderSession();
}

function initLogin() {
  var form = document.querySelector("#login-form");
  var input = document.querySelector("#api-token");
  var submit = document.querySelector("[data-login-submit]");
  var reveal = document.querySelector("[data-token-reveal]");
  var revealLabel = document.querySelector("[data-token-reveal-label]");
  var errorBox = document.querySelector("#login-error");
  var progress = document.querySelector("#login-progress");
  var submitLabel = document.querySelector("[data-submit-label]");
  var loadingLabel = document.querySelector("[data-submit-loading]");

  if (!form || !input || !submit || !reveal || !revealLabel || !errorBox || !progress || !submitLabel || !loadingLabel) {
    return;
  }

  var requestedNext = new URLSearchParams(window.location.search).get("next");
  var destination = NEXT_TARGETS.has(requestedNext) ? requestedNext : "/";
  var checking = false;

  function setError(message) {
    errorBox.textContent = message || "";
    errorBox.hidden = !message;

    if (message) {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-errormessage", "login-error");
    } else {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-errormessage");
    }
  }

  function setBusy(isBusy) {
    checking = isBusy;
    submit.disabled = isBusy;
    submit.classList.toggle("is-loading", isBusy);
    submitLabel.hidden = isBusy;
    loadingLabel.hidden = !isBusy;

    if (isBusy) {
      form.setAttribute("aria-busy", "true");
    } else {
      form.removeAttribute("aria-busy");
    }
  }

  input.addEventListener("input", function () {
    if (!errorBox.hidden) {
      setError("");
    }
  });

  reveal.addEventListener("click", function () {
    var willShow = input.type === "password";
    input.type = willShow ? "text" : "password";
    reveal.setAttribute("aria-pressed", willShow ? "true" : "false");
    reveal.setAttribute("aria-label", willShow ? "Hide API token" : "Show API token");
    revealLabel.textContent = willShow ? "Hide" : "Show";
  });

  form.addEventListener("submit", async function (event) {
    event.preventDefault();

    if (checking) {
      return;
    }

    setError("");
    var token = input.value.trim();

    if (!token) {
      setError("Enter an API token.");
      input.focus({ preventScroll: true });
      return;
    }

    var submitHadFocus = document.activeElement === submit;
    setBusy(true);
    progress.textContent = "Checking token…";

    if (submitHadFocus) {
      input.focus({ preventScroll: true });
    }

    var failure = "";

    try {
      var response = await fetch("/health", {
        method: "GET",
        headers: {
          "Authorization": "Bearer " + token
        },
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error"
      });

      if (response.status === 200) {
        if (!saveToken(token)) {
          failure = "Cannot save this session in this browser.";
        } else {
          input.value = "";
          progress.textContent = "";
          window.location.assign(destination);
          return;
        }
      } else if (response.status === 401) {
        failure = "Invalid API token.";
      } else {
        failure = "Cannot reach the API.";
      }
    } catch (error) {
      failure = "Cannot reach the API.";
    } finally {
      setBusy(false);
      if (failure) {
        progress.textContent = "";
      }
    }

    if (failure) {
      setError(failure);
      input.focus({ preventScroll: true });
    }
  });
}

if (document.body && document.body.getAttribute("data-page") === "landing") {
  initLanding();
} else if (document.body && document.body.getAttribute("data-page") === "login") {
  initLogin();
}
