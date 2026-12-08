const $ = (id) => document.getElementById(id);
const orbCanvas = $("orb");

let orb = null;
let orbPromise = null;
let orbTimer = 0;
let orbWanted = false;

const clearOrbTimer = () => {
  if (orbTimer) {
    window.clearTimeout(orbTimer);
    orbTimer = 0;
  }
};

const scheduleOrb = () => {
  orbWanted = true;
  if (orb) {
    orb.start();
    return;
  }
  clearOrbTimer();
  orbTimer = window.setTimeout(() => {
    orbTimer = 0;
    if (!orbWanted) return;
    if (!orbPromise) {
      orbPromise = import("./orb.js")
        .then(({ createOrb }) => {
          orb = createOrb(orbCanvas);
          if (orbWanted) {
            orb.start();
          }
        })
        .catch(() => {
          orbPromise = null;
        });
    }
  }, 120);
};

const stopOrb = () => {
  orbWanted = false;
  clearOrbTimer();
  orb?.stop();
};

const destroyOrb = () => {
  orbWanted = false;
  clearOrbTimer();
  orb?.destroy();
  orb = null;
};

const showLoading = () => {
  orbCanvas.hidden = false;
  $("status").textContent = "Opening Hivra\u2026";
  $("status").hidden = false;
  $("error").hidden = true;
  $("retry-actions").hidden = true;
  scheduleOrb();
};

const showError = (message) => {
  stopOrb();
  orbCanvas.hidden = true;
  $("status").hidden = true;
  $("error").textContent = message || "Couldn't reach Hivra. Check your internet connection and try again.";
  $("error").hidden = false;
  $("retry-actions").hidden = false;
  $("retry").focus();
};

const connect = (retry = false) => {
  showLoading();
  window.__TAURI__.core.invoke("open_hivra", { retry }).catch((message) => {
    showError(typeof message === "string" ? message : "");
  });
};

$("retry").addEventListener("click", () => connect(true));
document.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !$("retry-actions").hidden) {
    event.preventDefault();
    connect(true);
  }
});
window.addEventListener("pagehide", destroyOrb);

if (new URLSearchParams(window.location.search).get("offline") === "1") {
  showError("");
} else if (window.__hivraBootPromise) {
  const bootPromise = window.__hivraBootPromise;
  delete window.__hivraBootPromise;
  showLoading();
  bootPromise.catch((message) => {
    showError(typeof message === "string" ? message : "");
  });
} else {
  connect(false);
}
