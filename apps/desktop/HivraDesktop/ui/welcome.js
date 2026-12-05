const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = (id) => document.getElementById(id);

let orb = null;
let orbPromise = null;
let orbWanted = false;
let helpTimer = 0;

const startOrb = () => {
  orbWanted = true;
  if (orb) {
    orb.start();
    return;
  }
  if (!orbPromise) {
    orbPromise = import("./orb.js")
      .then(({ createOrb }) => {
        orb = createOrb($("orb"));
        if (orbWanted) {
          orb.start();
        }
      })
      .catch(() => {
        orbPromise = null;
      });
  }
};

const stopOrb = () => {
  orbWanted = false;
  orb?.stop();
};

const destroyOrb = () => {
  orbWanted = false;
  orb?.destroy();
  orb = null;
};

const clearHelpTimer = () => {
  if (helpTimer) {
    window.clearTimeout(helpTimer);
    helpTimer = 0;
  }
};

const showChoices = (message) => {
  clearHelpTimer();
  stopOrb();
  $("waiting").hidden = true;
  $("waiting-help").hidden = true;
  $("choices").hidden = false;
  $("error").hidden = !message;
  $("error").textContent = message || "";
  $("sign-up").focus();
};

const showWaiting = () => {
  clearHelpTimer();
  $("choices").hidden = true;
  $("waiting").hidden = false;
  $("waiting-title").textContent = "Finish signing in in your browser";
  $("waiting-detail").textContent = "We'll bring you back here as soon as you're done.";
  $("waiting-steps").hidden = false;
  $("waiting-actions").hidden = false;
  $("waiting-help").hidden = true;
  startOrb();
  $("reopen").focus();
  helpTimer = window.setTimeout(() => {
    if (!$("waiting").hidden && !$("waiting-actions").hidden) {
      $("waiting-help").hidden = false;
    }
  }, 10000);
};

const start = (intent) =>
  invoke("begin_sign_in", { intent }).then(showWaiting, (message) => showChoices(String(message)));

const useEmbedded = () => {
  clearHelpTimer();
  stopOrb();
  invoke("use_embedded_sign_in");
};

$("sign-up").addEventListener("click", () => start("sign-up"));
$("sign-in").addEventListener("click", () => start("sign-in"));
$("embedded").addEventListener("click", useEmbedded);
$("waiting-embedded").addEventListener("click", useEmbedded);
$("reopen").addEventListener("click", () =>
  invoke("reopen_browser").catch((message) => showChoices(String(message))),
);
$("cancel").addEventListener("click", () => invoke("cancel_sign_in").then(() => showChoices()));

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("waiting").hidden) {
    $("cancel").click();
  }
});

window.addEventListener("pagehide", () => {
  clearHelpTimer();
  destroyOrb();
});

listen("sign-in-failed", (event) => showChoices(event.payload));
listen("sign-in-finishing", () => {
  clearHelpTimer();
  $("waiting-title").textContent = "Signing you in\u2026";
  $("waiting-detail").textContent = "This only takes a moment.";
  $("waiting-steps").hidden = true;
  $("waiting-actions").hidden = true;
  $("waiting-help").hidden = true;
});

$("sign-up").focus();
