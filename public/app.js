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

function initJourney() {
  var root = document.documentElement;
  var revealables = Array.prototype.slice.call(
    document.querySelectorAll(".loop-step, .evidence-card, [data-reveal]")
  );
  var railNodes = Array.prototype.slice.call(document.querySelectorAll(".rail-node"));
  var stations = railNodes
    .map(function (node) {
      return document.getElementById(node.getAttribute("data-station"));
    })
    .filter(function (station) {
      return station !== null;
    });

  if (!revealables.length || !stations.length) {
    return;
  }

  /* Reduced motion and no JS both leave every element fully visible and the
     rail in its resting state; the choreography never gates content. */
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return;
  }

  if (!("IntersectionObserver" in window)) {
    revealables.forEach(function (el) {
      el.classList.add("in");
    });
    return;
  }

  /* Anchor jumps and back/forward navigation can move elements across the
     viewport without any observer threshold crossing, which would leave
     their reveals pending and the rail stale. Reconcile on a rAF-throttled
     scroll/resize pass; observers stay primary for ordinary scrolling. */
  function reconcile() {
    var viewportBottom = window.innerHeight * 0.92;
    revealables.forEach(function (el) {
      if (!el.classList.contains("in") && el.getBoundingClientRect().top < viewportBottom) {
        el.classList.add("in");
        revealer.unobserve(el);
      }
    });

    var bandTop = window.innerHeight * 0.2;
    var bandBottom = window.innerHeight * 0.45;
    var activeId = null;
    stations.forEach(function (station) {
      var rect = station.getBoundingClientRect();
      if (rect.top < bandBottom && rect.bottom > bandTop) {
        activeId = station.id;
      }
    });
    railNodes.forEach(function (node) {
      var station = document.getElementById(node.getAttribute("data-station"));
      if (!station) {
        return;
      }
      if (activeId === station.id) {
        node.classList.add("is-active");
        node.classList.remove("is-done");
        node.setAttribute("aria-current", "step");
      } else if (station.getBoundingClientRect().top < 0) {
        node.classList.remove("is-active");
        node.classList.add("is-done");
        node.removeAttribute("aria-current");
      } else {
        node.classList.remove("is-active", "is-done");
        node.removeAttribute("aria-current");
      }
    });
  }

  var reconcileQueued = false;
  function queueReconcile() {
    if (reconcileQueued) {
      return;
    }
    reconcileQueued = true;
    requestAnimationFrame(function () {
      reconcileQueued = false;
      reconcile();
    });
  }

  /* Once-only staggered reveal per element. */
  var revealer = new IntersectionObserver(
    function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting || entry.boundingClientRect.top < 0) {
          entry.target.classList.add("in");
          revealer.unobserve(entry.target);
        }
      });
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.05 }
  );

  /* Rail node advancement trigger: active while a station is in view, done
     once passed. Purely presentational; content stays readable either way.
     The callback defers to the reconciler above so band crossings from
     observers and from jumps resolve to one deterministic state. */
  var tracker = new IntersectionObserver(
    function () {
      queueReconcile();
    },
    { rootMargin: "-20% 0px -55% 0px", threshold: 0 }
  );

  /* Enable the CSS choreography only now that both observers exist, so a
     constructor failure leaves the page fully visible. */
  root.setAttribute("data-journey-reveal", "ready");

  revealables.forEach(function (el) {
    revealer.observe(el);
  });

  stations.forEach(function (station) {
    tracker.observe(station);
  });

  window.addEventListener("scroll", queueReconcile, { passive: true });
  window.addEventListener("resize", queueReconcile, { passive: true });
  queueReconcile();
}

export function mountPage(page) {
  if (page === "landing") {
    initJourney();
    initLanding();
  } else if (page === "login") {
    initLogin();
  }
}
