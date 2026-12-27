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

  function isWatchFullscreen(watchRoot) {
    if (document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement) {
      return true;
    }
    return Boolean(watchRoot && watchRoot.hasAttribute("fullscreen"));
  }

  function extractWatchInfoText(metadata, panelRoot, expanded = false) {
    // Prefer YouTube's native #info element inside ytd-watch-info-text, reading
    // only the visible text (avoid concatenating hidden tooltip/full date strings).
    const infoRoot = metadata
      ? metadata.querySelector("ytd-watch-info-text")
      : null;

    const clean = (s) => (s || "").replace(/\s+/g, " ").trim();

    if (infoRoot) {
      if (expanded) {
        const tooltip = infoRoot.querySelector("#tooltip, yt-formatted-string#tooltip");
        const fullTxt = clean(tooltip ? tooltip.textContent : "");
        if (fullTxt) return fullTxt;
      }
      const infoLine = infoRoot.querySelector("#info");
      if (infoLine) {
        // Read only non-hidden child spans/formatted-strings so short and full
        // versions aren't concatenated together.
        const parts = [];
        for (const child of infoLine.children) {
          if (child.hasAttribute("hidden")) continue;
          const style = window.getComputedStyle(child);
          if (style && (style.display === "none" || style.visibility === "hidden")) continue;
          const t = clean(child.textContent);
          if (t && !parts.includes(t)) parts.push(t);
        }
        if (parts.length > 0) return parts.join(" ");
        const fallback = clean(infoLine.innerText || infoLine.textContent);
        if (fallback) return fallback;
      }
    }

    if (panelRoot) {
      const headerInfo = panelRoot.querySelector("ytd-video-description-header-renderer #info");
      if (headerInfo) {
        const t = clean(headerInfo.innerText || headerInfo.textContent);
        if (t) return t;
      }
    }
    return "";
  }

  // Safe, post-render relocation:
  // 1) Move #related (if YouTube placed it in #primary/#below) into #secondary-inner below the playlist.
  // 2) Unhide the inline expandable description box inside ytd-watch-metadata / #below.
  function fixWatchLayout() {
    if (!currentEnabled) return;
    if (!window.location.pathname.startsWith("/watch")) return;

    const watchRoot = document.querySelector("ytd-watch-flexy:not([hidden]), ytd-watch-grid:not([hidden])");
    if (!watchRoot) return;
    if (isWatchFullscreen(watchRoot)) return;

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
      const related = secondaryInner.querySelector("#related, ytd-watch-next-secondary-results-renderer");
      let playlist =
        secondaryInner.querySelector(":scope > ytd-playlist-panel-renderer, :scope > #playlist") ||
        secondaryInner.querySelector("ytd-playlist-panel-renderer, #playlist");

      // Recover playlist if YouTube moved it elsewhere on the watch page (e.g. during fullscreen transitions)
      if (!playlist) {
        const candidates = watchRoot.querySelectorAll("ytd-playlist-panel-renderer, #playlist");
        for (const cand of candidates) {
          if (cand.closest("ytd-miniplayer, ytd-engagement-panel-section-list-renderer")) continue;
          playlist = cand;
          break;
        }
        if (playlist) {
          if (related && secondaryInner.contains(related)) {
            secondaryInner.insertBefore(playlist, related);
          } else {
            secondaryInner.prepend(playlist);
          }
        }
      } else if (related && (playlist.compareDocumentPosition(related) & Node.DOCUMENT_POSITION_PRECEDING)) {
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
          if (playlist.hasAttribute("hidden")) {
            playlist.removeAttribute("hidden");
          }
          if (playlist.style && playlist.style.display === "none") {
            playlist.style.display = "";
          }
          ensurePlaylistExpanded(playlist);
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
      } else if (nativeDescHasContent) {
        // Ensure the bold views + date info line exists at the top of the native description card
        const descInner = nativeDesc.querySelector("#description-inner") || nativeDesc;
        const hasInfo = Boolean(
          descInner.querySelector("#info-container, #info, ytd-watch-info-text")
        );
        const existingInfo = descInner.querySelector(".ytcf-desc-info");
        if (!hasInfo) {
          const infoText = extractWatchInfoText(metadata, null, false);
          if (infoText) {
            const infoEl = existingInfo || document.createElement("div");
            infoEl.className = "ytcf-desc-info";
            if (infoEl.textContent !== infoText) {
              infoEl.textContent = infoText;
            }
            if (!existingInfo) {
              descInner.prepend(infoEl);
            }
          }
        } else if (existingInfo) {
          existingInfo.remove();
        }
      } else if (!nativeDescHasContent && comments && comments.parentElement) {
        const panelRoot = document.querySelector(
          'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-structured-description"]'
        );
        // Grab the full structured description content (text, music, infocards, details, etc.)
        // while skipping the duplicate panel title bar, header factoids, and Ask AI.
        const panelDesc = panelRoot
          ? panelRoot.querySelector("ytd-structured-description-content-renderer") ||
            panelRoot.querySelector("ytd-expandable-video-description-body-renderer")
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
              '<div class="ytcf-desc-info"></div>' +
              '<div class="ytcf-desc-preview"></div>' +
              '<div class="ytcf-desc-rich"></div>' +
              '<button type="button" class="ytcf-desc-toggle">...more</button>';
            const toggleBtn = box.querySelector(".ytcf-desc-toggle");
            const toggle = () => {
              const expanded = box.classList.toggle("is-expanded");
              toggleBtn.textContent = expanded ? "Show less" : "...more";
              const infoNode = box.querySelector(".ytcf-desc-info");
              if (infoNode) {
                const txt = extractWatchInfoText(metadata, panelRoot, expanded);
                if (txt) infoNode.textContent = txt;
              }
              if (expanded) {
                const rEl = box.querySelector(".ytcf-desc-rich");
                if (rEl) {
                  window.requestAnimationFrame(() => fixOversizedDescriptionMedia(rEl));
                  window.setTimeout(() => fixOversizedDescriptionMedia(rEl), 120);
                  window.setTimeout(() => fixOversizedDescriptionMedia(rEl), 450);
                }
              }
            };
            box.addEventListener("click", (e) => {
              if (e.target.closest("a, ytd-button-renderer, button")) return;
              toggle();
            });
            toggleBtn.addEventListener("click", (e) => {
              e.stopPropagation();
              toggle();
            });
            comments.parentElement.insertBefore(box, comments);
          }

          const infoEl = box.querySelector(".ytcf-desc-info");
          if (infoEl) {
            const isExpanded = box.classList.contains("is-expanded");
            const infoText = extractWatchInfoText(metadata, panelRoot, isExpanded);
            infoEl.textContent = infoText;
            infoEl.style.display = infoText ? "" : "none";
          }

          const richEl = box.querySelector(".ytcf-desc-rich");
          if (richEl && !richEl.contains(panelDesc)) {
            // Move the LIVE YouTube structured description element into our collapsible card
            // instead of cloning it, so all icons, album art, avatars, chips, and buttons work natively.
            for (const body of panelDesc.querySelectorAll("ytd-expandable-video-description-body-renderer, #description-inline-expander")) {
              body.removeAttribute("is-collapsed");
              body.setAttribute("is-expanded", "");
            }
            panelDesc.removeAttribute("hidden");
            richEl.replaceChildren(panelDesc);
          }

          // Hide any duplicate video title heading, close (X), Ask/Chiedi, and transcript sections
          if (richEl) {
            hideDuplicateDescriptionHeader(watchRoot, richEl);
            if (box.classList.contains("is-expanded")) {
              fixOversizedDescriptionMedia(richEl);
            }
          }

          // Populate reliable collapsed preview snippet so the closed card always shows text
          const previewEl = box.querySelector(".ytcf-desc-preview");
          if (previewEl && richEl) {
            const bodyEl =
              richEl.querySelector("ytd-expandable-video-description-body-renderer #attributed-snippet-text") ||
              richEl.querySelector("ytd-expandable-video-description-body-renderer #plain-snippet-text") ||
              richEl.querySelector("ytd-expandable-video-description-body-renderer yt-attributed-string") ||
              richEl.querySelector("ytd-expandable-video-description-body-renderer");
            const rawText = bodyEl ? (bodyEl.innerText || bodyEl.textContent || "") : "";
            const previewText = rawText
              .replace(/\r/g, "")
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean)
              .slice(0, 4)
              .join("\n")
              .slice(0, 320);
            if (previewEl.textContent !== previewText) {
              previewEl.textContent = previewText;
            }
            previewEl.style.display = previewText ? "" : "none";
          }
        }
      }
    }
  }

  function fixOversizedDescriptionMedia(richEl) {
    if (!richEl) return;
    // Ensure lazy-loaded artwork inside description cards (including yt-card-view-model)
    // always has a valid src and is visible. Layout is handled natively by CSS on yt-card-view-model.
    for (const img of richEl.querySelectorAll("img")) {
      const src =
        img.currentSrc ||
        img.getAttribute("src") ||
        img.getAttribute("data-src") ||
        img.getAttribute("data-thumb") ||
        "";
      if (src && !img.getAttribute("src")) {
        img.setAttribute("src", src);
      }
      img.removeAttribute("loading");
      img.style.setProperty("visibility", "visible", "important");
      img.style.setProperty("opacity", "1", "important");
    }
  }

  function hideDuplicateDescriptionHeader(watchRoot, richEl) {
    const titleEl = watchRoot.querySelector("ytd-watch-metadata h1, #title h1");
    const pageTitle = titleEl ? (titleEl.textContent || "").replace(/\s+/g, " ").trim().toLowerCase() : "";

    // 1. Hide any close/dismiss X button inside the description card
    for (const btn of richEl.querySelectorAll(
      "#close-button, #visibility-button, button[aria-label*='close' i], button[aria-label*='chiudi' i]"
    )) {
      if (btn.closest("ytd-video-description-music-section-renderer, ytd-video-description-infocards-section-renderer")) {
        continue;
      }
      btn.classList.add("ytcf-desc-hidden");
      const headerRow = btn.closest(
        "ytd-engagement-panel-title-header-renderer, ytd-video-description-header-renderer, " +
        "yt-panel-header-view-model, [class*='DescriptionHeader'], [class*='PanelHeader'], #header"
      );
      if (headerRow && richEl.contains(headerRow)) {
        headerRow.classList.add("ytcf-desc-hidden");
      }
    }

    // 2. Hide any heading/title element inside the description that duplicates the watch page title
    if (pageTitle && pageTitle.length >= 4) {
      for (const node of richEl.querySelectorAll("h1, h2, h3, #title, [id*='title'], yt-formatted-string")) {
        if (node.classList.contains("ytcf-desc-hidden")) continue;
        if (node.closest("ytd-video-description-music-section-renderer, ytd-video-description-infocards-section-renderer")) {
          continue;
        }
        const txt = (node.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        if (txt === pageTitle) {
          node.classList.add("ytcf-desc-hidden");
          const parentHeader = node.closest(
            "ytd-engagement-panel-title-header-renderer, ytd-video-description-header-renderer, " +
            "yt-panel-header-view-model, [class*='DescriptionHeader'], [class*='PanelHeader'], #header, #title-container"
          );
          if (parentHeader && richEl.contains(parentHeader)) {
            parentHeader.classList.add("ytcf-desc-hidden");
          }
        }
      }
    }

    // 3. Hide Gemini "Chiedi" / "Ask" info section and "Mostra trascrizione" / "Show transcript" section
    for (const sec of richEl.querySelectorAll(
      "ytd-structured-description-content-renderer > *, ytd-structured-description-content-renderer > #items > *"
    )) {
      if (sec.matches("ytd-expandable-video-description-body-renderer")) continue;
      if (sec.matches("ytd-video-description-music-section-renderer, ytd-video-description-infocards-section-renderer")) continue;
      if (sec.classList.contains("ytcf-desc-hidden")) continue;

      const tag = sec.tagName.toLowerCase();
      const txt = (sec.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();

      const isAskSection =
        tag.includes("youchat") ||
        tag.includes("ask") ||
        (txt.includes("chiedi") && (txt.includes("trova informazioni") || txt.includes("esplora argomenti"))) ||
        (txt.includes("ask") && (txt.includes("explore topics") || txt.includes("ask about this video") || txt.includes("find information")));

      const isTranscriptSection =
        tag.includes("transcript") ||
        txt.startsWith("mostra trascrizione") ||
        txt.startsWith("show transcript") ||
        (txt.length < 180 && (txt.includes("mostra trascrizione") || txt.includes("show transcript")));

      const isEmptyHeader =
        txt.length === 0 && !sec.querySelector("img, svg, a, button:not(.ytcf-desc-hidden)");

      if (isAskSection || isTranscriptSection || isEmptyHeader) {
        sec.classList.add("ytcf-desc-hidden");
      }
    }

    // 4. Hide any standalone "Show transcript" / "Mostra trascrizione" button inside the description card
    for (const btn of richEl.querySelectorAll("button, ytd-button-renderer, yt-button-view-model")) {
      if (btn.classList.contains("ytcf-desc-hidden")) continue;
      const txt = (btn.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      const label = (btn.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (
        txt === "show transcript" ||
        txt === "mostra trascrizione" ||
        label.includes("show transcript") ||
        label.includes("mostra trascrizione")
      ) {
        const wrapper = btn.closest("ytd-video-description-transcript-section-renderer, yt-button-view-model, ytd-button-renderer") || btn;
        wrapper.classList.add("ytcf-desc-hidden");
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

  function syncPlaylistHeight(watchRoot, force = false) {
    if (!watchRoot || isWatchFullscreen(watchRoot)) return;
    const playerEl =
      watchRoot.querySelector("#player-container-outer #player-container") ||
      watchRoot.querySelector("#movie_player") ||
      watchRoot.querySelector("#primary-inner > #player");
    if (!playerEl) return;

    const updateVar = () => {
      if (!currentEnabled || isWatchFullscreen(watchRoot)) return;
      if (!document.contains(playerEl)) {
        syncPlaylistHeight(watchRoot, true);
        return;
      }
      const rect = playerEl.getBoundingClientRect();
      if (rect && rect.height >= 180) {
        watchRoot.style.setProperty("--ytcf-player-height", `${Math.round(rect.height)}px`);
      }
    };

    updateVar();

    if (typeof ResizeObserver !== "undefined" && (force || observedPlayer !== playerEl)) {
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

  // Keep active playlists always expanded (including after exiting fullscreen)
  let lastAutoExpandAt = 0;

  function ensurePlaylistExpanded(playlist) {
    if (!playlist || !playlist.hasAttribute("collapsed")) return;
    const now = Date.now();
    if (now - lastAutoExpandAt < 600) return;

    const expandBtn = playlist.querySelector(
      "#expand-button button, #expand-button, button[aria-label*='Expand' i], button[aria-label*='Espandi' i]"
    );
    if (expandBtn) {
      lastAutoExpandAt = now;
      try {
        expandBtn.click();
      } catch {
        // ignore
      }
    } else {
      playlist.removeAttribute("collapsed");
    }
  }

  function onFullscreenChange() {
    if (!currentEnabled) return;
    const resync = () => {
      if (!currentEnabled) return;
      const root = document.querySelector("ytd-watch-flexy:not([hidden]), ytd-watch-grid:not([hidden])");
      if (!root || isWatchFullscreen(root)) return;
      try {
        fixWatchLayout();
        syncPlaylistHeight(root, true);
        const pl = root.querySelector("ytd-playlist-panel-renderer.ytcf-has-playlist, #playlist.ytcf-has-playlist");
        ensurePlaylistExpanded(pl);
      } catch {
        // never break YouTube
      }
    };
    resync();
    window.setTimeout(resync, 150);
    window.setTimeout(resync, 450);
    window.setTimeout(resync, 1000);
  }

  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);
  document.addEventListener("mozfullscreenchange", onFullscreenChange);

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
