(() => {
  "use strict";

  const cap = window.Capacitor || null;
  const plugins = cap && cap.Plugins ? cap.Plugins : {};
  let lastBackPressMs = 0;

  function ensureNetworkBanner() {
    let banner = document.getElementById("fpNetBanner");
    if (banner) return banner;
    banner = document.createElement("div");
    banner.id = "fpNetBanner";
    banner.setAttribute("role", "status");
    banner.style.cssText =
      "display:none;background:#FEF3C7;color:#B45309;border-bottom:1px solid #FDE68A;" +
      "padding:8px 16px;font-size:.82rem;font-weight:600;text-align:center;z-index:30;position:relative;";
    banner.textContent = "No internet connection — waiting to reconnect to FastPrint…";
    const hdr = document.querySelector("header");
    if (hdr && hdr.parentNode) {
      hdr.parentNode.insertBefore(banner, hdr.nextSibling);
    } else {
      document.body.prepend(banner);
    }
    return banner;
  }

  function ensureLoadingRetryButton() {
    const lv = document.getElementById("loadingView");
    if (!lv || document.getElementById("fpLoadingRetryBtn")) return;
    const card = lv.querySelector(".card") || lv;
    const btn = document.createElement("button");
    btn.id = "fpLoadingRetryBtn";
    btn.type = "button";
    btn.className = "btn sm ghost";
    btn.style.marginTop = "10px";
    btn.textContent = "Retry Connection";
    btn.addEventListener("click", () => window.location.reload());
    card.appendChild(btn);
  }

  function updateConnectivityUi(connected) {
    const banner = ensureNetworkBanner();
    const isOnline = Boolean(connected);
    banner.style.display = isOnline ? "none" : "block";
    if (!isOnline) {
      ensureLoadingRetryButton();
    } else {
      const lv = document.getElementById("loadingView");
      const statusText = document.getElementById("loadingStatus")?.textContent || "";
      if (lv && !lv.classList.contains("hidden") && /unavailable|unreachable|offline|network/i.test(statusText)) {
        window.location.reload();
      }
    }
  }

  function initConnectivityListeners() {
    updateConnectivityUi(navigator.onLine !== false);
    window.addEventListener("offline", () => updateConnectivityUi(false));
    window.addEventListener("online", () => updateConnectivityUi(true));
    if (plugins.Network && typeof plugins.Network.getStatus === "function") {
      plugins.Network.getStatus()
        .then(st => { if (st && typeof st.connected === "boolean") updateConnectivityUi(st.connected); })
        .catch(() => {});
      if (typeof plugins.Network.addListener === "function") {
        plugins.Network.addListener("networkStatusChange", st => {
          if (st && typeof st.connected === "boolean") updateConnectivityUi(st.connected);
        });
      }
    }
  }

  function handleAndroidBack() {
    const isVisible = id => {
      const el = document.getElementById(id);
      return Boolean(el && !el.classList.contains("hidden"));
    };

    if (isVisible("customer") && isVisible("tokenCard")) {
      document.getElementById("cancelTokenBtn")?.click();
      return;
    }
    if (isVisible("demoView")) {
      document.getElementById("exitDemoBtn")?.click();
      return;
    }
    if (isVisible("adminView")) {
      document.getElementById("adminBackBtn")?.click();
      return;
    }
    if (isVisible("owner")) {
      const activeTabBtn = document.querySelector("#ownerNav .nav-tab.active");
      const activeTab = activeTabBtn?.dataset?.ownerTab || "dashboard";
      if (activeTab !== "dashboard") {
        document.querySelector('#ownerNav button[data-owner-tab="dashboard"]')?.click();
        return;
      }
    }
    if (window.location.search && window.history.length > 1) {
      window.history.back();
      return;
    }
    if (isVisible("customer") && window.location.search) {
      window.location.href = window.location.origin + "/";
      return;
    }

    const now = Date.now();
    if (now - lastBackPressMs < 2000) {
      plugins.App?.exitApp?.();
      return;
    }
    lastBackPressMs = now;
    const toastEl = document.getElementById("toast");
    if (toastEl) {
      toastEl.textContent = "Press back again to exit FastPrint";
      toastEl.classList.add("show");
      setTimeout(() => toastEl.classList.remove("show"), 1800);
    }
  }

  function initNativeDownloadBridge() {
    if (!window.FastPrintNative || typeof window.FastPrintNative.saveBase64File !== "function") return;
    document.addEventListener("click", async e => {
      const a = e.target.closest("a[download]");
      if (!a) return;
      const href = a.getAttribute("href") || a.href || "";
      const fileName = a.getAttribute("download") || "fastprint-download";
      if (!href.startsWith("data:") && !href.startsWith("blob:")) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        let base64 = "";
        let mime = "application/octet-stream";
        if (href.startsWith("data:")) {
          const comma = href.indexOf(",");
          const meta = href.slice(5, comma);
          mime = (meta.split(";")[0] || mime).trim();
          base64 = href.slice(comma + 1);
        } else {
          const res = await fetch(href);
          const blob = await res.blob();
          mime = blob.type || mime;
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(reader.error || new Error("Blob read failed"));
            reader.readAsDataURL(blob);
          });
          base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
        }
        window.FastPrintNative.saveBase64File(fileName, mime, base64);
      } catch (err) {
        console.warn("Native download failed:", err?.message || err);
      }
    }, true);
  }

  function initAndroidDownloadGuidance() {
    const btn = document.getElementById("downloadAndroidBtn");
    if (!btn) return;
    btn.addEventListener("click", () => {
      const toastEl = document.getElementById("toast");
      if (!toastEl) return;
      toastEl.textContent =
        "Downloading FastPrint.apk — if Android shows 'File might be harmful', tap Download anyway, then Open -> Install.";
      toastEl.classList.add("show");
      setTimeout(() => toastEl.classList.remove("show"), 5500);
    });
  }

  function initCapacitorAppListeners() {
    if (plugins.App && typeof plugins.App.addListener === "function") {
      plugins.App.addListener("backButton", handleAndroidBack);
      plugins.App.addListener("appUrlOpen", data => {
        try {
          if (!data?.url) return;
          const parsed = new URL(data.url);
          if (parsed.hostname === "fast-print-shop.web.app" && parsed.search) {
            window.location.href = `${window.location.origin}/${parsed.search}`;
          }
        } catch {}
      });
    }
    if (plugins.SplashScreen && typeof plugins.SplashScreen.hide === "function") {
      setTimeout(() => plugins.SplashScreen.hide().catch(() => {}), 350);
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    initConnectivityListeners();
    initCapacitorAppListeners();
    initNativeDownloadBridge();
    initAndroidDownloadGuidance();
    ensureLoadingRetryButton();
  });
})();
