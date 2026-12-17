// Bootstrap for the plugin page (external file: magpie's page CSP allows the
// plugin's own scripts but NOT inline <script>). It reads magpie's service
// address and navigates the frame to it, where the real UI is served.
(async () => {
  let target = "http://127.0.0.1:39471/";
  try {
    if (typeof magpie !== "undefined" && magpie.ready) {
      // Don't hang if the hello handshake is slow: fall back after 1.5s.
      await Promise.race([magpie.ready, new Promise((r) => setTimeout(r, 1500))]);
      if (magpie.service) target = magpie.service;
    }
  } catch (e) {}
  try {
    const t = document.getElementById("t");
    if (t) t.textContent = target;
    const l = document.getElementById("lnk");
    if (l) l.href = target;
  } catch (e) {}
  try { location.replace(target); } catch (e) {}
})();
