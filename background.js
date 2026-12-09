/**
 * background.js
 * ---------------------------------------------------------------------------
 * Everything routes through the service worker so requests run in the
 * extension's own context and bypass Amazon's page CSP. Silent access-token
 * refresh on 401 throughout.
 *
 * Four lookups, deliberately kept separate:
 *   STOMA_FETCH_PRODUCT       -> product detail (3 credits)
 *   STOMA_FETCH_KEYWORDS      -> reverse-ASIN keyword lookup (4 credits) —
 *                                 only on demand, never bundled with product.
 *   STOMA_FETCH_COMPETITOR    -> tracked-ASIN history (FREE — pure DB read
 *                                 on the backend). Used to check "is this
 *                                 ASIN already tracked" and pull real
 *                                 price/BSR history for the trend chart.
 *   STOMA_TRACK_COMPETITOR    -> add ASIN to watchlist (8 credits) — only
 *                                 fires after the user explicitly confirms
 *                                 in the panel.
 */

const API_URL = "https://stoma.onrender.com";

function buildProductUrl(asin, marketplace) {
  if (marketplace === "IN") return `${API_URL}/products/${asin}?platform=amazon`;
  return `${API_URL}/global/products/${asin}?marketplace=${marketplace}`;
}
function buildKeywordUrl(marketplace) {
  if (marketplace === "IN") return `${API_URL}/keywords/research`;
  return `${API_URL}/global/keywords/research?marketplace=${marketplace}`;
}
function buildCompetitorUrl(asin, marketplace) {
  if (marketplace === "IN") return `${API_URL}/competitor/${asin}?platform=amazon`;
  return `${API_URL}/global/competitor/${asin}?marketplace=${marketplace}`;
}
function buildTrackUrl(marketplace) {
  if (marketplace === "IN") return `${API_URL}/competitor/track`;
  return `${API_URL}/global/competitor/track?marketplace=${marketplace}`;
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

async function authedRequest(url, options) {
  const { stoma_access_token } = await chrome.storage.local.get(["stoma_access_token"]);
  if (!stoma_access_token) return { ok: false, error: "not_logged_in" };

  let token = stoma_access_token;
  const withAuth = (t) => ({
    ...options,
    headers: { ...(options.headers || {}), Authorization: `Bearer ${t}` },
  });

  let res = await fetch(url, withAuth(token));
  if (res.status === 401) {
    token = await refreshAccessToken();
    if (!token) return { ok: false, error: "not_logged_in" };
    res = await fetch(url, withAuth(token));
  }

  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handlers = {
    STOMA_FETCH_PRODUCT: () => authedRequest(buildProductUrl(msg.asin, msg.marketplace), { method: "GET" }),
    STOMA_FETCH_KEYWORDS: () => authedRequest(buildKeywordUrl(msg.marketplace), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seed_keyword: msg.asin, platform: "amazon" }),
    }),
    STOMA_FETCH_BALANCE: async () => {
      const r = await authedRequest(
        msg.marketplace === "IN" ? `${API_URL}/auth/me` : `${API_URL}/global/billing/credits?marketplace=${msg.marketplace}`,
        { method: "GET" }
      );
      const credits = r && r.data && typeof r.data.credits === "number" ? r.data.credits : null;
      return { ok: !!(r && r.ok) && credits !== null, credits };
    },
    STOMA_FETCH_COMPETITOR: () => authedRequest(buildCompetitorUrl(msg.asin, msg.marketplace), { method: "GET" }),
    STOMA_TRACK_COMPETITOR: () => authedRequest(buildTrackUrl(msg.marketplace), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asin: msg.asin, platform: "amazon" }),
    }),
  };

  const handler = handlers[msg.type];
  if (!handler) return false;

  (async () => {
    try {
      sendResponse(await handler());
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
  })();
  return true;
});