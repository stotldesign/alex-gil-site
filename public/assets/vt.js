// Runs in <head>, before the page draws.
(function () {
  var root = document.documentElement;

  // Page-transition style. /lab/transitions/ can change it per browser.
  var v = "morphframe";
  try { v = localStorage.getItem("ag-vt") || v; } catch (e) {}
  if (v !== "off") root.dataset.vt = v;

  // Entrance: the page rises in top to bottom (style.css, "page entrance"). It waits, paused,
  // until the fonts are ready (at most 0.8s) so text never swaps font mid-animation.
  // Skipped when arriving through a page transition, which already animates.
  root.classList.add("enter", "enter-wait");
  var started = false;
  function go() {
    if (started) return;
    started = true;
    root.classList.remove("enter-wait");
    setTimeout(function () { root.classList.remove("enter"); }, 2600);
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(go);
  setTimeout(go, 800);
  window.addEventListener("pagereveal", function (e) {
    if (e.viewTransition) { started = true; root.classList.remove("enter", "enter-wait"); }
  });

  // Photos and thumbnails fade in once they've downloaded instead of popping in.
  document.addEventListener("load", function (e) {
    if (e.target && e.target.tagName === "IMG") e.target.classList.add("is-loaded");
  }, true);
})();
