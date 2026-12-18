(() => {
  "use strict";

  const STORAGE_KEY_ENABLED = "ytClassicFixEnabled";
  const STORAGE_KEY_FLAGS = "ytClassicFixFlags";

  const toggleEnabled = document.getElementById("toggle-enabled");
  const toggleFlags = document.getElementById("toggle-flags");
  const reloadBtn = document.getElementById("reload-btn");
  const statusEl = document.getElementById("status");

  function setStatus(text) {
    statusEl.textContent = text;
    if (text) {
      window.setTimeout(() => {
        if (statusEl.textContent === text) statusEl.textContent = "";
      }, 2200);
    }
  }

  chrome.storage.sync.get(
    {
      [STORAGE_KEY_ENABLED]: true,
      [STORAGE_KEY_FLAGS]: true
    },
    (items) => {
      toggleEnabled.checked = Boolean(items[STORAGE_KEY_ENABLED]);
      toggleFlags.checked = Boolean(items[STORAGE_KEY_FLAGS]);
    }
  );

  toggleEnabled.addEventListener("change", () => {
    const enabled = toggleEnabled.checked;
    chrome.storage.sync.set({ [STORAGE_KEY_ENABLED]: enabled }, () => {
      setStatus(enabled ? "Classic layout enabled" : "Classic layout disabled");
    });
  });

  toggleFlags.addEventListener("change", () => {
    const flags = toggleFlags.checked;
    chrome.storage.sync.set({ [STORAGE_KEY_FLAGS]: flags }, () => {
      setStatus("Flag override saved — reload tab");
    });
  });

  reloadBtn.addEventListener("click", () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || !tab.id) return;
      if (tab.url && tab.url.includes("youtube.com")) {
        chrome.tabs.reload(tab.id);
        window.close();
      } else {
        setStatus("Open a YouTube tab first");
      }
    });
  });
})();
