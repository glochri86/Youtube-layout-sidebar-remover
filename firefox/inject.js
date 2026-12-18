(() => {
  "use strict";

  const STORAGE_KEY_FLAGS = "ytClassicFixFlags";

  function isFlagsEnabled() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY_FLAGS);
      return raw === null ? true : raw === "true";
    } catch {
      return true;
    }
  }

  // Only flip known, safe layout experiment flags that actually exist on EXPERIMENT_FLAGS.
  const SAFE_FALSE_FLAGS = [
    "web_watch_eligible_to_switch_to_grid",
    "web_watch_enable_single_column_grid_view",
    "kevlar_watch_grid",
    "kevlar_watch_hide_comments_while_panel_open",
    "web_side_rail_dismissible_panels",
    "web_side_rail_with_border",
    "web_enable_side_rail",
    "enable_side_rail"
  ];

  function patchFlags(flagsObj) {
    if (!isFlagsEnabled() || !flagsObj || typeof flagsObj !== "object") return;
    for (const key of SAFE_FALSE_FLAGS) {
      if (Object.prototype.hasOwnProperty.call(flagsObj, key) && typeof flagsObj[key] === "boolean") {
        try {
          flagsObj[key] = false;
        } catch {
          // ignore read-only
        }
      }
    }
  }

  function tryPatchAll() {
    if (!isFlagsEnabled()) return;
    try {
      if (window.ytcfg && window.ytcfg.data_ && window.ytcfg.data_.EXPERIMENT_FLAGS) {
        patchFlags(window.ytcfg.data_.EXPERIMENT_FLAGS);
      }
    } catch {
      // ignore
    }
    try {
      if (window.yt && window.yt.config_ && window.yt.config_.EXPERIMENT_FLAGS) {
        patchFlags(window.yt.config_.EXPERIMENT_FLAGS);
      }
    } catch {
      // ignore
    }
    try {
      if (window.ytcfg && typeof window.ytcfg.set === "function" && !window.ytcfg.__ytcfWrapped) {
        const origSet = window.ytcfg.set;
        window.ytcfg.__ytcfWrapped = true;
        window.ytcfg.set = function () {
          const res = origSet.apply(this, arguments);
          try {
            if (this.data_ && this.data_.EXPERIMENT_FLAGS) {
              patchFlags(this.data_.EXPERIMENT_FLAGS);
            }
          } catch {
            // ignore
          }
          return res;
        };
      }
    } catch {
      // ignore
    }
  }

  // Safely poll during early load instead of redefining window.yt / window.ytcfg
  // (redefining those globals can break YouTube's bootstrap and freeze the skeleton screen).
  tryPatchAll();
  document.addEventListener("DOMContentLoaded", tryPatchAll, { once: true });
  let ticks = 0;
  const iv = window.setInterval(() => {
    tryPatchAll();
    ticks += 1;
    if (ticks >= 40) window.clearInterval(iv);
  }, 50);

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || event.data.type !== "YT_CLASSIC_FIX_CONFIG") {
      return;
    }
    try {
      if (typeof event.data.flags === "boolean") {
        window.localStorage.setItem(STORAGE_KEY_FLAGS, String(event.data.flags));
        if (event.data.flags) tryPatchAll();
      }
    } catch {
      // ignore
    }
  });
})();
