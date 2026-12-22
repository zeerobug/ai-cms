/* Cookie consent: Google Analytics loads only after the visitor accepts.
   Choice is stored in localStorage ("aicms-consent" = "granted" | "denied").
   Any element with [data-cookie-settings] reopens the banner. */
(function () {
  var GA_ID = "G-S3FKKPFZ2N", KEY = "aicms-consent", loaded = false;
  window.dataLayer = window.dataLayer || [];
  function gtag() { dataLayer.push(arguments); }
  window.gtag = gtag;
  gtag("consent", "default", { analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" });

  function get() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function set(v) { try { localStorage.setItem(KEY, v); } catch (e) {} }

  function loadGa() {
    if (loaded) return; loaded = true;
    gtag("consent", "update", { analytics_storage: "granted" });
    var s = document.createElement("script");
    s.async = true; s.src = "https://www.googletagmanager.com/gtag/js?id=" + GA_ID;
    document.head.appendChild(s);
    gtag("js", new Date()); gtag("config", GA_ID);
  }

  function clearGaCookies() {
    document.cookie.split(";").forEach(function (c) {
      var n = c.split("=")[0].trim();
      if (/^_ga/.test(n)) {
        var host = location.hostname, parts = host.split(".");
        for (var i = 0; i < parts.length - 1; i++) {
          var d = parts.slice(i).join(".");
          document.cookie = n + "=; Max-Age=0; path=/; domain=." + d;
        }
        document.cookie = n + "=; Max-Age=0; path=/";
      }
    });
  }

  var css = ".ck{position:fixed;left:16px;right:16px;bottom:16px;z-index:50;max-width:560px;margin-left:auto;background:#fff;color:#13242e;border-radius:14px;padding:20px 22px;box-shadow:0 20px 50px -12px rgba(19,36,46,.45),0 0 0 1px rgba(19,36,46,.08);font:15px/1.5 Overpass,system-ui,sans-serif}" +
    ".ck p{margin:0 0 14px}.ck b{display:block;font-size:17px;margin-bottom:4px}.ck div{display:flex;flex-wrap:wrap;gap:10px}" +
    ".ck button{font:inherit;font-weight:600;line-height:1;min-height:44px;padding:.36em 20px 0;border-radius:10px;cursor:pointer;border:2px solid #13242e;background:transparent;color:#13242e}" +
    ".ck button.y{background:#d6127e;border-color:#d6127e;color:#fff}.ck button:focus-visible{outline:3px solid #d6127e;outline-offset:3px}";

  function show() {
    if (document.getElementById("ck")) return;
    if (!document.getElementById("ck-css")) { var st = document.createElement("style"); st.id = "ck-css"; st.textContent = css; document.head.appendChild(st); }
    var b = document.createElement("div");
    b.id = "ck"; b.className = "ck"; b.setAttribute("role", "dialog"); b.setAttribute("aria-label", "Cookie choice");
    b.innerHTML = "<p><b>Can we measure your visit?</b>We'd like to use Google Analytics cookies to see which pages people read. Nothing is set unless you accept, and you can change your mind any time from \u201cCookie settings\u201d at the bottom of the page.</p>" +
      "<div><button type='button' class='y' id='ck-yes'>Accept</button><button type='button' id='ck-no'>Decline</button></div>";
    document.body.appendChild(b);
    document.getElementById("ck-yes").onclick = function () { set("granted"); b.remove(); loadGa(); };
    document.getElementById("ck-no").onclick = function () {
      var was = get() === "granted"; set("denied"); b.remove();
      gtag("consent", "update", { analytics_storage: "denied" }); clearGaCookies();
      if (was && loaded) location.reload();
    };
  }

  var c = get();
  if (c === "granted") loadGa();
  document.addEventListener("DOMContentLoaded", function () {
    if (!c) show();
    document.querySelectorAll("[data-cookie-settings]").forEach(function (a) {
      a.addEventListener("click", function (e) { e.preventDefault(); show(); });
    });
  });
})();
