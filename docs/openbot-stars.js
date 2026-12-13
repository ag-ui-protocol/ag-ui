// OpenBot's GitHub star count, kept current from GitHub's API.
//
// Mintlify loads every .js file in the docs folder on every page. This one:
//   - adds the star count to the OpenBot banner (docs.json "banner"), shown
//     right after the OpenBot name (style.css orders it there). The banner is markdown, so it can't live there. It is
//     plain text, not a link: like the rest of the bar it opens the OpenBot
//     page, which then links out to GitHub (AGENTS.md: site-wide placements
//     link to a docs page, not straight out).
//   - fills in the count on any element with data-ob-stars (the buttons on
//     the OpenBot page, snippets/openbot-card.jsx).
// GitHub is asked at most once an hour per browser, whether or not it
// answers (the attempt time is stored in localStorage), so visitors stay
// well inside its unauthenticated limit of 60 requests an hour. If a refresh
// fails, the last count GitHub gave stays on screen; a browser that has
// never had one shows no number (the banner and the page button just leave it out).
// React owns the banner and the page, so this script only sets attributes
// on React's nodes and adds its one node to the banner; a MutationObserver
// puts it back when Mintlify re-renders the banner on navigation.
(function () {
  try {
    var REPO = "CopilotKit/OpenBot";
    var KEY = "ob-stars-v1";
    var TTL = 60 * 60 * 1000;
    var stars = null;

    // 15683 -> "15.7K", the format open.bot uses.
    function format(n) {
      try {
        return new Intl.NumberFormat("en-US", {
          notation: "compact",
          minimumFractionDigits: n >= 1000 ? 1 : 0,
          maximumFractionDigits: 1,
        }).format(n);
      } catch (_) {
        return String(n);
      }
    }

    function apply() {
      try {
        var banner = document.querySelector("#banner > div > p");
        var label = stars == null ? null : format(stars);
        if (banner && label && !banner.querySelector(".ob-banner-stars")) {
          var a = document.createElement("span");
          a.className = "ob-banner-stars";
          banner.appendChild(a);
        }
        var b = document.querySelector(".ob-banner-stars");
        if (b && label && b.textContent !== label) {
          b.textContent = label;
          b.setAttribute("aria-label", label + " GitHub stars for OpenBot");
        }
        var els = document.querySelectorAll("[data-ob-stars]");
        for (var i = 0; i < els.length; i++) {
          if (label && els[i].getAttribute("data-ob-stars") !== label) {
            els[i].setAttribute("data-ob-stars", label);
            els[i].setAttribute("title", label + " GitHub stars");
          }
        }
      } catch (_) {}
    }

    function load() {
      try {
        var saved = JSON.parse(localStorage.getItem(KEY) || "null");
        if (saved && typeof saved.n === "number") stars = saved.n;
        if (saved && Date.now() - saved.t < TTL) return;
        // Record the attempt first, so a failed request also waits an hour.
        localStorage.setItem(KEY, JSON.stringify({ n: stars, t: Date.now() }));
      } catch (_) {}
      try {
        fetch("https://api.github.com/repos/" + REPO, {
          headers: { Accept: "application/vnd.github+json" },
        })
          .then(function (r) {
            return r.ok ? r.json() : null;
          })
          .then(function (j) {
            if (!j || typeof j.stargazers_count !== "number" || j.stargazers_count <= 0) return;
            stars = j.stargazers_count;
            try {
              localStorage.setItem(KEY, JSON.stringify({ n: stars, t: Date.now() }));
            } catch (_) {}
            apply();
          })
          .catch(function () {});
      } catch (_) {}
    }

    var scheduled = false;
    function schedule() {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () {
        scheduled = false;
        apply();
      });
    }

    function init() {
      load();
      apply();
      try {
        new MutationObserver(schedule).observe(document.body || document.documentElement, {
          childList: true,
          subtree: true,
        });
      } catch (_) {}
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init);
    } else {
      init();
    }
  } catch (_) {}
})();
