(function () {
  if (window.location.search.indexOf("offline=1") !== -1) return;
  var invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
  if (typeof invoke === "function") {
    window.__hivraBootPromise = invoke("open_hivra", { retry: false });
  }
})();
