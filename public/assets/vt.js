// Page-transition style, set before the page draws. /lab/transitions/ can change it per browser.
var v = "morphframe";
try { v = localStorage.getItem("ag-vt") || v; } catch (e) {}
if (v !== "off") document.documentElement.dataset.vt = v;
