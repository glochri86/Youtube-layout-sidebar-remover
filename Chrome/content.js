(() => {
  "use strict";

  const STORAGE_KEY_ENABLED = "ytClassicFixEnabled";
  const STORAGE_KEY_FLAGS = "ytClassicFixFlags";
  const ATTR_NAME = "data-yt-classic-fix";

  let currentEnabled = true;
  let currentFlags = true;
  let relocateTimer = null;
  let playerResizeObserver = null;
  let observedPlayer = null;
  let autoLoadObserver = null;
  const observedLoadButtons = new WeakSet();
  const lastAutoClickAt = new WeakMap();

  function applyState(enabled, flags) {
    currentEnabled = Boolean(enabled);
    currentFlags = Boolean(flags);

    if (document.documentElement) {
      document.documentElement.setAttribute(ATTR_NAME, currentEnabled ? "on" : "off");
    }

    try {
      window.localStorage.setItem(STORAGE_KEY_ENABLED, String(currentEnabled));
      window.localStorage.setItem(STORAGE_KEY_FLAGS, String(currentFlags));
    } catch {
      // ignore
    }

    window.postMessage(
      {
        type: "YT_CLASSIC_FIX_CONFIG",
        enabled: currentEnabled,
        flags: currentFlags
      },
      "*"
    );

    if (currentEnabled) {
      scheduleFix();
    }
  }

  // Apply synchronously from localStorage cache to avoid layout flash
  try {
    const cachedEnabled = window.localStorage.getItem(STORAGE_KEY_ENABLED);
    const cachedFlags = window.localStorage.getItem(STORAGE_KEY_FLAGS);
    if (cachedEnabled !== null) currentEnabled = cachedEnabled === "true";
    if (cachedFlags !== null) currentFlags = cachedFlags === "true";
  } catch {
    // ignore
  }

  if (document.documentElement) {
    document.documentElement.setAttribute(ATTR_NAME, currentEnabled ? "on" : "off");
  }

  // Sync authoritative state from chrome.storage
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.sync) {
    chrome.storage.sync.get(
      {
        [STORAGE_KEY_ENABLED]: true,
        [STORAGE_KEY_FLAGS]: true
      },
      (items) => {
        applyState(items[STORAGE_KEY_ENABLED], items[STORAGE_KEY_FLAGS]);
      }
    );

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync") return;
      const nextEnabled =
        changes[STORAGE_KEY_ENABLED] !== undefined
          ? changes[STORAGE_KEY_ENABLED].newValue
          : currentEnabled;
      const nextFlags =
        changes[STORAGE_KEY_FLAGS] !== undefined
          ? changes[STORAGE_KEY_FLAGS].newValue
          : currentFlags;
      applyState(nextEnabled, nextFlags);
    });
  }

  // Safe, post-render relocation:
  // 1) Move #related (if YouTube placed it in #primary/#below) into #secondary-inner below the playlist.
  // 2) Unhide the inline expandable description box inside ytd-watch-metadata / #below.
  function fixWatchLayout() {
    if (!currentEnabled) return;
    if (!window.location.pathname.startsWith("/watch")) return;

    const watchRoot = document.querySelector("ytd-watch-flexy:not([hidden]), ytd-watch-grid:not([hidden])");
    if (!watchRoot) return;

    const primary = watchRoot.querySelector("#primary");
    const secondaryInner = watchRoot.querySelector("#secondary-inner");
    const comments = watchRoot.querySelector("#comments");

    // 1. Move related videos from #primary / #below into #secondary-inner (under playlist)
    if (secondaryInner && primary) {
      const relatedInPrimary = primary.querySelector("#related");
      if (relatedInPrimary && !secondaryInner.contains(relatedInPrimary)) {
        secondaryInner.appendChild(relatedInPrimary);
      }

      // Also catch the case where YouTube renders a standalone secondary results / rich grid
      // inside #below right above #comments.
      const below = primary.querySelector("#below");
      if (below) {
        const misplacedSecondaryResults = below.querySelector("ytd-watch-next-secondary-results-renderer");
        if (misplacedSecondaryResults && !secondaryInner.contains(misplacedSecondaryResults)) {
          // Prefer moving its #related wrapper if present
          const wrapper = misplacedSecondaryResults.closest("#related");
          if (wrapper && primary.contains(wrapper)) {
            secondaryInner.appendChild(wrapper);
          } else {
            secondaryInner.appendChild(misplacedSecondaryResults);
          }
        }
      }
    }

    // 2. Make sure #playlist stays before #related inside #secondary-inner,
    //    and only show/size it when there is actually a playlist with videos.
    if (secondaryInner) {
      const playlist = secondaryInner.querySelector("ytd-playlist-panel-renderer, #playlist");
      const related = secondaryInner.querySelector("#related, ytd-watch-next-secondary-results-renderer");
      if (playlist && related && playlist.compareDocumentPosition(related) & Node.DOCUMENT_POSITION_PRECEDING) {
        secondaryInner.insertBefore(playlist, related);
      }

      if (playlist) {
        const hasListParam = new URLSearchParams(window.location.search).has("list");
        const hasItems = Boolean(
          playlist.querySelector("ytd-playlist-panel-video-renderer, #items > *")
        );
        const showPlaylist = hasListParam && hasItems;
        playlist.classList.toggle("ytcf-has-playlist", showPlaylist);
        playlist.classList.toggle("ytcf-no-playlist", !showPlaylist);
        if (showPlaylist) {
          syncPlaylistHeight(watchRoot);
        }
      }
    }

    // 2c. Hide "Comments are now in a panel" placeholder & "Show more" pill under related videos
    removeUnwantedWidgets(watchRoot);

    // 3. Ensure inline description box is visible and clickable (not hidden by side-rail experiment)
    const metadata = watchRoot.querySelector("ytd-watch-metadata");
    if (metadata) {
      const descNodes = metadata.querySelectorAll("#bottom-row, #description, #description-inline-expander");
      for (const el of descNodes) {
        if (el.hasAttribute("hidden")) {
          el.removeAttribute("hidden");
        }
      }

      // If YouTube removed/emptied the inline description box entirely, clone the real
      // structured description DOM (preserving links, emojis, images, and spacing)
      // instead of flattening it to plain text.
      const existingCustom = watchRoot.querySelector("#yt-classic-fix-desc-box");
      const nativeDesc = metadata.querySelector("#description");
      const nativeDescHasContent =
        nativeDesc &&
        ((nativeDesc.textContent || "").trim().length > 0 ||
          nativeDesc.querySelector("img, a, yt-formatted-string"));

      if (nativeDescHasContent && existingCustom) {
        existingCustom.remove();
      } else if (!nativeDescHasContent && comments && comments.parentElement) {
        const panelRoot = document.querySelector(
          'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-structured-description"]'
        );
        // ONLY target the description text body — never the whole #content panel
        // (which includes duplicate title, broken lazy avatar, stretched stats, Ask AI, etc.).
        const panelDesc = panelRoot
          ? panelRoot.querySelector(
              "ytd-expandable-video-description-body-renderer #attributed-snippet-text, " +
              "ytd-expandable-video-description-body-renderer #plain-snippet-text, " +
              "ytd-expandable-video-description-body-renderer yt-attributed-string, " +
              "ytd-expandable-video-description-body-renderer #description-inline-expander, " +
              "ytd-expandable-video-description-body-renderer"
            )
          : null;
        const panelHasContent =
          panelDesc && (panelDesc.textContent || "").trim().length > 0;

        if (panelHasContent) {
          let box = existingCustom;
          if (!box) {
            box = document.createElement("div");
            box.id = "yt-classic-fix-desc-box";
            box.className = "ytcf-desc-box";
            box.innerHTML =
              '<div class="ytcf-desc-rich"></div>' +
              '<button type="button" class="ytcf-desc-toggle">Show more</button>';
            const toggleBtn = box.querySelector(".ytcf-desc-toggle");
            const toggle = () => {
              const expanded = box.classList.toggle("is-expanded");
              toggleBtn.textContent = expanded ? "Show less" : "Show more";
            };
            box.addEventListener("click", (e) => {
              if (e.target.closest("a, ytd-button-renderer")) return;
              toggle();
            });
            comments.parentElement.insertBefore(box, comments);
          }

          const richEl = box.querySelector(".ytcf-desc-rich");
          const sig = `${panelDesc.tagName}:${panelDesc.childElementCount}:${(panelDesc.textContent || "").length}`;
          if (richEl && box.dataset.ytcfSig !== sig) {
            box.dataset.ytcfSig = sig;
            const clone = panelDesc.cloneNode(true);
            // Strip any duplicate UI widgets or buttons inside the clone
            for (const extra of clone.querySelectorAll(
              "#expand, #collapse, tp-yt-paper-button, ytd-video-description-header-renderer, " +
              "#factoids, ytd-factoid-renderer, ytd-video-description-music-section-renderer, " +
              "ytd-video-description-infocards-section-renderer, ytd-reel-shelf-renderer"
            )) {
              extra.remove();
            }
            for (const img of clone.querySelectorAll("img")) {
              const src = img.getAttribute("src") || img.getAttribute("data-src") || img.getAttribute("data-thumb");
              if (src) {
                img.setAttribute("src", src);
                img.removeAttribute("loading");
                img.style.visibility = "visible";
              } else {
                // Avoid broken image icon when no src exists
                img.remove();
              }
            }
            clone.removeAttribute("is-collapsed");
            clone.setAttribute("is-expanded", "");
            richEl.replaceChildren(clone);
          }
        }
      }
    }
  }

  function removeUnwantedWidgets(watchRoot) {
    // 1. Hide "Comments are now in a panel" / "Open comments panel" banner anywhere in the watch page
    const STOP_TAGS = new Set([
      "YTD-WATCH-FLEXY",
      "YTD-WATCH-GRID",
      "YTD-COMMENTS",
      "YTD-ITEM-SECTION-RENDERER"
    ]);
    const STOP_IDS = new Set([
      "primary",
      "primary-inner",
      "secondary",
      "secondary-inner",
      "below",
      "comments",
      "columns",
      "contents"
    ]);

    const textNodes = watchRoot.querySelectorAll(
      "yt-formatted-string, span, div, p, button, a, h2, h3"
    );
    for (const el of textNodes) {
      if (el.children.length > 3) continue; // skip huge containers
      if (el.closest(".ytcf-hidden-banner")) continue;
      if (el.closest("#description, ytd-comment-thread-renderer, #playlist")) continue;

      const txt = (el.textContent || "").trim().toLowerCase();
      if (!txt || txt.length > 100) continue;

      const isCommentsPanelBanner =
        txt === "i commenti ora sono in un riquadro" ||
        txt === "apri il riquadro dei commenti" ||
        txt === "comments are now in a panel" ||
        txt === "open comments panel" ||
        txt === "open the comments panel";

      if (isCommentsPanelBanner) {
        let target = el;
        // Walk up to hide the whole card (illustration + text + button) without hiding #comments itself
        while (target.parentElement) {
          const parent = target.parentElement;
          if (
            STOP_TAGS.has(parent.tagName) ||
            STOP_IDS.has(parent.id) ||
            parent === watchRoot
          ) {
            break;
          }
          // Stop if parent already contains actual comment threads
          if (parent.querySelector("ytd-comment-thread-renderer, ytd-comments-header-renderer")) {
            break;
          }
          target = parent;
        }
        target.classList.add("ytcf-hidden-banner");
      }
    }

    // 2. Visually hide "Mostra altro" / "Show more" button under related videos
    //    and auto-click it when the user scrolls near it so loading stays infinite.
    const relatedScopes = watchRoot.querySelectorAll(
      "#related, ytd-watch-next-secondary-results-renderer"
    );
    for (const scope of relatedScopes) {
      const buttons = scope.querySelectorAll("button, ytd-button-renderer, yt-button-view-model");
      for (const btn of buttons) {
        if (btn.closest("ytd-playlist-panel-renderer, #playlist")) continue;
        const txt = (btn.textContent || "").trim().toLowerCase();
        if (txt === "mostra altro" || txt === "show more") {
          const clickTarget =
            btn.tagName === "BUTTON" ? btn : btn.querySelector("button") || btn;
          const wrapper =
            btn.closest("ytd-continuation-item-renderer, #show-more-button") || btn;
          wrapper.classList.add("ytcf-auto-load-btn");
          watchAutoLoad(wrapper, clickTarget);
        }
      }
    }
    // 3. Hide Gemini "Ask" / "Chiedi" button in the action bar or below the video
    const askScopes = watchRoot.querySelectorAll(
      "ytd-watch-metadata #actions, ytd-watch-metadata #top-level-buttons-computed, ytd-watch-metadata #flexible-item-buttons, ytd-watch-metadata #menu, .ytcf-desc-box"
    );
    for (const scope of askScopes) {
      const buttons = scope.querySelectorAll("button, ytd-button-renderer, yt-button-view-model");
      for (const btn of buttons) {
        if (btn.classList.contains("ytcf-hidden-banner")) continue;
        const label = (btn.getAttribute("aria-label") || "").trim().toLowerCase();
        const txt = (btn.textContent || "").trim().toLowerCase();
        if (
          txt === "ask" ||
          txt === "chiedi" ||
          txt === "fai domande" ||
          label === "ask" ||
          label === "chiedi" ||
          label.startsWith("ask ") ||
          label.startsWith("chiedi ") ||
          label.includes("gemini")
        ) {
          const wrapper =
            btn.closest("yt-button-view-model, ytd-button-renderer") || btn;
          wrapper.classList.add("ytcf-hidden-banner");
        }
      }
    }
  }

  function watchAutoLoad(wrapper, clickTarget) {
    if (observedLoadButtons.has(wrapper)) return;
    observedLoadButtons.add(wrapper);

    if (typeof IntersectionObserver === "undefined") return;
    if (!autoLoadObserver) {
      autoLoadObserver = new IntersectionObserver(
        (entries) => {
          if (!currentEnabled) return;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const target = entry.target._ytcfClickTarget;
            if (!target || !document.contains(target)) continue;
            const now = Date.now();
            const prev = lastAutoClickAt.get(target) || 0;
            if (now - prev < 1500) continue; // throttle clicks
            lastAutoClickAt.set(target, now);
            try {
              target.click();
            } catch {
              // ignore
            }
          }
        },
        { rootMargin: "0px 0px 800px 0px" }
      );
    }

    wrapper._ytcfClickTarget = clickTarget;
    autoLoadObserver.observe(wrapper);
  }

  function syncPlaylistHeight(watchRoot) {
    if (!watchRoot) return;
    const playerEl =
      watchRoot.querySelector("#player-container-outer #player-container") ||
      watchRoot.querySelector("#movie_player") ||
      watchRoot.querySelector("#primary-inner > #player");
    if (!playerEl) return;

    const updateVar = () => {
      if (!currentEnabled) return;
      const rect = playerEl.getBoundingClientRect();
      if (rect && rect.height >= 180) {
        watchRoot.style.setProperty("--ytcf-player-height", `${Math.round(rect.height)}px`);
      }
    };

    updateVar();

    if (typeof ResizeObserver !== "undefined" && observedPlayer !== playerEl) {
      if (playerResizeObserver) {
        playerResizeObserver.disconnect();
      }
      observedPlayer = playerEl;
      playerResizeObserver = new ResizeObserver(updateVar);
      playerResizeObserver.observe(playerEl);
    }
  }

  function scheduleFix() {
    if (relocateTimer !== null) return;
    relocateTimer = window.setTimeout(() => {
      relocateTimer = null;
      try {
        fixWatchLayout();
      } catch {
        // never break YouTube
      }
    }, 150);
  }

  // Trigger safely after YouTube finishes rendering/navigating
  window.addEventListener("DOMContentLoaded", () => {
    scheduleFix();
    window.setTimeout(scheduleFix, 600);
    window.setTimeout(scheduleFix, 1500);
  });

  window.addEventListener("yt-navigate-finish", () => {
    scheduleFix();
    window.setTimeout(scheduleFix, 450);
    window.setTimeout(scheduleFix, 1200);
  });

  window.addEventListener("yt-page-data-updated", scheduleFix);

  // Light MutationObserver only after DOMContentLoaded to catch late-rendered #related
  window.addEventListener("DOMContentLoaded", () => {
    const observer = new MutationObserver(() => {
      if (currentEnabled && window.location.pathname.startsWith("/watch")) {
        scheduleFix();
      }
    });
    const app = document.querySelector("ytd-app");
    if (app) {
      observer.observe(app, { childList: true, subtree: true });
    }
  });
})();
