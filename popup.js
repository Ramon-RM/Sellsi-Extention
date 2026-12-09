const API_URL = "https://stoma.onrender.com";
const DASHBOARD_URL = "https://sellsi.site";
const $ = (id) => document.getElementById(id);

const MARKETS = {
  IN: { code: "IN", flag: "🇮🇳", label: "India" },
  US: { code: "US", flag: "🇺🇸", label: "USA" },
  GB: { code: "GB", flag: "🇬🇧", label: "UK" },
};

function detectMarketFromUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith("amazon.co.uk")) return MARKETS.GB;
    if (host.endsWith("amazon.in")) return MARKETS.IN;
    if (host.endsWith("amazon.com")) return MARKETS.US;
  } catch {}
  return null;
}

async function getActiveTabMarket() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return null;
    return detectMarketFromUrl(tab.url);
  } catch {
    return null;
  }
}

async function refreshAccessToken() {
  const { stoma_refresh_token } = await chrome.storage.local.get(["stoma_refresh_token"]);
  if (!stoma_refresh_token) return null;
  try {
    const res = await fetch(`${API_URL}/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: stoma_refresh_token }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    await chrome.storage.local.set({
      stoma_access_token: data.access_token,
      stoma_refresh_token: data.refresh_token,
      stoma_user: data.user,
    });
    return data.access_token;
  } catch {
    return null;
  }
}

async function authedGet(path) {
  const { stoma_access_token } = await chrome.storage.local.get(["stoma_access_token"]);
  let token = stoma_access_token;
  if (!token) return null;
  let res = await fetch(`${API_URL}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) {
    token = await refreshAccessToken();
    if (!token) return null;
    res = await fetch(`${API_URL}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  }
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

function showLoggedOut() {
  $("loggedOut").classList.remove("hidden");
  $("loggedIn").classList.add("hidden");
}

function showLoggedIn(user) {
  $("loggedOut").classList.add("hidden");
  $("loggedIn").classList.remove("hidden");
  $("userEmail").textContent = user.email || "—";
  $("userPlan").textContent = user.plan || "starter";
  $("userCredits").textContent = typeof user.credits === "number" ? user.credits.toLocaleString() : "—";
}

async function loadAccountForActiveTab() {
  const market = await getActiveTabMarket();
  const ctx = $("tabContext");

  if (market) {
    ctx.classList.remove("hidden");
    $("tabFlag").textContent = market.flag;
    $("tabLabel").textContent = `Viewing Amazon ${market.label}`;
  } else {
    ctx.classList.add("hidden");
  }

  if (!market || market.code === "IN") {
    // India (or no detected market) — use the India account fields, refreshed live.
    const me = await authedGet("/auth/me");
    if (me) {
      await chrome.storage.local.set({ stoma_user: me });
      showLoggedIn(me);
    }
    return;
  }

  // US/GB — separate credit pool, fetched from the global billing route.
  const credits = await authedGet(`/global/billing/credits?marketplace=${market.code}`);
  if (credits) {
    $("userPlan").textContent = credits.plan || "no plan";
    $("userCredits").textContent = typeof credits.credits === "number" ? credits.credits.toLocaleString() : "0";
  }
}

async function init() {
  const { stoma_access_token, stoma_user, stoma_overlay_enabled } = await chrome.storage.local.get([
    "stoma_access_token", "stoma_user", "stoma_overlay_enabled",
  ]);

  $("dashboardLink").href = DASHBOARD_URL;
  $("signupLink").href = `${DASHBOARD_URL}/signup`;

  if (stoma_access_token && stoma_user) {
    showLoggedIn(stoma_user);
    $("overlayToggle").checked = stoma_overlay_enabled !== false;
    loadAccountForActiveTab();
  } else {
    showLoggedOut();
  }
}

$("loginBtn").addEventListener("click", async () => {
  const email = $("email").value.trim();
  const password = $("password").value;
  $("loginError").textContent = "";
  if (!email || !password) {
    $("loginError").textContent = "Enter your email and password.";
    return;
  }

  try {
    const res = await fetch(`${API_URL}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json();
    if (!res.ok) {
      $("loginError").textContent = data.detail || "Login failed.";
      return;
    }
    await chrome.storage.local.set({
      stoma_access_token: data.access_token,
      stoma_refresh_token: data.refresh_token,
      stoma_user: data.user,
    });
    showLoggedIn(data.user);
    $("overlayToggle").checked = true;
    await chrome.storage.local.set({ stoma_overlay_enabled: true });
    loadAccountForActiveTab();
  } catch {
    $("loginError").textContent = "Network error. Please try again.";
  }
});

$("logoutBtn").addEventListener("click", async () => {
  await chrome.storage.local.remove(["stoma_access_token", "stoma_refresh_token", "stoma_user"]);
  showLoggedOut();
});

$("overlayToggle").addEventListener("change", async (e) => {
  await chrome.storage.local.set({ stoma_overlay_enabled: e.target.checked });
});

// ---- page actions: open the on-page panel / explain where it works ----
function isProductPath(url) {
  try { return /\/(dp|gp\/product)\/[A-Za-z0-9]{10}/.test(new URL(url).pathname); } catch { return false; }
}
async function setupPageActions() {
  const box = $("pageBox"), btn = $("openPanelBtn"), hint = $("pageHint");
  let tab = null;
  try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch {}
  const url = tab && tab.url ? tab.url : "";
  box.classList.remove("hidden");
  if (url && detectMarketFromUrl(url) && isProductPath(url)) {
    btn.classList.remove("hidden");
    btn.onclick = () => {
      chrome.tabs.sendMessage(tab.id, { type: "SELLSI_OPEN_PANEL" }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) {
          hint.textContent = "Refresh this Amazon page, then click again.";
          hint.classList.remove("hidden");
        } else window.close();
      });
    };
  } else {
    hint.textContent = detectMarketFromUrl(url)
      ? "Open an Amazon product page to use Sellsi's free tools."
      : "Go to a product page on Amazon.com, Amazon.co.uk or Amazon.in to use Sellsi.";
    hint.classList.remove("hidden");
  }
}

init();
setupPageActions();