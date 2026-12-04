import { createOrb } from "./orb.js";

const $ = (id) => document.getElementById(id);
const orbCanvas = $("orb");
const orb = createOrb(orbCanvas);

const showLoading = () => {
  orbCanvas.hidden = false;
  $("status").textContent = "Opening Hivra\u2026";
  $("status").hidden = false;
  $("error").hidden = true;
  $("retry-actions").hidden = true;
  orb.start();
};

const showError = (message) => {
  orb.stop();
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
    connect(true);
  }
});
window.addEventListener("pagehide", () => orb.destroy());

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
