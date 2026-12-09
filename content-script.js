/**
 * sellsi-core.js
 * ---------------------------------------------------------------------------
 * Pure logic, no UI, no network, no credits. Everything the FREE side of the
 * extension needs:
 *   scrapeListing(document)  -> facts read straight off the Amazon page
 *   healthScore(listing)     -> 0-100 listing health score + checklist
 *   calcProfit(inputs)       -> simple profit / margin / ROI maths
 *   MARKETS + formatters
 * Loaded before content-script.js (same isolated world), also unit-testable in Node.
 */
var SellsiCore = (function () {
  "use strict";

  var MARKETS = {
    IN: { code: "IN", label: "India", domain: "Amazon.in", currency: "₹", locale: "en-IN", taxLabel: "GST included in price", taxDefault: 18, refDefault: 10 },
    US: { code: "US", label: "USA", domain: "Amazon.com", currency: "$", locale: "en-US", taxLabel: null, taxDefault: 0, refDefault: 15 },
    GB: { code: "GB", label: "UK", domain: "Amazon.co.uk", currency: "£", locale: "en-GB", taxLabel: "VAT included in price", taxDefault: 20, refDefault: 15 },
  };

  function detectMarket(hostname) {
    var h = String(hostname || "").toLowerCase();
    if (h.endsWith("amazon.co.uk")) return MARKETS.GB;
    if (h.endsWith("amazon.in")) return MARKETS.IN;
    if (h.endsWith("amazon.com")) return MARKETS.US;
    return null;
  }

  function asinFromPath(path) {
    var m = String(path || "").match(/\/dp\/([A-Z0-9]{10})/i) || String(path || "").match(/\/gp\/product\/([A-Z0-9]{10})/i);
    return m ? m[1].toUpperCase() : null;
  }

  // ── formatting ──────────────────────────────────────────────────────────
  function num(v) { return v === null || v === undefined || v === "" || isNaN(v) ? null : Number(v); }
  function money(v, market, decimals) {
    v = num(v);
    if (v === null) return "—";
    var d = decimals === undefined ? (Math.abs(v) < 100 ? 2 : 0) : decimals;
    return (v < 0 ? "-" : "") + market.currency + Math.abs(v).toLocaleString(market.locale, { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function int(v, market) {
    v = num(v);
    return v === null ? "—" : v.toLocaleString(market ? market.locale : "en-US");
  }
  function compact(v, market) {
    v = num(v);
    if (v === null) return "—";
    var f = function (x, u) { return (x).toFixed(1).replace(/\.0$/, "") + u; };
    if (market && market.code === "IN") {
      if (v >= 1e7) return f(v / 1e7, " Cr");
      if (v >= 1e5) return f(v / 1e5, " L");
      if (v >= 1e3) return f(v / 1e3, "K");
      return String(Math.round(v));
    }
    if (v >= 1e9) return f(v / 1e9, "B");
    if (v >= 1e6) return f(v / 1e6, "M");
    if (v >= 1e3) return f(v / 1e3, "K");
    return String(Math.round(v));
  }
  function esc(s) {
    if (s === null || s === undefined) return "";
    return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; });
  }

  // ── page scraping helpers ────────────────────────────────────────────────
  function clean(s) { return String(s || "").replace(/\s+/g, " ").trim(); }
  function text(el) { return el ? clean(el.textContent) : ""; }
  function first(doc, selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var el = null;
      try { el = doc.querySelector(selectors[i]); } catch (e) { el = null; }
      if (el) return el;
    }
    return null;
  }
  function parseMoney(s) {
    var m = String(s || "").replace(/ /g, " ").match(/(\d[\d,]*(?:\.\d+)?)/);
    return m ? parseFloat(m[1].replace(/,/g, "")) : null;
  }
  function parseCount(s) {
    // "1,193", "3K+", "10K+", "46,681 ratings"
    var m = String(s || "").replace(/,/g, "").match(/(\d+(?:\.\d+)?)\s*([KkMm])?/);
    if (!m) return null;
    var n = parseFloat(m[1]);
    if (m[2]) n *= /m/i.test(m[2]) ? 1e6 : 1e3;
    return Math.round(n);
  }

  var NOT_MAIN = '[id*="twister"], [id*="variation"], #sims, #sp_detail, #aplus, #similarities_feature_div, #desktop-ad-related, #sponsoredProducts, [data-component-type="s-search-result"], #HLCXComparisonWidget_feature_div';
  function inMain(el) { return !!el && !(el.closest && el.closest(NOT_MAIN)); }
  function firstMain(doc, sels) {
    for (var i = 0; i < sels.length; i++) {
      var list = doc.querySelectorAll(sels[i]);
      for (var j = 0; j < list.length; j++) if (inMain(list[j]) && parseMoney(list[j].textContent || list[j].value)) return list[j];
    }
    return null;
  }
  function readVariants(doc) {
    var out = [], seen = {};
    var rows = doc.querySelectorAll('[id^="inline-twister-row-"], [id^="variation_"]');
    Array.prototype.forEach.call(rows, function (row) {
      var m = row.id.match(/(?:inline-twister-row-|variation_)(.+)$/);
      var dim = m ? m[1].replace(/_name$/, "").replace(/_/g, " ") : "option";
      Array.prototype.forEach.call(row.querySelectorAll("li"), function (li) {
        var img = li.querySelector("img");
        var name = clean(li.getAttribute("title") || (img && img.alt) || li.textContent).replace(/^Click to select\s*/i, "").slice(0, 32);
        var asin = li.getAttribute("data-asin") || li.getAttribute("data-defaultasin") || "";
        var key = dim + "|" + (asin || name);
        if (!name || /^[$₹£]/.test(name) || seen[key]) return;
        if (!/[A-Za-z]{2}/.test(name) && !/\d.*[A-Za-z]/.test(name)) return;   // arrows, lone digits, "+2 more" noise
        if (/^\+?\d+\s*more$/i.test(name)) return;
        seen[key] = 1;
        var pms = String(li.textContent || "").match(/[$₹£]\s?[\d,]+(?:\.\d{1,2})?/g) || [];
        var pr = pms[0] ? parseMoney(pms[0]) : null, was = pms[1] ? parseMoney(pms[1]) : null;
        var sel = /swatchSelect|a-button-selected|selected/i.test(li.className || "") || li.getAttribute("aria-checked") === "true" || !!li.querySelector(".swatchSelect, .a-button-selected, [aria-checked='true']");
        out.push({ dim: dim, name: name, price: pr, was: was && pr && was > pr ? was : null, selected: sel });
      });
    });
    return out;
  }

  function parseRanks(doc) {
    var box = first(doc, ["#detailBulletsWrapper_feature_div", "#productDetails_detailBullets_sections1", "#prodDetails", "#detailBullets_feature_div", "#productDetails_db_sections"]);
    var t = text(box);
    var i = t.search(/Best Sellers? Rank/i);
    if (i < 0) return { bsr: null, category: null, subRank: null, subCategory: null };
    // Prefer the single <li>/<tr> that holds the rank so neighbouring rows can't bleed into the category name.
    var best = null;
    Array.prototype.forEach.call(box.querySelectorAll("li, tr"), function (el) {
      var et = text(el);
      if (/Best Sellers? Rank/i.test(et) && (!best || et.length < best.length)) best = et;
    });
    var src = best || t.slice(i, i + 500);
    var slice = src.replace(/\(See Top[^)]*\)/gi, " | ");
    var re = /#\s?([\d,]+)\s+in\s+([^#|(]+)/g, m, found = [];
    while ((m = re.exec(slice))) found.push({ rank: parseInt(m[1].replace(/,/g, ""), 10), cat: clean(m[2]) });
    return {
      bsr: found[0] ? found[0].rank : null, category: found[0] ? found[0].cat : null,
      subRank: found[1] ? found[1].rank : null, subCategory: found[1] ? found[1].cat : null,
    };
  }

  function parseListedSince(doc) {
    var box = first(doc, ["#detailBulletsWrapper_feature_div", "#productDetails_detailBullets_sections1", "#prodDetails", "#detailBullets_feature_div"]);
    var m = text(box).match(/Date First Available\s*:?\s*([A-Za-z0-9 ,]{6,24}?\d{4})/i);
    if (!m) return null;
    var t = Date.parse(m[1]);
    return isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
  }

  function buyBox(doc) {
    var shipsFrom = "", soldBy = "";
    var rows = doc.querySelectorAll("#tabular-buybox .tabular-buybox-container, #tabular-buybox-container .tabular-buybox-container");
    Array.prototype.forEach.call(rows, function (r) {
      var label = text(r.querySelector(".tabular-buybox-label, .a-color-tertiary, span.a-size-small")).toLowerCase();
      var val = text(r.querySelector(".tabular-buybox-text, .tabular-buybox-text span, a")) || "";
      if (/ships from|dispatched from/.test(label)) shipsFrom = val;
      else if (/sold by/.test(label)) soldBy = val;
    });
    if (!shipsFrom && !soldBy) {
      var mi = text(first(doc, ["#merchant-info", "#shipsFromSoldByInsideBuyBox_feature_div"]));
      var m;
      if ((m = mi.match(/(?:Ships from and sold by|Dispatched from and sold by|Sold and fulfilled by)\s+(.+?)\.?$/i))) { shipsFrom = m[1]; soldBy = m[1]; }
      else {
        if ((m = mi.match(/(?:Sold by|Seller:?)\s+(.+?)(?:\s+and\s+Fulfilled by\s+(.+?))?\.?$/i))) { soldBy = m[1]; shipsFrom = m[2] || ""; }
      }
    }
    var feats = {};
    Array.prototype.forEach.call(doc.querySelectorAll("#offer-display-features_feature_div .offer-display-feature-label, #buybox .offer-display-feature-label, #desktop_buybox .offer-display-feature-label"), function (lab) {
      var row = lab.closest("[id^='offer-display-feature'], .offer-display-feature, div") || lab.parentElement;
      var tx = row && row.querySelector(".offer-display-feature-text, .offer-display-feature-text-message");
      if (tx) feats[clean(lab.textContent).toLowerCase()] = clean(tx.textContent);
    });
    var sh = feats["shipper / seller"] || feats["ships from / sold by"] || "";
    if (!soldBy && !shipsFrom && sh) { var pr = sh.split(/\s*\/\s*/); shipsFrom = pr[0]; soldBy = pr[1] || pr[0]; }
    if (!soldBy && feats["sold by"]) soldBy = feats["sold by"];
    if (!shipsFrom && feats["ships from"]) shipsFrom = feats["ships from"];
    var amz = /amazon/i;
    var fulfilment = "Unknown";
    if (shipsFrom || soldBy) {
      if (amz.test(shipsFrom) && amz.test(soldBy)) fulfilment = "Amazon";
      else if (amz.test(shipsFrom)) fulfilment = "FBA";
      else fulfilment = "Merchant";
    }
    return { shipsFrom: clean(shipsFrom), soldBy: clean(soldBy), fulfilment: fulfilment, returns: feats.returns || null, packaging: feats.packaging || null };
  }

  function scrapeListing(doc) {
    var L = {};
    L.title = text(doc.getElementById("productTitle"));

    var by = text(first(doc, ["#bylineInfo", "#brand"]));
    L.brand = clean(by.replace(/^Visit the\s+/i, "").replace(/\s+Store$/i, "").replace(/^Brand:\s*/i, "")) || null;

    var priceEl = firstMain(doc, [
      "#corePriceDisplay_desktop_feature_div .priceToPay .a-offscreen", "#corePrice_feature_div .priceToPay .a-offscreen",
      "#corePriceDisplay_desktop_feature_div .a-price:not(.a-text-price) .a-offscreen", "#corePrice_feature_div .a-price:not(.a-text-price) .a-offscreen",
      "#apex_desktop .priceToPay .a-offscreen", "#apex_desktop .a-price:not(.a-text-price) .a-offscreen", "#apex_offerDisplay_desktop .a-price:not(.a-text-price) .a-offscreen",
      "#priceblock_dealprice", "#priceblock_ourprice", ".priceToPay .a-offscreen", "#price_inside_buybox", "#newBuyBoxPrice",
      "#centerCol .a-price:not(.a-text-price) .a-offscreen", "#ppd .a-price:not(.a-text-price) .a-offscreen",
      "#twister-plus-price-data-price", "input[name$='[customerVisiblePrice][amount]']", "input#priceValue",
    ]);
    L.price = priceEl ? parseMoney(priceEl.textContent || priceEl.value) : null;

    var listEl = firstMain(doc, [
      "#corePriceDisplay_desktop_feature_div .basisPrice .a-offscreen", "#corePrice_feature_div .basisPrice .a-offscreen",
      "#corePriceDisplay_desktop_feature_div .a-text-price .a-offscreen", "#corePrice_feature_div .a-text-price .a-offscreen",
      "#apex_desktop .basisPrice .a-offscreen", "#listPrice",
    ]);
    L.listPrice = listEl ? parseMoney(listEl.textContent) : null;
    if (L.listPrice && L.price && L.listPrice <= L.price) L.listPrice = null;
    var sav = text(first(doc, [".savingsPercentage", "#corePriceDisplay_desktop_feature_div .savingsPercentage"]));
    L.discountPct = sav ? Math.abs(parseInt(sav.replace(/[^\d]/g, ""), 10)) || null : null;
    if (!L.discountPct && L.price && L.listPrice) L.discountPct = Math.round((1 - L.price / L.listPrice) * 100);

    var ratingEl = first(doc, ["#acrPopover", "#averageCustomerReviews .a-icon-alt", "#averageCustomerReviews_feature_div .a-icon-alt", "i[data-hook='average-star-rating'] .a-icon-alt"]);
    var rtxt = ratingEl ? (ratingEl.getAttribute("title") || ratingEl.textContent) : "";
    var rm = String(rtxt).match(/(\d(?:[.,]\d)?)\s*(?:out of|von|sur|su)/i) || String(rtxt).match(/^\s*(\d(?:[.,]\d)?)/);
    L.rating = rm ? parseFloat(rm[1].replace(",", ".")) : null;
    L.reviewCount = parseCount(text(first(doc, ["#acrCustomerReviewText", "#acrCustomerReviewLink span", "[data-hook='total-review-count']"])));

    var bought = text(first(doc, ["#social-proofing-faceout-title-tk_bought", "#socialProofingAsinFaceout_feature_div", "#social-proofing-faceout-title"]));
    if (!/bought/i.test(bought)) {
      var mm = text(first(doc, ["#centerCol", "#ppd", "body"])).match(/([\d.,]+\s*[KkMm]?\+?)\s+bought in past month/i);
      bought = mm ? mm[0] : "";
    }
    var bm = bought.match(/([\d.,]+\s*[KkMm]?)\s*\+?\s+bought in past/i);
    L.boughtPastMonth = bm ? parseCount(bm[1]) : null;
    L.boughtLabel = bm ? clean(bm[1]) + (/\+/.test(bm[0]) ? "+" : "") : null;

    var bullets = [];
    Array.prototype.forEach.call(doc.querySelectorAll("#feature-bullets ul li:not(.aok-hidden) .a-list-item, #feature-bullets li .a-list-item"), function (li) {
      var t = clean(li.textContent);
      if (t && !/make sure this fits/i.test(t) && bullets.indexOf(t) < 0) bullets.push(t);
    });
    L.bullets = bullets;

    var thumbs = doc.querySelectorAll("#altImages li.imageThumbnail, #altImages .imageThumbnail");
    var imgCount = thumbs.length;
    var more = text(doc.querySelector("#altImages li.a-spacing-small.item:last-child, #altImages li:last-child")).match(/(\d+)\s*\+/);
    if (more) imgCount += parseInt(more[1], 10);
    if (!imgCount && doc.getElementById("landingImage")) imgCount = 1;
    L.imageCount = imgCount;
    L.hasVideo = !!(doc.querySelector("#altImages .videoThumbnail, #altImages li[class*='video'], #videoCount, .video-count") || /\bvideos?\b/i.test(text(doc.getElementById("altImages"))));

    var aplus = first(doc, ["#aplus", "#aplus_feature_div", "#aplus3p_feature_div", "#aplusBrandStory_feature_div"]);
    L.hasAplus = !!(aplus && text(aplus).length > 40);
    L.hasDescription = text(doc.getElementById("productDescription")).length > 40;

    var avail = text(first(doc, ["#availability", "#outOfStock"]));
    var hasCart = !!(doc.getElementById("add-to-cart-button") || doc.getElementById("buy-now-button"));
    L.inStock = /currently unavailable|out of stock/i.test(avail) ? false : (avail ? true : hasCart);

    var bb = buyBox(doc);
    L.soldBy = bb.soldBy || null; L.shipsFrom = bb.shipsFrom || null; L.fulfilment = bb.fulfilment; L.returns = bb.returns; L.packaging = bb.packaging;
    L.prime = !!doc.querySelector("#buybox i.a-icon-prime, #desktop_buybox i.a-icon-prime, #corePrice_feature_div i.a-icon-prime, i.a-icon-prime");

    var badges = [];
    var badgeText = text(first(doc, ["#acBadge_feature_div", "#zeitgeistBadge_feature_div", ".badge-wrapper"])) + " " + text(doc.querySelector("#zeitgeistBadge_feature_div"));
    if (/best seller/i.test(badgeText)) badges.push("Best Seller");
    if (/amazon'?s choice/i.test(badgeText)) badges.push("Amazon's Choice");
    L.badges = badges;
    var coupon = text(first(doc, ["#couponBadgeRegularVpc", "[id^='couponText']", ".couponLabelText", "#promoPriceBlockMessage_feature_div .promoPriceBlockMessage"]));
    L.coupon = coupon ? coupon.slice(0, 40) : null;
    L.deal = /limited time deal|lightning deal|deal of the day|great indian festival|prime day/i.test(text(first(doc, ["#dealBadge_feature_div", "#apex_desktop", "#corePriceDisplay_desktop_feature_div"]))) ? true : false;

    var rk = parseRanks(doc);
    L.bsr = rk.bsr; L.bsrCategory = rk.category; L.subRank = rk.subRank; L.subCategory = rk.subCategory;
    L.listedSince = parseListedSince(doc);
    L.breadcrumbs = Array.prototype.map.call(doc.querySelectorAll("#wayfinding-breadcrumbs_feature_div li a"), text).filter(Boolean);
    L.variants = readVariants(doc);
    // The buy-box price disappears when Amazon can't ship to the viewer's delivery address.
    // Fall back to the price of an option tile, then to the struck-through price. Say which one.
    var selOpt = L.variants.filter(function (v) { return v.selected && v.price > 0; })[0];
    if (L.price > 0) { L.refPrice = L.price; L.priceSource = "buybox"; }
    else if (selOpt) { L.refPrice = selOpt.price; L.priceSource = "option"; }
    else { L.refPrice = null; L.priceSource = null; }
    var prices = L.variants.map(function (v) { return v.price; }).filter(function (v) { return v > 0; });
    L.optionPrices = prices.length >= 2 ? { min: Math.min.apply(null, prices), max: Math.max.apply(null, prices), count: prices.length,
      onSale: L.variants.filter(function (v) { return v.was; }).length,
      cheapest: L.variants.filter(function (v) { return v.price === Math.min.apply(null, prices); })[0].name } : null;
    return L;
  }

  // ── listing health score ─────────────────────────────────────────────────
  function healthScore(L, market) {
    var checks = [];
    function add(id, group, label, max, pts, detail, tip) {
      var status = pts >= max ? "pass" : pts >= max * 0.5 ? "warn" : "fail";
      checks.push({ id: id, group: group, label: label, max: max, pts: pts, status: status, detail: detail, tip: status === "pass" ? null : tip });
    }
    var tl = (L.title || "").length;
    var words = (L.title || "").split(/\s+/).filter(Boolean);
    var shouting = words.filter(function (w) { return w.length > 3 && /^[A-Z0-9&\-]+$/.test(w) && /[A-Z]/.test(w); }).length;
    var spam = /[!$?*{}<>~^]/.test(L.title || "") || shouting > 3;
    var tpts = tl >= 80 && tl <= 200 ? 12 : (tl >= 50 && tl < 80) || (tl > 200 && tl <= 250) ? 7 : tl ? 2 : 0;
    if (spam && tpts) tpts = Math.max(1, tpts - 3);
    add("title_len", "Title", "Title", 12, tpts,
      tl ? tl + " characters" + (spam ? " · shouty or symbol-heavy" : "") : "No title found",
      spam ? "ALL-CAPS and symbols make shoppers distrust a listing, and Amazon may hide it."
        : tl > 200 ? "Past 200 characters the title is cut off on phones, where most shoppers buy."
        : "Every unused word is a search a competitor wins instead of you. Shoppers pick the title that matches what they typed.");

    var bc = (L.bullets || []).length;
    add("bullets", "Bullets", "Bullet points", 12, bc >= 5 ? 12 : bc >= 3 ? 8 : bc >= 1 ? 4 : 0, bc + " bullet" + (bc === 1 ? "" : "s"),
      "Bullets are where buyers decide. An empty slot is a question left unanswered, and unanswered buyers leave.");

    var avg = bc ? (L.bullets.reduce(function (a, b) { return a + b.length; }, 0) / bc) : 0;
    add("bullet_len", "Bullets", "Bullet quality", 10, !bc ? 0 : avg >= 80 && avg <= 250 ? 10 : avg >= 40 ? 5 : 2, bc ? "Avg " + Math.round(avg) + " characters" : "No bullets",
      "Buyers skim. Thin bullets don't answer 'why this one?', so they go back to the results.");

    var ic = L.imageCount || 0;
    add("images", "Media", "Images", 14, ic >= 7 ? 14 : ic >= 5 ? 10 : ic >= 3 ? 6 : ic >= 1 ? 2 : 0, ic + " image" + (ic === 1 ? "" : "s"),
      "Shoppers can't touch the product, so images are all they have. Fewer pictures means more doubt, and doubt means no purchase.");
    add("video", "Media", "Product video", 6, L.hasVideo ? 6 : 0, L.hasVideo ? "Video present" : "No video", "Buyers who watch a video trust what they're buying. Listings without one hand that trust to rivals who have it.");
    add("aplus", "Media", "A+ Content", 10, L.hasAplus ? 10 : (L.hasDescription ? 4 : 0), L.hasAplus ? "A+ section found" : (L.hasDescription ? "Text description only" : "No A+ or description"),
      "A plain page looks like a risk. Rich A+ content makes the same product feel established and safer to buy.");

    var r = L.rating;
    add("rating", "Trust", "Star rating", 12, r === null ? 0 : r >= 4.3 ? 12 : r >= 4.0 ? 8 : r >= 3.5 ? 4 : 1, r === null ? "No rating yet" : r.toFixed(1) + " out of 5",
      "Shoppers filter out anything under 4★. Each low rating is a buyer you never see.");
    var rc = L.reviewCount || 0;
    add("reviews", "Trust", "Review volume", 8, rc >= 1000 ? 8 : rc >= 100 ? 6 : rc >= 25 ? 4 : rc >= 1 ? 2 : 0, int(rc, market) + " ratings",
      "Few reviews feel risky. Buyers follow the crowd, and an empty crowd looks like a warning.");

    add("stock", "Offer", "In stock", 6, L.inStock ? 6 : 0, L.inStock ? "Available" : "Unavailable or unknown", "Every hour out of stock, your rank falls and a rival takes the sale.");
    add("fulfil", "Offer", "Prime / FBA", 6, L.prime || L.fulfilment === "FBA" || L.fulfilment === "Amazon" ? 6 : 2,
      L.prime ? "Prime eligible" : L.fulfilment === "Unknown" ? "Not shown" : L.fulfilment, "Buyers trust Prime delivery. Without the badge, many click away before they read a word.");

    var score = checks.reduce(function (a, c) { return a + c.pts; }, 0);
    return {
      score: score,
      label: score >= 85 ? "Excellent" : score >= 70 ? "Good" : score >= 50 ? "Needs work" : "Weak",
      passed: checks.filter(function (c) { return c.status === "pass"; }).length,
      total: checks.length, checks: checks,
    };
  }

  // ── profit calculator ────────────────────────────────────────────────────
  function calcProfit(i) {
    var P = Math.max(0, num(i.price) || 0), cost = num(i.cost) || 0, ship = num(i.shipping) || 0, fee = num(i.fee) || 0;
    var ads = num(i.ads) || 0, other = num(i.other) || 0;
    var ref = (num(i.refPct) || 0) / 100, tax = (num(i.taxPct) || 0) / 100, ret = (num(i.returnPct) || 0) / 100;
    var units = num(i.units);

    var net = P / (1 + tax);
    var referral = P * ref;
    var returns = net * ret;
    var parts = [
      { key: "cost", label: "Product cost", value: cost },
      { key: "ship", label: "Shipping to Amazon", value: ship },
      { key: "fee", label: "Fulfilment fee", value: fee },
      { key: "ref", label: "Referral fee", value: referral },
      { key: "ads", label: "Advertising", value: ads },
      { key: "other", label: "Other + returns", value: other + returns },
    ];
    var costs = parts.reduce(function (a, p) { return a + p.value; }, 0);
    var profit = net - costs;
    var invested = cost + ship + other;
    var denom = (1 - ret) / (1 + tax) - ref;
    var fixed = cost + ship + fee + ads + other;
    return {
      price: P, net: net, tax: P - net, parts: parts, costs: costs, profit: profit,
      margin: net > 0 ? profit / net : null,
      roi: invested > 0 ? profit / invested : null,
      breakeven: denom > 0 ? fixed / denom : null,
      monthly: units && units > 0 ? profit * units : null,
      units: units,
    };
  }

  // Amazon publishes "5K+ bought in past month" as a bucket (5K+ means 5,000 to 5,999). That is the only
  // sales number we show for free: it is Amazon's own, so it can never disagree with the page.
  function estimateSales(L, market) {
    var b = L && L.boughtPastMonth;
    if (!b) return null;
    var upper = b < 100 ? 100 : b < 1000 ? b + 100 : b < 10000 ? b + 1000 : b + 10000;
    var low = b, high = upper - 1, mid = Math.round((low + high) / 2), price = L.refPrice || L.price || null;
    return { low: low, high: high, mid: mid, revLow: price ? low * price : null, revHigh: price ? high * price : null, revMid: price ? mid * price : null, price: price };
  }

  // Starting guesses for the calculator. Every number is an estimate the seller should replace.
  var REF_BY_CAT = [[/electronic|computer|camera|cell phone|video game|musical|amazon device/i, 8], [/cloth|shoe|apparel|fashion|watch/i, 17], [/jewel/i, 20], [/automotive|industrial|tools|home improvement/i, 12],
    [/beauty|health|grocery|personal care|baby/i, 15], [/book|music|dvd/i, 15], [/sport|outdoor|home|kitchen|toy|pet|garden|patio|office|arts|craft|baby/i, 15]];
  function estimateCosts(L, market) {
    var price = (L && (L.refPrice || L.price)) || 0, code = market && market.code;
    var cat = String((L && (L.bsrCategory || (L.breadcrumbs && L.breadcrumbs[0]))) || "");
    var ref = market ? market.refDefault : 15;
    if (code !== "IN") for (var i = 0; i < REF_BY_CAT.length; i++) if (REF_BY_CAT[i][0].test(cat)) { ref = REF_BY_CAT[i][1]; break; }
    var net = price / (1 + (market ? market.taxDefault : 0) / 100);
    var r2 = function (n) { return Math.round(n * 100) / 100; };
    var fee = code === "IN" ? Math.max(45, net * 0.15) : code === "GB" ? Math.min(Math.max(net * 0.18, 2.4), 12) : Math.min(Math.max(net * 0.2, 3.2), 15);
    return { refPct: ref, cost: r2(net * 0.25), shipping: r2(net * 0.04), fee: r2(fee), ads: r2(net * 0.10), other: r2(net * 0.02), returnPct: 3 };
  }

  // Real, page-derived weaknesses a competitor could attack.
  function attackGaps(L) {
    var g = [], bl = L.bullets || [];
    var avg = bl.length ? bl.reduce(function (a, b) { return a + b.length; }, 0) / bl.length : 0;
    if (!L.hasVideo) g.push({ k: "video", t: "No product video", d: "Shoppers can't see it in use. A video lifts trust and conversion." });
    if (!L.hasAplus) g.push({ k: "aplus", t: "No A+ content", d: "The page is plain text. Rich A+ content sells harder." });
    if ((L.imageCount || 0) < 7) g.push({ k: "img", t: !L.imageCount ? "No images found" : "Only " + L.imageCount + " image" + (L.imageCount === 1 ? "" : "s"), d: "Top listings use 7+ images with lifestyle and infographics." });
    if (bl.length < 5) g.push({ k: "bul", t: bl.length ? "Only " + bl.length + " bullet points" : "No bullet points", d: "Unused bullet slots are unused selling space." });
    else if (avg < 80) g.push({ k: "bulq", t: "Thin bullet points", d: "Short bullets don't answer buyer questions." });
    if (L.rating !== null && L.rating < 4.2) g.push({ k: "rate", t: "Rating is only " + L.rating.toFixed(1), d: "A weak rating is the easiest gap to take buyers from." });
    if (L.reviewCount !== null && L.reviewCount < 100) g.push({ k: "rev", t: "Under 100 reviews", d: "Low social proof. A well-built competitor can overtake it." });
    if (!L.coupon && !L.deal) g.push({ k: "promo", t: "No coupon or deal running", d: "Not using promotions to convert shoppers." });
    if (L.fulfilment === "Merchant" && !L.prime) g.push({ k: "fba", t: "Not Prime / FBA", d: "Slower delivery loses buy-box and Prime shoppers." });
    if (!(L.variants || []).length) g.push({ k: "var", t: "No size or colour options", d: "Missing options means missed buyers." });
    return g;
  }

  return {
    estimateSales: estimateSales, estimateCosts: estimateCosts, attackGaps: attackGaps,
    MARKETS: MARKETS, detectMarket: detectMarket, asinFromPath: asinFromPath,
    scrapeListing: scrapeListing, healthScore: healthScore, calcProfit: calcProfit,
    fmt: { money: money, int: int, compact: compact, esc: esc }, parseCount: parseCount, parseMoney: parseMoney,
  };
})();
if (typeof module !== "undefined") module.exports = SellsiCore;
/**
 * sellsi-styles.js
 * ---------------------------------------------------------------------------
 * All styling for the panel. It is injected INSIDE a shadow root, so Amazon's
 * page CSS cannot reach in (that was the cause of the overlapping text) and
 * these rules cannot leak out. The panel is laid out at a fixed 960 x 540
 * (16:9) and scaled with a CSS transform, so the layout is identical on every
 * screen size.
 */
var SELLSI_CSS = `
:host { all: initial; }
*, *::before, *::after { box-sizing: border-box; }
.root {
  --bg-base:#080c10; --bg-card:#0d1117; --bg-elev:#111820; --bg-border:#1c2433; --bg-hover:#162032;
  --blue:#2d7ef7; --green:#00d084; --amber:#f5a623; --red:#ef4444; --purple:#8b7cf6;
  --text:#e8edf4; --text2:#8a98ab; --muted:#556073;
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 13px; line-height: 1.4; color: var(--text); -webkit-font-smoothing: antialiased; text-align: left;
}
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0; cursor: pointer; text-align: inherit; }
input, select { font: inherit; color: inherit; }
h2, h3, p { margin: 0; }
a { color: var(--blue); text-decoration: none; }
a:hover { text-decoration: underline; }
svg { display: block; flex-shrink: 0; }
.hidden { display: none !important; }

/* ── launcher ───────────────────────────────────────────────────────── */
.launcher {
  position: fixed; right: 0; top: 50%; transform: translateY(-50%); z-index: 2147483647;
  display: flex; flex-direction: column; align-items: center; gap: 10px;
  width: 46px; padding: 14px 0 16px;
  background: linear-gradient(180deg, #111a27, #0d1117);
  border: 1px solid var(--bg-border); border-right: 0; border-radius: 14px 0 0 14px;
  box-shadow: -8px 8px 28px rgba(0,0,0,.5); cursor: pointer;
  transition: width .15s ease, box-shadow .15s ease;
}
.launcher:hover { width: 54px; box-shadow: -10px 8px 32px rgba(45,126,247,.25); }
.launcher .lbl { writing-mode: vertical-rl; font-size: 11.5px; font-weight: 700; letter-spacing: .08em; color: var(--text); }
.launcher .free { writing-mode: vertical-rl; font-size: 9px; font-weight: 800; letter-spacing: .08em; color: var(--green); }

/* ── stage + panel (16:9) ──────────────────────────────────────────── */
.stage { position: fixed; z-index: 2147483647; opacity: 0; transform: translateY(8px); pointer-events: none; transition: opacity .18s ease, transform .18s ease; }
.stage.open { opacity: 1; transform: none; pointer-events: auto; }
.panel {
  position: absolute; left: 0; top: 0; width: 960px; height: 540px; transform-origin: 0 0;
  display: flex; flex-direction: column; overflow: hidden;
  background: radial-gradient(900px 380px at 12% -10%, rgba(45,126,247,.13), transparent 60%), var(--bg-card);
  border: 1px solid var(--bg-border); border-radius: 20px;
  box-shadow: 0 30px 80px rgba(0,0,0,.6), 0 0 0 1px rgba(45,126,247,.07);
}

/* header */
.top { display: flex; align-items: center; gap: 12px; height: 52px; padding: 0 14px 0 18px; flex-shrink: 0;
  background: rgba(17,24,32,.85); border-bottom: 1px solid var(--bg-border); cursor: grab; user-select: none; }
.top:active { cursor: grabbing; }
.brand { display: flex; align-items: center; gap: 9px; font-weight: 800; font-size: 15px; letter-spacing: -.01em; }
.chip { display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 9px; border-radius: 7px; font-size: 10.5px; font-weight: 800; letter-spacing: .04em; white-space: nowrap; }
.chip.IN { background: rgba(245,166,35,.14); color: var(--amber); }
.chip.US { background: rgba(45,126,247,.14); color: var(--blue); }
.chip.GB { background: rgba(0,208,132,.14); color: var(--green); }
.asin { display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px; border-radius: 8px; font: 600 11px/1 "SFMono-Regular", Consolas, monospace; color: var(--text2); background: var(--bg-elev); border: 1px solid var(--bg-border); cursor: pointer; }
.asin:hover { color: var(--text); border-color: rgba(45,126,247,.5); }
.spacer { flex: 1; }
.tools { display: flex; align-items: center; gap: 2px; }
.ibtn { width: 30px; height: 30px; display: flex; align-items: center; justify-content: center; border-radius: 9px; color: var(--text2); transition: background .15s, color .15s; }
.ibtn:hover { background: var(--bg-hover); color: var(--text); }
.size { min-width: 38px; text-align: center; font-size: 10.5px; font-weight: 700; color: var(--text2); }

/* shell */
.shell { display: grid; grid-template-columns: 236px 1fr; flex: 1; min-height: 0; }
.side { display: flex; flex-direction: column; gap: 12px; padding: 14px; border-right: 1px solid var(--bg-border); background: rgba(8,12,16,.45); min-height: 0; }
.pcard { display: flex; gap: 11px; padding: 10px; border-radius: 14px; background: var(--bg-elev); border: 1px solid var(--bg-border); min-width: 0; }
.thumb { width: 52px; height: 52px; border-radius: 10px; object-fit: contain; background: #fff; flex-shrink: 0; }
.thumb.empty { display: flex; align-items: center; justify-content: center; background: var(--bg-card); color: var(--muted); }
.pinfo { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.ptitle { font-size: 11.5px; font-weight: 600; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.pbrand { font-size: 10.5px; color: var(--text2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.nav { display: flex; flex-direction: column; gap: 3px; }
.navgrp { margin: 6px 6px 3px; font-size: 9.5px; font-weight: 800; letter-spacing: .1em; color: var(--muted); text-transform: uppercase; }
.nitem { display: flex; align-items: center; gap: 10px; height: 34px; padding: 0 10px; border-radius: 11px; color: var(--text2); font-weight: 600; font-size: 12.5px; border: 1px solid transparent; transition: background .15s, color .15s, border-color .15s; }
.nitem:hover { background: var(--bg-hover); color: var(--text); }
.nitem.active { color: var(--text); background: linear-gradient(90deg, rgba(45,126,247,.16), rgba(45,126,247,.05)); border-color: rgba(45,126,247,.35); }
.nitem .ico { color: var(--muted); }
.nitem.active .ico { color: var(--blue); }
.nitem .nl { flex: 1; white-space: nowrap; }
.tag { font-size: 9.5px; font-weight: 800; letter-spacing: .05em; padding: 3px 7px; border-radius: 6px; white-space: nowrap; }
.tag.free { background: rgba(0,208,132,.14); color: var(--green); }
.tag.cr { background: rgba(245,166,35,.13); color: var(--amber); }
.tag.score { font-size: 11px; }
.tag.pro { background: rgba(139,124,246,.16); color: var(--purple); }
.tag.good { background: rgba(0,208,132,.14); color: var(--green); }
.tag.mid { background: rgba(245,166,35,.14); color: var(--amber); }
.tag.bad { background: rgba(239,68,68,.14); color: var(--red); }
.sidefoot { margin-top: auto; display: flex; flex-direction: column; gap: 8px; }
.acct { font-size: 10.5px; color: var(--text2); line-height: 1.45; padding: 0 4px; }
.acct b { color: var(--text); font-weight: 700; }

/* buttons */
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; height: 38px; padding: 0 16px; border-radius: 11px; font-weight: 700; font-size: 12.5px; white-space: nowrap; transition: background .15s, transform .1s, border-color .15s; text-decoration: none !important; }
.btn:active { transform: scale(.98); }
.btn.primary { background: var(--blue); color: #fff; box-shadow: 0 6px 22px rgba(45,126,247,.28); }
.btn.primary:hover { background: #4a8ff8; }
.btn.ghost { background: var(--bg-elev); border: 1px solid var(--bg-border); color: var(--text2); }
.btn.ghost:hover { color: var(--text); border-color: #2a3650; }
.btn.green { background: var(--green); color: #04130c; box-shadow: 0 6px 22px rgba(0,208,132,.22); }
.btn.green:hover { background: #20e29b; }
.btn.block { width: 100%; }
.btn.sm { height: 30px; padding: 0 12px; font-size: 11.5px; border-radius: 9px; }

/* main */
.main { min-width: 0; min-height: 0; overflow-y: auto; padding: 16px 20px 18px; overscroll-behavior: contain; }
.main::-webkit-scrollbar { width: 6px; } .main::-webkit-scrollbar-thumb { background: var(--bg-border); border-radius: 3px; }
.vhead { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.vhead h2 { font-size: 17px; font-weight: 800; letter-spacing: -.015em; }
.vhead .sub { font-size: 11.5px; color: var(--text2); margin-top: 2px; }
.pill { display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px; border-radius: 999px; font-size: 10.5px; font-weight: 700; background: rgba(0,208,132,.1); color: var(--green); border: 1px solid rgba(0,208,132,.25); white-space: nowrap; }
.pill .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--green); box-shadow: 0 0 8px var(--green); }

/* cards */
.grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 10px; }
.card { background: var(--bg-elev); border: 1px solid var(--bg-border); border-radius: 15px; padding: 12px 14px; min-width: 0; transition: border-color .15s, transform .15s; }
.card:hover { border-color: #2a3650; transform: translateY(-1px); }
.s2 { grid-column: span 2; } .s3 { grid-column: span 3; } .s4 { grid-column: span 4; } .s6 { grid-column: span 6; }
.lbl { font-size: 10px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; color: var(--text2); display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.lbl svg { color: var(--muted); }
.big { font-size: 24px; font-weight: 800; letter-spacing: -.02em; line-height: 1.1; display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.mid { font-size: 20px; font-weight: 800; letter-spacing: -.015em; line-height: 1.15; }
.mut { color: var(--text2); font-size: 11.5px; }
.sub { color: var(--text2); font-size: 11.5px; margin-top: 6px; line-height: 1.4; }
.strike { font-size: 13px; font-weight: 500; color: var(--muted); text-decoration: line-through; }
.badge { display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 6px; font-size: 10.5px; font-weight: 800; }
.badge.red { background: rgba(239,68,68,.14); color: var(--red); }
.badge.green { background: rgba(0,208,132,.14); color: var(--green); }
.badge.amber { background: rgba(245,166,35,.14); color: var(--amber); }
.badge.blue { background: rgba(45,126,247,.14); color: var(--blue); }
.badge.gray { background: var(--bg-card); color: var(--text2); border: 1px solid var(--bg-border); }
.stars { color: var(--amber); }
.kv { display: flex; flex-direction: column; gap: 7px; }
.kv .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12px; }
.kv .row > span:first-child { color: var(--text2); }
.kv .row .v { display: flex; align-items: center; justify-content: flex-end; gap: 5px; min-width: 0; font-weight: 700; }
.kv .row .ell { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 150px; }
.tiles { display: grid; grid-template-columns: repeat(5, 1fr); gap: 9px; }
.tile { background: var(--bg-card); border: 1px solid var(--bg-border); border-radius: 11px; padding: 8px 10px; text-align: center; }
.tile b { display: block; font-size: 16px; font-weight: 800; }
.tile i { display: block; font-style: normal; font-size: 9.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--text2); margin-top: 2px; }
.tile.ok b { color: var(--green); } .tile.no b { color: var(--muted); }

/* unlock CTA */
.unlock { display: flex; align-items: center; gap: 16px; background: linear-gradient(110deg, rgba(0,208,132,.14), rgba(45,126,247,.10)); border: 1px solid rgba(0,208,132,.28); }
.unlock:hover { border-color: rgba(0,208,132,.5); }
.unlock .utext { flex: 1; min-width: 0; }
.unlock .utitle { font-weight: 800; font-size: 14px; }
.ulock { width: 38px; height: 38px; border-radius: 12px; display: flex; align-items: center; justify-content: center; background: rgba(0,208,132,.15); color: var(--green); flex-shrink: 0; }

/* health */
.hwrap { display: grid; grid-template-columns: 200px 1fr; gap: 16px; align-items: start; }
.gauge { position: sticky; top: 0; display: flex; flex-direction: column; align-items: center; gap: 10px; text-align: center; padding: 16px 14px; }
.ring { position: relative; width: 150px; height: 150px; }
.ring svg { width: 150px; height: 150px; transform: rotate(-90deg); }
.ring .track { stroke: var(--bg-border); } .ring .arc { transition: stroke-dashoffset 1s cubic-bezier(.2,.8,.2,1); }
.ring .num { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; }
.ring .num b { font-size: 38px; font-weight: 800; letter-spacing: -.03em; line-height: 1; }
.ring .num span { font-size: 10px; color: var(--text2); font-weight: 700; letter-spacing: .08em; }
.verdict { font-size: 15px; font-weight: 800; }
.gauge .btn { height: auto; min-height: 38px; padding: 9px 12px; white-space: normal; line-height: 1.25; text-align: center; }
.checks { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.chk { display: flex; gap: 10px; padding: 11px 12px; background: var(--bg-elev); border: 1px solid var(--bg-border); border-radius: 13px; min-width: 0; }
.chk .si { width: 22px; height: 22px; border-radius: 50%; display: flex; align-items: center; justify-content: center; flex-shrink: 0; margin-top: 1px; }
.chk.pass .si { background: rgba(0,208,132,.15); color: var(--green); }
.chk.warn .si { background: rgba(245,166,35,.15); color: var(--amber); }
.chk.fail .si { background: rgba(239,68,68,.15); color: var(--red); }
.chk .ct { min-width: 0; flex: 1; }
.chk .ch { display: flex; justify-content: space-between; gap: 8px; font-weight: 700; font-size: 12px; }
.chk .ch em { font-style: normal; font-size: 10.5px; color: var(--text2); font-weight: 700; white-space: nowrap; }
.chk .cd { font-size: 11px; color: var(--text2); margin-top: 2px; }
.chk .tip { font-size: 10.5px; color: var(--amber); margin-top: 4px; line-height: 1.4; }
.fine { font-size: 10.5px; color: var(--muted); line-height: 1.5; }

/* calculator */
.cwrap { display: grid; grid-template-columns: 1fr 318px; gap: 16px; align-items: start; }
.fields { display: grid; grid-template-columns: 1fr 1fr; gap: 9px 12px; }
.field label { display: block; font-size: 10.5px; font-weight: 700; color: var(--text2); margin-bottom: 5px; }
.inp { position: relative; }
.inp input { width: 100%; height: 36px; padding: 0 11px 0 28px; border-radius: 10px; background: var(--bg-card); border: 1px solid var(--bg-border); font-weight: 700; font-size: 13px; outline: none; transition: border-color .15s, box-shadow .15s; }
.inp input:focus { border-color: var(--blue); box-shadow: 0 0 0 3px rgba(45,126,247,.15); }
.inp .u { position: absolute; left: 11px; top: 50%; transform: translateY(-50%); font-size: 12px; font-weight: 700; color: var(--muted); pointer-events: none; }
.inp.pct input { padding-left: 11px; padding-right: 26px; } .inp.pct .u { left: auto; right: 11px; }
.inp input::-webkit-outer-spin-button, .inp input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.inp input[type=number] { -moz-appearance: textfield; }
.chips { display: flex; gap: 5px; margin-top: 6px; }
.chips button { height: 22px; padding: 0 8px; border-radius: 7px; font-size: 10.5px; font-weight: 700; color: var(--text2); background: var(--bg-card); border: 1px solid var(--bg-border); }
.chips button:hover { color: var(--text); border-color: var(--blue); }
.result { display: flex; flex-direction: column; gap: 10px; position: sticky; top: 0; }
.profit { padding: 16px; border-radius: 15px; border: 1px solid var(--bg-border); background: var(--bg-elev); text-align: center; }
.profit.pos { background: linear-gradient(160deg, rgba(0,208,132,.16), rgba(0,208,132,.03)); border-color: rgba(0,208,132,.35); }
.profit.neg { background: linear-gradient(160deg, rgba(239,68,68,.16), rgba(239,68,68,.03)); border-color: rgba(239,68,68,.35); }
.profit .v { font-size: 32px; font-weight: 800; letter-spacing: -.03em; margin: 4px 0 2px; }
.profit.pos .v { color: var(--green); } .profit.neg .v { color: var(--red); }
.mini3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
.mini3 .tile b { font-size: 14px; }
.bar { display: flex; height: 12px; border-radius: 7px; overflow: hidden; background: var(--bg-border); }
.bar span { display: block; height: 100%; }
.legend { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 10px; margin-top: 9px; }
.legend div { display: flex; align-items: center; gap: 6px; font-size: 10.5px; color: var(--text2); min-width: 0; }
.legend i { width: 8px; height: 8px; border-radius: 3px; flex-shrink: 0; }
.legend b { color: var(--text); margin-left: auto; font-weight: 700; }
.note { display: flex; gap: 9px; padding: 10px 12px; border-radius: 12px; background: rgba(45,126,247,.07); border: 1px solid rgba(45,126,247,.2); font-size: 11px; color: var(--text2); line-height: 1.5; }
.note svg { color: var(--blue); margin-top: 1px; }

/* paid views */
.center { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 10px; padding: 26px 20px; }
.hero { text-align: center; padding: 20px 16px; border-radius: 16px; background: linear-gradient(135deg, rgba(0,208,132,.14), rgba(45,126,247,.07)); border: 1px solid rgba(0,208,132,.26); }
.hero .v { font-size: 38px; font-weight: 800; color: var(--green); letter-spacing: -.03em; margin: 6px 0 4px; }
.incl { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 18px; text-align: left; margin: 6px 0 8px; font-size: 12px; color: var(--text2); }
.incl div { display: flex; gap: 8px; align-items: flex-start; } .incl svg { color: var(--green); margin-top: 1px; }
.spin { width: 26px; height: 26px; border: 3px solid var(--bg-border); border-top-color: var(--blue); border-radius: 50%; animation: sp .8s linear infinite; }
.spin.sm { width: 14px; height: 14px; border-width: 2px; }
@keyframes sp { to { transform: rotate(360deg); } }
.err { font-size: 12px; color: var(--text2); line-height: 1.6; }
.tabs { display: flex; gap: 6px; align-items: center; margin-bottom: 12px; }
.tab { height: 28px; padding: 0 12px; border-radius: 999px; font-size: 11.5px; font-weight: 700; color: var(--text2); background: var(--bg-card); border: 1px solid var(--bg-border); }
.tab:hover { color: var(--text); } .tab.on { background: rgba(245,166,35,.14); border-color: rgba(245,166,35,.4); color: var(--amber); }
.tabs .r { margin-left: auto; display: flex; gap: 5px; }
.chart { padding: 12px 14px 8px; background: var(--bg-card); border: 1px solid var(--bg-border); border-radius: 14px; }
.chart svg { width: 100%; height: 170px; }
.kwlist { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.kw { padding: 11px 13px; background: var(--bg-elev); border: 1px solid var(--bg-border); border-radius: 12px; min-width: 0; }
.kw .t { font-weight: 700; font-size: 12.5px; margin-bottom: 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kw .m { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 10.5px; }
.kw .vol { color: var(--blue); font-weight: 800; }
.kw .vb { height: 4px; border-radius: 3px; background: var(--bg-border); margin-top: 8px; overflow: hidden; } .kw .vb span { display: block; height: 100%; background: linear-gradient(90deg, var(--blue), var(--purple)); }
.comp-low { background: rgba(0,208,132,.14); color: var(--green); } .comp-medium { background: rgba(245,166,35,.14); color: var(--amber); } .comp-high { background: rgba(239,68,68,.14); color: var(--red); }
.confirm { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: center; font-size: 12px; color: var(--text2); }
.chiprow { display: flex; flex-wrap: wrap; gap: 6px; }
.toast { position: absolute; left: 50%; top: 62px; transform: translate(-50%, -6px); padding: 9px 16px; border-radius: 11px; background: var(--bg-elev); border: 1px solid var(--bg-border); font-size: 12px; font-weight: 700; box-shadow: 0 10px 28px rgba(0,0,0,.5); opacity: 0; transition: opacity .2s, transform .2s; z-index: 5; pointer-events: none; }
.toast.in { opacity: 1; transform: translate(-50%, 0); }
.fade { animation: fi .22s ease both; } @keyframes fi { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .fade, .ring .arc, .stage, .launcher { animation: none !important; transition: none !important; } }

.alertbar { display: flex; align-items: center; gap: 10px; padding: 9px 12px; margin-bottom: 10px; border-radius: 12px; background: rgba(245,166,35,.10); border: 1px solid rgba(245,166,35,.35); color: var(--text2); font-size: 12px; line-height: 1.4; }
.alertbar > span { color: var(--amber); flex-shrink: 0; display: flex; }
.alertbar > div { flex: 1; min-width: 0; }
.alertbar b { color: var(--text); }
.btn.amber { background: var(--amber); color: #1a1100; }
.btn.sm { height: 30px; padding: 0 12px; font-size: 11.5px; flex-shrink: 0; }
.attack { background: linear-gradient(140deg, rgba(139,124,246,.12), rgba(45,126,247,.06)); border: 1px solid rgba(139,124,246,.3); border-radius: 16px; padding: 16px; }
.ahead { font-size: 15px; margin-bottom: 12px; color: var(--text); }
.ahead b { color: var(--amber); }
.gaps { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.gap { display: flex; gap: 10px; padding: 10px 12px; background: var(--bg-elev); border: 1px solid var(--bg-border); border-radius: 12px; min-width: 0; font-size: 12.5px; }
.gap b { font-weight: 700; }
.gap .cd { color: var(--muted); font-size: 11.5px; margin-top: 2px; }
.gap .gi { width: 20px; height: 20px; border-radius: 50%; background: rgba(239,68,68,.15); color: var(--red); display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
.gap .gi.lk { background: rgba(139,124,246,.18); color: var(--purple); }
.gap.ph { filter: blur(5px); opacity: .75; user-select: none; pointer-events: none; }
.gap.ph .bar { height: 10px; border-radius: 6px; background: var(--muted); opacity: .55; margin: 5px 0; }
.gap.locked { border-style: dashed; border-color: rgba(139,124,246,.4); }
.apitch { display: flex; align-items: center; gap: 16px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--bg-border); font-size: 12.5px; }
.apitch > div { flex: 1; min-width: 0; }
.apitch .cd { color: var(--text2); font-size: 11.5px; margin-top: 3px; }
.esttag { white-space: nowrap; font-style: normal; font-size: 9px; font-weight: 800; letter-spacing: .04em; text-transform: uppercase; color: var(--amber); background: rgba(245,166,35,.13); padding: 1px 6px; border-radius: 5px; margin-left: 6px; }
@keyframes flashres { 0% { box-shadow: 0 0 0 0 rgba(0,208,132,.55); } 100% { box-shadow: 0 0 0 14px rgba(0,208,132,0); } }
#calcres.flash .profit { animation: flashres .7s ease-out; }
.note a { color: var(--blue); text-decoration: none; font-weight: 700; }
.twin { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.twin .hero { padding: 16px 12px; }
.twin .hero .v { font-size: 26px; }
.hero.amz { background: linear-gradient(135deg, rgba(245,166,35,.12), rgba(245,166,35,.03)); border-color: rgba(245,166,35,.35); }
.hero.amz .v { color: var(--amber); }
.note.why { margin-top: 12px; background: rgba(45,126,247,.07); border-color: rgba(45,126,247,.3); }
`;
/**
 * content-script.js  -  Sellsi extension panel
 * ---------------------------------------------------------------------------
 * FREE (no account, no credits, read straight off the Amazon page you are on):
 *   Overview        price, MRP, discount, rating, "bought last month", BSR, buy box, listing assets
 *   Listing Health  0-100 score with a checklist and tips
 *   Profit Calculator  simple margin maths for India, USA and UK
 *
 * PAID, same credit costs as before, always behind an explicit click:
 *   Sales & Revenue  3 credits   (STOMA_FETCH_PRODUCT)
 *   Keywords         4 credits   (STOMA_FETCH_KEYWORDS)
 *   Track product    8 credits   (STOMA_TRACK_COMPETITOR); reading history of an already-tracked ASIN is free
 *
 * The panel lives in a shadow root, so Amazon's CSS cannot break it. It is laid
 * out at 960 x 540 (16:9) and scaled with a transform. Requires sellsi-core.js
 * and sellsi-styles.js (loaded first by manifest.json).
 */
(function () {
  "use strict";
  var C = SellsiCore, esc = C.fmt.esc, money = C.fmt.money, intf = C.fmt.int, compact = C.fmt.compact;

  var DASH = "https://sellsi.site";
  var COST = { product: 3, keywords: 4, track: 8 }; // keep in sync with config/constants.py CreditCost
  var CACHE_TTL_MS = 15 * 60 * 1000;
  var SIZES = [0.8, 0.9, 1, 1.12, 1.25];
  var W = 960, H = 540;

  // ── icons ────────────────────────────────────────────────────────────────
  function svg(inner, s, extra) {
    return '<svg width="' + (s || 16) + '" height="' + (s || 16) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (extra || 2) + '" stroke-linecap="round" stroke-linejoin="round">' + inner + "</svg>";
  }
  var I = {
    logo: function (s) { return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 128 128" style="border-radius:22%;display:block"><rect width="128" height="128" fill="#1a6ef5"/><g fill="#fff"><rect x="36" y="32" width="11" height="66" rx="5.5"/><rect x="36" y="87" width="63" height="11" rx="5.5"/><rect x="50" y="68" width="10" height="26" rx="5"/><rect x="63" y="38" width="10" height="56" rx="5"/><rect x="76" y="54" width="10" height="40" rx="5"/></g></svg>'; },
    layout: function (s) { return svg('<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>', s); },
    shield: function (s) { return svg('<path d="M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>', s); },
    calc: function (s) { return svg('<rect x="4" y="2" width="16" height="20" rx="2.5"/><path d="M8 6h8"/><path d="M8 11h.01M12 11h.01M16 11h.01M8 15h.01M12 15h.01M16 15h.01M8 18.5h.01M12 18.5h.01"/>', s); },
    bars: function (s) { return svg('<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/>', s); },
    trend: function (s) { return svg('<polyline points="3 17 9 11 13 15 21 6"/><polyline points="15 6 21 6 21 12"/>', s); },
    key: function (s) { return svg('<circle cx="7.5" cy="15.5" r="5.5"/><path d="M21 2l-9.6 9.6"/><path d="M15.5 7.5L18 10"/>', s); },
    lock: function (s) { return svg('<rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 018 0v3"/>', s); },
    ext: function (s) { return svg('<path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><path d="M15 3h6v6"/><path d="M10 14L21 3"/>', s || 12, 2.2); },
    copy: function (s) { return svg('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>', s || 12); },
    minus: function (s) { return svg('<path d="M5 12h14"/>', s || 14, 2.4); },
    plus: function (s) { return svg('<path d="M12 5v14M5 12h14"/>', s || 14, 2.4); },
    min: function (s) { return svg('<path d="M5 19h14"/>', s || 14, 2.4); },
    close: function (s) { return svg('<path d="M6 6l12 12M6 18L18 6"/>', s || 14, 2.4); },
    check: function (s) { return svg('<path d="M5 12.5l4.5 4.5L19 7"/>', s || 13, 3); },
    warn: function (s) { return svg('<path d="M12 8v5"/><path d="M12 16.5h.01"/>', s || 13, 3); },
    x: function (s) { return svg('<path d="M7 7l10 10M17 7L7 17"/>', s || 12, 3); },
    star: function (s) { return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l3.1 6.3 6.9 1-5 4.9L18.2 21 12 17.8 5.8 21 7 14.2 2 9.3l6.9-1L12 2z"/></svg>'; },
    info: function (s) { return svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>', s || 15); },
    box: function (s) { return svg('<path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>', s || 20); },
    tag: function (s) { return svg('<path d="M3 12V4h8l10 10-8 8L3 12z"/><path d="M7.5 8h.01"/>', s || 13); },
    bolt: function (s) { return svg('<path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/>', s || 14); },
    store: function (s) { return svg('<path d="M3 9l1.5-5h15L21 9"/><path d="M4 9v11h16V9"/><path d="M9 20v-6h6v6"/>', s || 13); },
    cal: function (s) { return svg('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/>', s || 13); },
  };

  // ── state ────────────────────────────────────────────────────────────────
  var S = {
    market: null, asin: null, tab: "overview", open: false, closed: false,
    listing: null, health: null, sizeIdx: 2, pos: null,
    calc: { price: null, cost: "", shipping: "", fee: "", ads: "", other: "", refPct: null, taxPct: null, returnPct: 3, units: null, touchedPrice: false, touchedUnits: false, autoDone: false, est: {} },
    paid: { status: "idle", data: null, err: null }, trend: { status: "idle", data: null, metric: "price", range: 7, err: null, confirm: false, tracking: false },
    kw: { status: "idle", data: null, err: null }, session: { signedIn: false, email: null },
  };
  var host, shadow, el = {}, loadingTimer = null, trendReq = 0, toastTimer = null;

  // ── helpers ──────────────────────────────────────────────────────────────
  function $(sel, root) { return (root || shadow).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || shadow).querySelectorAll(sel)); }
  function timeAgo(d) {
    if (!d) return null; var t = new Date(d).getTime(); if (isNaN(t)) return null;
    var m = Math.floor((Date.now() - t) / 60000);
    if (m < 1) return "just now"; if (m < 60) return m + "m ago"; var h = Math.floor(m / 60);
    return h < 24 ? h + "h ago" : Math.floor(h / 24) + "d ago";
  }
  function sendMsg(payload) {
    return new Promise(function (resolve) {
      if (!chrome.runtime || !chrome.runtime.id) return resolve({ ok: false, error: "context_invalidated" });
      try {
        chrome.runtime.sendMessage(payload, function (r) {
          if (chrome.runtime.lastError) resolve({ ok: false, error: "context_invalidated" });
          else if (!r) resolve({ ok: false, error: "network" });
          else resolve(r);
        });
      } catch (e) { resolve({ ok: false, error: "context_invalidated" }); }
    });
  }
  function isNetFail(r) { return r && !r.ok && ((!r.status && r.error && r.error !== "not_logged_in" && r.error !== "context_invalidated") || r.status === 502 || r.status === 503 || r.status === 504); }
  function waitOnline() {
    return new Promise(function (resolve) {
      if (navigator.onLine !== false) return resolve();
      var done = function () { window.removeEventListener("online", done); resolve(); };
      window.addEventListener("online", done); setTimeout(done, 20000);
    });
  }
  // Retries only failures that never reached the app (no HTTP answer, or a 502/503/504 from a sleeping server).
  function callApi(payload) {
    var paid = payload.type !== "STOMA_FETCH_COMPETITOR";
    return new Promise(function (resolve) {
      var n = 0;
      (function go() {
        sendMsg(payload).then(function (r) {
          if (isNetFail(r) && !(paid && r.status) && n < 3) { n++; waitOnline().then(function () { setTimeout(go, n === 1 ? 1500 : 4000); }); }
          else resolve(r);
        });
      })();
    });
  }
  // Real credit balance before and after each paid call, read from your account. Nothing is assumed.
  function getBalance() { return sendMsg({ type: "STOMA_FETCH_BALANCE", marketplace: S.market.code }).then(function (r) { return r && r.ok && typeof r.credits === "number" ? r.credits : null; }); }
  function creditLine(cost, cached) {
    var cr = S.credit;
    if (cached) return "Cached for 15 minutes, so no new charge.";
    if (!cr || cr.before == null || cr.after == null) return "Check your balance in the Sellsi toolbar icon.";
    var d = cr.before - cr.after;
    return d > 0 ? "Credits: " + cr.before.toLocaleString() + " → " + cr.after.toLocaleString() + " (−" + d.toLocaleString() + ")." : "Credits: " + cr.after.toLocaleString() + ". No credits were deducted for this lookup.";
  }
  function paidCall(payload) {
    return getBalance().then(function (b0) {
      return callApi(payload).then(function (res) {
        if (!res.ok) { S.credit = null; return res; }
        return getBalance().then(function (b1) { S.credit = { before: b0, after: b1 }; S.balance = b1; if (b1 != null) renderSide(); return res; });
      });
    });
  }
  function cacheGet(key) {
    return chrome.storage.session.get(key).then(function (s) { var e = s[key]; return e && Date.now() - e.ts < CACHE_TTL_MS ? e.data : null; }).catch(function () { return null; });
  }
  function cacheSet(key, data) { try { chrome.storage.session.set((function () { var o = {}; o[key] = { data: data, ts: Date.now() }; return o; })()); } catch (e) {} }
  function loadSession() {
    return chrome.storage.local.get(["stoma_access_token", "stoma_user"]).then(function (s) {
      S.session = { signedIn: !!s.stoma_access_token, email: s.stoma_user && s.stoma_user.email || null };
    }).catch(function () {});
  }
  function toast(msg) {
    var t = $(".toast"); if (!t) return;
    t.textContent = msg; t.classList.add("in");
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove("in"); }, 1700);
  }
  function pageImage() {
    var i = document.querySelector("#landingImage, #imgBlkFront, #main-image-container img, #imageBlock img");
    return i ? (i.currentSrc || i.src || null) : null;
  }
  function open_(url) { window.open(url, "_blank", "noopener"); }

  // ── scaffold ─────────────────────────────────────────────────────────────
  var NAV = [
    { id: "overview", label: "Overview", icon: "layout" },
    { id: "health", label: "Listing Health", icon: "shield", tag: "score" },
    { id: "calc", label: "Profit Calculator", icon: "calc" },
    { group: "Sellsi data" },
    { id: "revenue", label: "Sales & Revenue", icon: "bars" },
    { id: "trend", label: "Price & BSR Trend", icon: "trend" },
    { id: "keywords", label: "Keywords", icon: "key" },
    { id: "attack", label: "Attack Plan", icon: "bolt" },
  ];

  function build(market) {
    host = document.createElement("div");
    host.id = "sellsi-host";
    shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML =
      '<style>' + SELLSI_CSS + '</style>' +
      '<div class="root">' +
        '<button class="launcher" id="launcher" type="button" title="Open Sellsi">' + I.logo(24) + '<span class="lbl">Sellsi</span><span class="free">FREE TOOLS</span></button>' +
        '<div class="stage" id="stage"><div class="panel" id="panel">' +
          '<div class="top" id="drag">' +
            '<div class="brand">' + I.logo(24) + 'Sellsi</div>' +
            '<span class="chip ' + market.code + '">' + market.code + ' · ' + esc(market.domain) + '</span>' +
            '<span class="asin" id="copyasin" title="Copy ASIN">' + esc(S.asin) + I.copy(11) + '</span>' +
            '<span class="spacer"></span>' +
            '<div class="tools">' +
              '<button class="ibtn" id="zout" title="Smaller" type="button">' + I.minus() + '</button><span class="size" id="sizeLbl">100%</span>' +
              '<button class="ibtn" id="zin" title="Larger" type="button">' + I.plus() + '</button>' +
              '<button class="ibtn" id="minb" title="Minimize" type="button">' + I.min() + '</button>' +
              '<button class="ibtn" id="closeb" title="Close for this page" type="button">' + I.close() + '</button>' +
            '</div>' +
          '</div>' +
          '<div class="shell">' +
            '<aside class="side"><div class="pcard" id="pcard"></div><nav class="nav" id="nav"></nav><div class="sidefoot" id="sidefoot"></div></aside>' +
            '<main class="main" id="main"></main>' +
          '</div>' +
          '<div class="toast"></div>' +
        '</div></div>' +
      '</div>';
    document.documentElement.appendChild(host);
    el.launcher = $("#launcher"); el.stage = $("#stage"); el.panel = $("#panel"); el.main = $("#main");

    el.launcher.addEventListener("click", openPanel);
    $("#minb").addEventListener("click", closePanel);
    $("#closeb").addEventListener("click", function () { host.remove(); host = null; S.closed = true; });
    $("#zin").addEventListener("click", function () { S.sizeIdx = Math.min(SIZES.length - 1, S.sizeIdx + 1); layout(); });
    $("#zout").addEventListener("click", function () { S.sizeIdx = Math.max(0, S.sizeIdx - 1); layout(); });
    $("#copyasin").addEventListener("click", function () { navigator.clipboard.writeText(S.asin).then(function () { toast("ASIN copied"); }); });
    drag($("#drag"));
    window.addEventListener("resize", layout);
    renderNav(); renderSide();
  }

  function layout() {
    if (!el.stage) return;
    var vw = window.innerWidth, vh = window.innerHeight;
    var fit = Math.min((vw - 24) / W, (vh - 24) / H);
    var k = Math.max(0.5, Math.min(SIZES[S.sizeIdx], fit));
    var w = W * k, h = H * k;
    el.panel.style.transform = "scale(" + k + ")";
    el.stage.style.width = w + "px"; el.stage.style.height = h + "px";
    var p = S.pos || { left: vw - w - 20, top: (vh - h) / 2 };
    p.left = Math.max(8, Math.min(vw - w - 8, p.left)); p.top = Math.max(8, Math.min(vh - h - 8, p.top));
    el.stage.style.left = p.left + "px"; el.stage.style.top = p.top + "px";
    if (S.pos) S.pos = p;
    var lbl = $("#sizeLbl"); if (lbl) lbl.textContent = Math.round(k * 100) + "%";
  }

  function drag(handle) {
    var on = false, sx = 0, sy = 0, sl = 0, st = 0;
    handle.addEventListener("mousedown", function (e) {
      if (e.target.closest("button, .asin")) return;
      var r = el.stage.getBoundingClientRect();
      on = true; sx = e.clientX; sy = e.clientY; sl = r.left; st = r.top; e.preventDefault();
      document.addEventListener("mousemove", move); document.addEventListener("mouseup", up);
    });
    function move(e) { if (!on) return; S.pos = { left: sl + e.clientX - sx, top: st + e.clientY - sy }; layout(); }
    function up() { on = false; document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up); }
  }

  function openPanel() {
    S.open = true; el.launcher.classList.add("hidden"); layout();
    requestAnimationFrame(function () { el.stage.classList.add("open"); });
    loadSession().then(function () { rescan(); renderSide(); renderTab(); if (S.session.signedIn && S.balance == null) getBalance().then(function (b) { S.balance = b; renderSide(); }); });
    if (S.paid.status === "idle") cacheGet(S.market.code + ":" + S.asin).then(function (c) { if (c && S.paid.status === "idle") { S.paid = { status: "ready", data: c, err: null, cached: true }; if (S.tab === "revenue" || S.tab === "overview") renderTab(); } });
  }
  function closePanel() { S.open = false; el.stage.classList.remove("open"); el.launcher.classList.remove("hidden"); }

  // ── page scan ────────────────────────────────────────────────────────────
  function rescan() {
    try { S.listing = C.scrapeListing(document); } catch (e) { S.listing = C.scrapeListing(document.implementation.createHTMLDocument("")); }
    S.listing.image = pageImage();
    S.health = C.healthScore(S.listing, S.market);
    if (!S.calc.autoDone) { if (!S.calc.touchedPrice) S.calc.price = S.listing.refPrice || S.listing.price; if (!S.calc.touchedUnits && S.listing.boughtPastMonth) S.calc.units = S.listing.boughtPastMonth; }
    renderSide();
  }

  // ── sidebar ──────────────────────────────────────────────────────────────
  function renderNav() {
    var h = "";
    NAV.forEach(function (n) {
      if (n.group) { h += '<div class="navgrp">' + esc(n.group) + "</div>"; return; }
      var tag;
      if (n.tag === "score") {
        var sc = S.health ? S.health.score : null;
        tag = sc === null ? '<span class="tag free">FREE</span>' : '<span class="tag score ' + (sc >= 70 ? "good" : sc >= 50 ? "mid" : "bad") + '">' + sc + "</span>";
      } else tag = '<span class="tag ' + (n.tag === "FREE" ? "free" : n.tag === "PRO" ? "pro" : "cr") + '">' + esc(n.tag) + "</span>";
      h += '<button class="nitem' + (S.tab === n.id ? " active" : "") + '" data-tab="' + n.id + '" type="button"><span class="ico">' + I[n.icon](16) + '</span><span class="nl">' + esc(n.label) + "</span>" + tag + "</button>";
    });
    var nav = $("#nav"); nav.innerHTML = h;
    $$(".nitem", nav).forEach(function (b) { b.addEventListener("click", function () { setTab(b.dataset.tab); }); });
  }
  function renderSide() {
    if (!shadow) return;
    var L = S.listing;
    var img = L && L.image;
    $("#pcard").innerHTML =
      (img ? '<img class="thumb" src="' + esc(img) + '" alt="">' : '<div class="thumb empty">' + I.box(20) + "</div>") +
      '<div class="pinfo"><div class="ptitle">' + esc(L && L.title ? L.title : "Reading this listing…") + '</div><div class="pbrand">' + esc((L && L.brand) || "") + "</div></div>";
    renderNav();
    var f = $("#sidefoot");
    f.innerHTML = S.session.signedIn
      ? '<div class="acct">Signed in as <b>' + esc(S.session.email || "your account") + '</b><br>' + (S.balance != null ? "Balance: <b>" + S.balance.toLocaleString() + " credits</b><br>" : "") + '</div>' +
        '<button class="btn ghost block" id="dashbtn" type="button">Open Sellsi ' + I.ext() + "</button>"
      : '<div class="acct"><b>Create a free account</b> to see this listing\'s data.</div>' +
        '<button class="btn primary block" id="signbtn" type="button">Create free account</button>';
    var d = $("#dashbtn"); if (d) d.addEventListener("click", function () { open_(DASH); });
    var s = $("#signbtn"); if (s) s.addEventListener("click", function () { open_(DASH + "/signup"); });
  }

  function setTab(t) {
    S.tab = t; renderNav(); renderTab(); el.main.scrollTop = 0;
  }
  function renderTab() {
    if (!shadow) return;
    if (S.tab === "overview" || S.tab === "health" || S.tab === "calc") rescan();
    if (!S.session.signedIn) {
      el.main.innerHTML = '<div class="fade">' + vhead("Sellsi", "Sign up to continue") + stateCard(I.lock(18), "Create a free account to see this listing's data",
        "Sign up free to see sales, rank, ratings, colour share and your listing score.",
        '<button class="btn primary" data-open="' + DASH + '/signup" type="button">Create free account</button><div class="fine" style="margin-top:8px">Already have one? Sign in from the Sellsi toolbar icon, then reload this page.</div>') + "</div>";
      bindCommon(null, null);
      return;
    }
    var views = { attack: viewAttack, overview: viewOverview, health: viewHealth, calc: viewCalc, revenue: viewRevenue, trend: viewTrend, keywords: viewKeywords };
    el.main.innerHTML = '<div class="fade">' + views[S.tab]() + "</div>";
    var binders = { attack: bindAttack, overview: bindOverview, health: bindHealth, calc: bindCalc, revenue: bindRevenue, trend: bindTrend, keywords: bindKeywords };
    binders[S.tab]();
  }

  // ── view: overview ───────────────────────────────────────────────────────
  function vhead(title, sub, pill) {
    return '<div class="vhead"><div><h2>' + esc(title) + '</h2><div class="sub">' + sub + "</div></div>" + (pill ? '<span class="pill"><span class="dot"></span>' + pill + "</span>" : "") + "</div>";
  }
  // ONE sales number: Amazon's own "bought in past month" figure from this page. It is a rounded-down floor
  // (2K+ means 2,000 or more), so it is shown with a "+" and can never disagree with the page itself.
  function salesFigure() {
    var m = S.market, E = C.estimateSales(S.listing || {}, m);
    if (!E) return null;
    var cur = m.currency, price = E.price;
    return { units: E.low, unitsTxt: intf(E.low, m) + "+", perDay: Math.round(E.low / 30), revTxt: price ? cur + compact(E.low * price, m) + "+" : null,
      revDayTxt: price ? cur + compact(E.low * price / 30, m) + "+" : null, label: S.listing.boughtLabel };
  }
  function viewOverview() {
    var L = S.listing, m = S.market;
    var priceBadges = "";
    if (L.badges.length) priceBadges += L.badges.map(function (b) { return '<span class="badge amber">' + esc(b) + "</span>"; }).join(" ") + " ";
    if (L.coupon) priceBadges += '<span class="badge green">' + esc(L.coupon) + "</span> ";
    if (L.deal) priceBadges += '<span class="badge blue">Deal</span>';
    var side = sellerCard(L, m);
    var since = L.listedSince ? new Date(L.listedSince) : null;
    var years = since ? ((Date.now() - since.getTime()) / 31557600000) : null;
    var sinceTxt = since ? since.toLocaleDateString(m.locale, { month: "short", year: "numeric" }) + (years >= 1 ? " · " + years.toFixed(1) + " yrs" : years !== null ? " · " + Math.max(1, Math.round(years * 12)) + " mo" : "") : null;

    var paidCard = "";
    var lowBar = (S.health && S.health.score < 70) ? '<div class="alertbar"><span>' + I.warn(13) + '</span><div><b>Listing health is ' + S.health.score + '/100.</b> This listing is leaving sales on the table.</div><button class="btn amber sm" data-go="health" type="button">See fixes</button></div>' : "";

    return vhead("Overview", "What this listing shows right now · " + esc(m.label), "Read live from this page") + lowBar +
      '<div class="grid">' +
        '<div class="card s2"><div class="lbl">' + I.tag() + 'Price</div><div class="big">' + (L.refPrice ? money(L.refPrice, m) : '<span class="mut" style="font-size:15px">Not shown</span>') + (L.price && L.listPrice ? ' <span class="strike">' + money(L.listPrice, m) + "</span>" : "") + (L.price && L.discountPct ? ' <span class="badge red">-' + L.discountPct + "%</span>" : "") + "</div>" + (L.priceSource === "option" ? '<div class="sub">Selected option</div>' : "") + (priceBadges ? '<div class="sub">' + priceBadges + "</div>" : "") + "</div>" +
        '<div class="card s2"><div class="lbl">' + I.star(11) + 'Rating</div><div class="big"><span class="stars">★</span>' + (L.rating !== null ? L.rating.toFixed(1) : "—") + '</div><div class="sub">' + (L.reviewCount !== null ? intf(L.reviewCount, m) + " ratings" : "No ratings yet") + "</div></div>" +
        '<div class="card s2"><div class="lbl">' + I.bolt(12) + 'Bought last month</div><div class="big">' + (L.boughtLabel ? esc(L.boughtLabel) : "—") + '</div><div class="sub">' + (L.boughtLabel ? "Amazon\'s own figure, shown on the page" : "Amazon doesn\'t show this for this listing") + "</div></div>" +
        '<div class="card ' + (side ? "s3" : "s6") + '"><div class="lbl">' + I.trend(12) + 'Best Sellers Rank</div><div class="big">' + (L.bsr ? "#" + intf(L.bsr, m) : "—") + '</div><div class="sub">' + (L.bsrCategory ? "in " + esc(L.bsrCategory) : "Rank not shown on this page") + "</div>" +
          '<div class="chiprow" style="margin-top:9px">' + (L.subRank ? '<span class="badge blue">#' + intf(L.subRank, m) + " in " + esc(L.subCategory) + "</span>" : "") + (sinceTxt ? '<span class="badge gray">' + I.cal(11) + "&nbsp;" + esc(sinceTxt) + "</span>" : "") + "</div></div>" +
        side +
        '<div class="card s6"><div class="lbl">' + I.layout(12) + 'Listing assets</div><div class="tiles">' +
          tile(L.imageCount || 0, "Images", L.imageCount >= 7) + tile(L.hasVideo ? "Yes" : "No", "Video", L.hasVideo) + tile((L.bullets || []).length, "Bullets", (L.bullets || []).length >= 5) +
          tile(L.hasAplus ? "Yes" : "No", "A+ content", L.hasAplus) + tile((L.variants || []).length || "None", "Options", (L.variants || []).length > 0) +
        "</div></div>" +
        paidCard +
      "</div>";
  }
  // Only real values from this page. If a row has no data it is not drawn; if the whole card is empty it is not drawn.
  function sellerCard(L, m) {
    var rows = [];
    if (L.soldBy) rows.push('<div class="row"><span>Sold by</span><span class="v"><span class="ell">' + esc(L.soldBy) + "</span></span></div>");
    if (L.shipsFrom && L.shipsFrom !== L.soldBy) rows.push('<div class="row"><span>Ships from</span><span class="v"><span class="ell">' + esc(L.shipsFrom) + "</span></span></div>");
    if (L.fulfilment && L.fulfilment !== "Unknown") rows.push('<div class="row"><span>Fulfilment</span><span class="v"><span class="badge ' + (L.fulfilment === "Merchant" ? "gray" : "green") + '">' + esc(L.fulfilment) + "</span>" + (L.prime ? '<span class="badge blue">Prime</span>' : "") + "</span></div>");
    if (L.returns) rows.push('<div class="row"><span>Returns</span><span class="v"><span class="ell">' + esc(L.returns) + "</span></span></div>");
    if (L.packaging) rows.push('<div class="row"><span>Packaging</span><span class="v"><span class="ell">' + esc(L.packaging) + "</span></span></div>");
    if (rows.length) return '<div class="card s3"><div class="lbl">' + I.store(12) + 'Seller &amp; delivery</div><div class="kv">' + rows.join("") + "</div></div>";
    var o = L.optionPrices;
    var spread = o ? Math.round((o.max / o.min - 1) * 100) : 0;
    if (o && spread >= 3) {
      return '<div class="card s3"><div class="lbl">' + I.tag(12) + 'Price across options</div><div class="big" style="font-size:22px">' + money(o.min, m) + " – " + money(o.max, m) + '</div><div class="sub">' + o.count + " options priced, " + spread + "% apart</div>" +
        '<div class="chiprow" style="margin-top:8px"><span class="badge green">Lowest: ' + esc(o.cheapest) + "</span>" + (o.onSale ? '<span class="badge amber">' + o.onSale + " on discount</span>" : "") + "</div></div>";
    }
    return "";
  }
  function tile(v, label, ok) { return '<div class="tile ' + (ok ? "ok" : "no") + '"><b>' + esc(v) + "</b><i>" + esc(label) + "</i></div>"; }
  function bindOverview() { $$("[data-go]").forEach(function (b) { b.addEventListener("click", function () { setTab(b.dataset.go); }); }); }

  // ── view: listing health ─────────────────────────────────────────────────
  function viewHealth() {
    var Hh = S.health, col = Hh.score >= 70 ? "var(--green)" : Hh.score >= 50 ? "var(--amber)" : "var(--red)";
    var R = 64, CIRC = 2 * Math.PI * R;
    var order = ["fail", "warn", "pass"];
    var checks = Hh.checks.slice().sort(function (a, b) { return order.indexOf(a.status) - order.indexOf(b.status); });
    return vhead("Listing Health", "How convincing this listing is to a shopper", "") + healthAlert(Hh) +
      '<div class="hwrap">' +
        '<div class="card gauge"><div class="ring"><svg viewBox="0 0 150 150"><circle class="track" cx="75" cy="75" r="' + R + '" fill="none" stroke-width="11"/><circle class="arc" id="arc" cx="75" cy="75" r="' + R + '" fill="none" stroke="' + col + '" stroke-width="11" stroke-linecap="round" stroke-dasharray="' + CIRC.toFixed(1) + '" stroke-dashoffset="' + CIRC.toFixed(1) + '" data-target="' + (CIRC * (1 - Hh.score / 100)).toFixed(1) + '"/></svg><div class="num"><b id="scorenum" style="color:' + col + '">0</b><span>OUT OF 100</span></div></div>' +
          '<div class="verdict" style="color:' + col + '">' + esc(Hh.label) + '</div><div class="mut">' + Hh.passed + " of " + Hh.total + " checks passed</div>" +
          '<button class="btn primary block" id="optbtn" type="button">Improve with Listing Optimizer ' + I.ext() + '</button><div class="fine">Rewrites your title &amp; bullets to win more clicks.</div></div>' +
        '<div><div class="checks">' + checks.map(function (c) {
          var ic = c.status === "pass" ? I.check(12) : c.status === "warn" ? I.warn(12) : I.x(11);
          return '<div class="chk ' + c.status + '"><div class="si">' + ic + '</div><div class="ct"><div class="ch"><span>' + esc(c.label) + "</span><em>" + c.pts + "/" + c.max + '</em></div><div class="cd">' + esc(c.detail) + "</div>" + (c.tip ? '<div class="tip">' + esc(c.tip) + "</div>" : "") + "</div></div>";
        }).join("") + '</div></div>' +
      "</div>";
  }
  function healthAlert(Hh) {
    if (Hh.score >= 70) return "";
    var fails = Hh.checks.filter(function (c) { return c.status !== "pass"; }).length;
    return '<div class="alertbar"><span>' + I.warn(13) + '</span><div><b>' + (Hh.score < 50 ? "This listing is weak." : "This listing needs work.") + '</b> ' + fails + ' thing' + (fails === 1 ? "" : "s") + ' to fix. A better listing converts more visitors into buyers. Build one in Sellsi in minutes.</div><button class="btn amber sm" id="optbar" type="button">Make it better ' + I.ext() + '</button></div>';
  }
  function bindHealth() {
    var ob = $("#optbar"); if (ob) ob.addEventListener("click", function () { open_(DASH + "/listing-optimizer"); });
    var arc = $("#arc"), num = $("#scorenum"), target = S.health.score;
    requestAnimationFrame(function () { if (arc) arc.style.strokeDashoffset = arc.dataset.target; });
    var t0 = performance.now();
    (function tick(now) {
      var p = Math.min(1, (now - t0) / 800); if (!num || !num.isConnected) return;
      num.textContent = Math.round(target * (1 - Math.pow(1 - p, 3)));
      if (p < 1) requestAnimationFrame(tick);
    })(t0);
    var b = $("#optbtn"); if (b) b.addEventListener("click", function () { open_(DASH + "/listing-optimizer"); });
  }

  // ── view: competition attack plan (teaser, real gaps from this page) ─────
  function viewAttack() {
    var gaps = C.attackGaps(S.listing), n = gaps.length;
    var head = n ? "We found <b>" + n + " weakness" + (n === 1 ? "" : "es") + "</b> a rival could use against this seller" : "This is a strong listing. Beating it needs a sharper angle.";
    // Placeholders carry no real text: nothing readable exists in the page to unblur.
    var w = [72, 58, 80, 64, 76, 52], ph = "";
    for (var i = 0; i < Math.min(n, 6); i++) ph += '<div class="gap ph"><span class="gi">' + I.x(11) + '</span><div style="flex:1"><div class="bar" style="width:' + w[i] + '%"></div><div class="bar" style="width:' + (w[i] - 18) + '%;height:7px"></div></div></div>';
    var body = '<div class="gaps">' + ph +
      '<div class="gap locked"><span class="gi lk">' + I.lock(12) + '</span><div><b>How to exploit every gap</b><div class="cd">The exact weaknesses found, plus the step-by-step move to beat the seller on each one. In the paid Attack Plan.</div></div></div></div>';
    return vhead("Competition Attack Plan", "Turn this listing's weak spots into your sales", "Paid in Sellsi") +
      '<div class="attack"><div class="ahead">' + head + '</div>' + body +
      '<div class="apitch"><div><b>Right now, this seller\'s customers are one better listing away from leaving.</b><div class="cd">Unlock the full plan in Sellsi: every weakness named, how to exploit each, what to price, which keywords to take, in what order.</div></div>' +
      '<button class="btn green" id="attackgo" type="button">' + I.bolt(14) + ' Unlock my Attack Plan ' + I.ext() + "</button></div></div>";
  }
  function bindAttack() { var b = $("#attackgo"); if (b) b.addEventListener("click", function () { open_(DASH + "/competitor"); }); }

  // ── view: calculator ─────────────────────────────────────────────────────
  var CALC_COLORS = { cost: "#2d7ef7", ship: "#8b7cf6", fee: "#f5a623", ref: "#ef4444", ads: "#ec4899", other: "#64748b" };
  function calcDefaults() {
    var m = S.market;
    if (S.calc.refPct === null) S.calc.refPct = m.refDefault;
    if (S.calc.taxPct === null) S.calc.taxPct = m.taxDefault;
    // First visit for this product: fill everything with estimates the seller can overwrite.
    var pg = S.listing && (S.listing.refPrice || S.listing.price);
    var basePrice = S.calc.touchedPrice ? Number(S.calc.price) : pg;
    if (!S.calc.autoDone && S.listing && basePrice > 0) {
      var e = C.estimateCosts(Object.assign({}, S.listing, { refPrice: basePrice }), m), E = C.estimateSales(S.listing, m);
      if (!S.calc.touchedPrice) S.calc.price = pg;
      S.calc.refPct = e.refPct; S.calc.returnPct = e.returnPct;
      ["cost", "shipping", "fee", "ads", "other"].forEach(function (k) { S.calc[k] = e[k].toFixed(2); });
      if (!S.calc.touchedUnits && E && S.listing.boughtPastMonth) S.calc.units = S.listing.boughtPastMonth;
      S.calc.est = { cost: 1, shipping: 1, fee: 1, ads: 1, other: 1, refPct: 1, returnPct: 1, units: 1 };
      S.calc.autoDone = true;
    }
  }
  function estTag(id) { return S.calc.est && S.calc.est[id] ? ' <em class="esttag">est.</em>' : ""; }
  function field(id, label, unit, pct, val, ph, step) {
    return '<div class="field"><label for="c_' + id + '">' + esc(label) + estTag(id) + '</label><div class="inp' + (pct ? " pct" : "") + '"><span class="u">' + unit + '</span><input id="c_' + id + '" data-k="' + id + '" type="number" inputmode="decimal" step="' + (step || "any") + '" min="0" placeholder="' + (ph || "0") + '" value="' + (val === null || val === undefined ? "" : val) + '"></div></div>';
  }
  function viewCalc() {
    calcDefaults();
    var m = S.market, c = S.calc, cur = m.currency;
    var autoNote = c.autoDone ? '<div class="note" style="margin-bottom:12px">' + I.info(15) + "<div><b>Pre-filled with estimates for this product.</b> Price comes from the page. Costs, fees and ads are typical percentages, not your real numbers. Type over any field, then press Calculate. " + '<a href="#" id="resetest">Reset to estimates</a></div></div>' : "";
    return vhead("Profit Calculator", "A quick per-unit margin check for " + esc(m.label), "Free · works offline") + autoNote +
      '<div class="cwrap"><div>' +
        '<div class="fields">' +
          field("price", "Selling price", cur, false, c.price, "0.00") + field("cost", "Product cost", cur, false, c.cost, "0.00") +
          field("shipping", "Shipping to Amazon / unit", cur, false, c.shipping, "0.00") + field("fee", "FBA / fulfilment fee", cur, false, c.fee, "e.g. 5.40") +
          '<div class="field"><label for="c_refPct">Amazon referral fee' + estTag("refPct") + '</label><div class="inp pct"><span class="u">%</span><input id="c_refPct" data-k="refPct" type="number" step="any" min="0" max="100" value="' + c.refPct + '"></div><div class="chips">' + [5, 8, 10, 15, 17].map(function (p) { return '<button type="button" data-ref="' + p + '">' + p + "%</button>"; }).join("") + "</div></div>" +
          field("ads", "Advertising / unit", cur, false, c.ads, "0.00") +
          field("other", "Other cost / unit", cur, false, c.other, "packaging") +
          field("returnPct", "Returns & damage", "%", true, c.returnPct, "3") +
          (m.taxLabel ? field("taxPct", m.taxLabel, "%", true, c.taxPct, "0") : "") +
          field("units", "Units per month (optional)", "#", false, c.units, "e.g. 300", "1") +
        "</div>" +
        '<button class="btn primary block" id="calcgo" type="button" style="margin-top:12px">' + I.calc(15) + " Calculate profit</button>" +
        '<div class="note" style="margin-top:14px">' + I.info(15) + '<div>This is a basic estimate from the numbers you type. Want exact category fees, multiple scenarios and saved products? Open the <a href="' + DASH + '/margin" target="_blank" rel="noopener">full Margin Calculator in Sellsi →</a></div></div>' +
      '</div><div class="result" id="calcres"></div></div>';
  }
  function anyEst() { var e = S.calc.est || {}; return Object.keys(e).some(function (k) { return e[k]; }); }
  function renderCalcResult() {
    var box = $("#calcres"); if (!box) return;
    var m = S.market, c = S.calc;
    if (!(Number(c.price) > 0) || !(Number(c.cost) > 0)) {
      box.innerHTML = '<div class="card center"><div class="ulock" style="background:rgba(45,126,247,.12);color:var(--blue)">' + I.calc(18) + '</div><div style="font-weight:800">Add your product cost</div><div class="mut">Your profit, margin and break-even price appear here as you type.</div></div>';
      return;
    }
    var r = C.calcProfit({ price: c.price, cost: c.cost, shipping: c.shipping, fee: c.fee, ads: c.ads, other: c.other, refPct: c.refPct, taxPct: m.taxLabel ? c.taxPct : 0, returnPct: c.returnPct, units: c.units });
    var pos = r.profit >= 0;
    var base = pos ? r.net : r.costs || 1;
    var segs = r.parts.filter(function (p) { return p.value > 0; }).map(function (p) { return { key: p.key, label: p.label, value: p.value, w: Math.max(0, p.value) / base * 100 }; });
    if (pos && r.profit > 0) segs.push({ key: "profit", label: "Your profit", value: r.profit, w: r.profit / base * 100 });
    var colors = Object.assign({ profit: "#00d084" }, CALC_COLORS);
    box.innerHTML =
      '<div class="profit ' + (pos ? "pos" : "neg") + '"><div class="lbl" style="justify-content:center;margin:0">' + (anyEst() ? "Estimated profit per unit" : "Profit per unit") + '</div><div class="v">' + money(r.profit, m) + '</div><div class="mut">' + (r.margin !== null ? (r.margin * 100).toFixed(1) + "% margin" : "") + "</div></div>" +
      '<div class="mini3"><div class="tile"><b>' + (r.roi !== null ? Math.round(r.roi * 100) + "%" : "—") + '</b><i>ROI</i></div><div class="tile"><b>' + (r.breakeven ? money(r.breakeven, m) : "—") + '</b><i>Break-even</i></div><div class="tile"><b>' + (r.monthly !== null ? (r.monthly < 0 ? "-" : "") + m.currency + compact(Math.abs(r.monthly)) : "—") + '</b><i>Per month</i></div></div>' +
      '<div class="card" style="padding:12px 14px"><div class="lbl">Where each ' + esc(m.currency) + ' goes</div><div class="bar">' + segs.map(function (s) { return '<span style="width:' + s.w.toFixed(2) + "%;background:" + colors[s.key] + '"></span>'; }).join("") + '</div><div class="legend">' + segs.map(function (s) { return '<div><i style="background:' + colors[s.key] + '"></i>' + esc(s.label) + "<b>" + money(s.value, m) + "</b></div>"; }).join("") + "</div></div>" +
      (!(Number(c.fee) > 0) ? '<div class="note" style="background:rgba(245,166,35,.08);border-color:rgba(245,166,35,.3)">' + I.warn(14) + "<div>Fulfilment fee is 0, so profit may look better than it is. Check Amazon's fee preview for this product.</div></div>" : "") +
      (m.taxLabel && r.tax > 0 ? '<div class="fine">' + money(r.tax, m) + " of the price is tax and is not counted as revenue.</div>" : "");
  }
  function bindCalc() {
    $$("input[data-k]").forEach(function (inp) {
      inp.addEventListener("input", function () {
        var k = inp.dataset.k, v = inp.value === "" ? "" : parseFloat(inp.value);
        S.calc[k] = v;
        if (S.calc.est && S.calc.est[k]) { S.calc.est[k] = 0; var tg = inp.closest(".field").querySelector(".esttag"); if (tg) tg.remove(); }
        if (k === "price") S.calc.touchedPrice = true;
        if (k === "units") S.calc.touchedUnits = true;
        renderCalcResult();
      });
    });
    $$("[data-ref]").forEach(function (b) { b.addEventListener("click", function () { S.calc.refPct = Number(b.dataset.ref); $("#c_refPct").value = S.calc.refPct; renderCalcResult(); }); });
    var go = $("#calcgo"); if (go) go.addEventListener("click", function () { renderCalcResult(); var r = $("#calcres"); if (r) { r.classList.remove("flash"); void r.offsetWidth; r.classList.add("flash"); } });
    var rs = $("#resetest"); if (rs) rs.addEventListener("click", function (ev) { ev.preventDefault(); S.calc.autoDone = false; S.calc.touchedPrice = false; S.calc.touchedUnits = false; renderTab(); });
    renderCalcResult();
  }

  // ── paid-state helpers ───────────────────────────────────────────────────
  function stateCard(icon, title, msg, cta) {
    return '<div class="card center">' + '<div class="ulock" style="background:rgba(45,126,247,.12);color:var(--blue)">' + icon + '</div><div style="font-weight:800;font-size:15px">' + esc(title) + '</div><div class="mut" style="max-width:380px;line-height:1.6">' + esc(msg) + "</div>" + (cta || "") + "</div>";
  }
  function signedOutCard(what) {
    return stateCard(I.lock(18), "Sign in to unlock " + what, "Free tools work without an account. Sign in from the Sellsi toolbar icon, then reload this page. New here? An account is free.", '<button class="btn primary" data-open="' + DASH + '/signup" type="button">Create free account</button>');
  }
  function errorCard(res, retryId) {
    var d = res.data && res.data.detail;
    if (res.error === "context_invalidated") return stateCard(I.info(18), "Extension was updated", "This tab runs the old version. Reload the page to reconnect. No credits were spent.", '<button class="btn primary" id="reloadpg" type="button">Reload page</button>');
    if (res.error === "not_logged_in") return signedOutCard("this data");
    if (res.status === 402) {
      if (d && typeof d === "object" && d.error === "no_active_plan") return stateCard(I.lock(18), "No active plan for " + S.market.label, "Your India credits and " + S.market.label + " credits are separate. Pick a " + S.market.label + " plan to use paid lookups here.", '<button class="btn primary" data-open="' + DASH + '/billing" type="button">View plans</button>');
      if (d && typeof d === "object" && d.error === "plan_upgrade_required") return stateCard(I.lock(18), "Pro feature", "This lookup needs the Pro or Scale plan.", '<button class="btn primary" data-open="' + DASH + '/billing" type="button">Upgrade</button>');
      return stateCard(I.bolt(18), "Out of credits", (d && typeof d === "object" && d.message) || "You're out of credits for this lookup.", '<button class="btn primary" data-open="' + DASH + '/billing" type="button">Upgrade plan</button>');
    }
    if (res.status === 404) return stateCard(I.info(18), "Couldn't read this listing", typeof d === "string" ? d : "The product may have been removed or restricted.", '<button class="btn ghost" id="' + retryId + '" type="button">Try again</button>');
    if (res.status) return stateCard(I.info(18), "Sellsi server returned an error", "HTTP " + res.status + (typeof d === "string" ? ": " + d.slice(0, 160) : d && d.message ? ": " + String(d.message).slice(0, 160) : "") + ". Press Try again. If it repeats, send this message to support.", '<button class="btn ghost" id="' + retryId + '" type="button">Try again</button>');
    return stateCard(I.info(18), "Connection problem", "Couldn't reach Sellsi" + (navigator.onLine === false ? ": you appear to be offline. It will retry by itself when you reconnect." : ", even after retrying. The server may be waking up. Wait a few seconds and press Try again."), '<button class="btn ghost" id="' + retryId + '" type="button">Try again</button>');
  }
  function bindCommon(retryFn, retryId) {
    $$("[data-open]").forEach(function (b) { b.addEventListener("click", function () { open_(b.dataset.open); }); });
    var r = $("#reloadpg"); if (r) r.addEventListener("click", function () { location.reload(); });
    var t = retryId && $("#" + retryId); if (t) t.addEventListener("click", retryFn);
  }
  function loadingCard(msgs) {
    return '<div class="card center"><div class="spin"></div><div style="font-weight:800" id="loadmsg">' + esc(msgs[0]) + '</div><div class="mut">Live lookup. The first request can take up to 30 seconds while the server wakes up.</div></div>';
  }
  function rotate(msgs) {
    clearInterval(loadingTimer); var i = 0;
    loadingTimer = setInterval(function () { var m = $("#loadmsg"); if (!m) return clearInterval(loadingTimer); i = (i + 1) % msgs.length; m.textContent = msgs[i]; }, 2400);
  }
  var PRODUCT_MSGS = ["Opening a live connection to Amazon…", "Reading price, stock & seller data…", "Checking Best Sellers Rank…", "Estimating monthly revenue…"];

  // ── view: sales & revenue (3 credits) ────────────────────────────────────
  // Share of reviews per colour/option, read from the review cards already on this page
  // (each carries a "Colour: Black" tag). Free, runs in the shopper's own page. Sample only.
  function liveColourShare() {
    try {
      var nodes = document.querySelectorAll('[data-hook="format-strip"], a[data-hook="format-strip"]');
      var counts = {}, total = 0, order = [];
      nodes.forEach(function (n) {
        if (!n.closest || !n.closest('[data-hook="review"], .review, [id^="customer_review"]')) return;
        var t = (n.textContent || "").replace(/\s+/g, " ").trim();
        var m = t.match(/(?:colou?r|style|pattern|flavou?r)\s*:\s*(.+?)(?=\s*(?:size|style|pattern|configuration|colou?r)\s*:|$)/i);
        if (!m) return;
        var v = m[1].trim(); if (!v || v.length > 60) return;
        if (!(v in counts)) { counts[v] = 0; order.push(v); }
        counts[v]++; total++;
      });
      if (total < 5) return [];
      return order.map(function (v) {
        return { color: v, percentage_of_total_reviews: Math.round(counts[v] * 1000 / total) / 10, review_count: counts[v], sample_size: total };
      });
    } catch (e) { return []; }
  }

  // Star split from the rating histogram already on the page.
  function readStarDist() {
    try {
      var t = document.getElementById("histogramTable"), got = {};
      if (!t) return [];
      t.querySelectorAll("[aria-label]").forEach(function (a) {
        var m = (a.getAttribute("aria-label") || "").match(/(\d{1,3})\s*(?:percent|%)[^\d]*([1-5])\s*stars?/i);
        if (m) got[m[2]] = +m[1];
      });
      if (Object.keys(got).length < 3) {
        var re = /([1-5])\s*stars?\s*(\d{1,3})\s*%/gi, tx = (t.textContent || "").replace(/\s+/g, " "), mm;
        while ((mm = re.exec(tx))) got[mm[1]] = +mm[2];
      }
      return [5, 4, 3, 2, 1].filter(function (k) { return got[k] != null; }).map(function (k) { return { star: k, pct: got[k] }; });
    } catch (e) { return []; }
  }
  function viewRevenue() {
    var m = S.market, L = S.listing || {}, SF = salesFigure();
    var colors = liveColourShare().sort(function (a, b) { return b.percentage_of_total_reviews - a.percentage_of_total_reviews; }).slice(0, 6);
    var variants = L.variants || [], dist = readStarDist();
    var since = L.listedSince ? new Date(L.listedSince) : null, yrs = since ? (Date.now() - since.getTime()) / 31557600000 : null;
    var hero = SF
      ? '<div class="hero"><div class="lbl" style="justify-content:center;margin:0">Sold last month</div><div class="v">' + esc(SF.unitsTxt) + '</div><div class="mut">units' + (SF.revTxt ? " · " + esc(SF.revTxt) + " revenue at today's price" : "") + '</div><div class="fine" style="margin-top:8px">Amazon\'s own figure, printed on this page' + (SF.label ? " (" + esc(SF.label) + " bought in past month)" : "") + '. Amazon rounds it down, so the real number is at least this.</div></div>'
      : '<div class="hero"><div class="mut">Amazon hasn\'t published a sales figure for this listing. Sellsi shows none rather than guess.</div></div>';
    var cards = "";
    if (SF) cards += '<div class="card s2"><div class="lbl">Per day</div><div class="mid">' + esc(intf(SF.perDay, m)) + '+</div><div class="sub">units' + (SF.revDayTxt ? " · " + esc(SF.revDayTxt) + " a day" : "") + "</div></div>";
    cards += '<div class="card s2"><div class="lbl">Best Sellers Rank</div><div class="mid">' + (L.bsr ? "#" + intf(L.bsr, m) : "—") + '</div><div class="sub">' + esc(L.bsrCategory || "Not shown on this page") + (L.subRank ? " · #" + intf(L.subRank, m) + " in " + esc(L.subCategory) : "") + "</div></div>";
    cards += '<div class="card s2"><div class="lbl">Rating</div><div class="mid"><span class="stars">★</span> ' + (L.rating !== null && L.rating !== undefined ? Number(L.rating).toFixed(1) : "—") + '</div><div class="sub">' + (L.reviewCount != null ? intf(L.reviewCount, m) + " ratings" : "No ratings yet") + "</div></div>";
    if (dist.length) cards += '<div class="card s6"><div class="lbl">How buyers rate it</div>' + dist.map(function (r) {
      return '<div style="display:flex;align-items:center;gap:8px;margin-top:6px;font-size:12px"><span style="width:26px">' + r.star + '★</span><span style="flex:1;height:8px;border-radius:5px;background:var(--bg-border);overflow:hidden"><span style="display:block;height:100%;width:' + Math.min(100, r.pct) + '%;background:' + (r.star <= 2 ? "var(--red)" : r.star === 3 ? "var(--amber)" : "var(--green)") + '"></span></span><span style="width:34px;text-align:right">' + r.pct + "%</span></div>"; }).join("") + "</div>";
    cards += '<div class="card s6"><div class="lbl">' + (colors.length ? "Popular options · share of recent reviews" : "Options on this listing") + '</div><div class="chiprow">' +
      (colors.length ? colors.map(function (c) { return '<span class="badge gray">' + esc(c.color) + " · " + (c.percentage_of_total_reviews < 10 ? Number(c.percentage_of_total_reviews).toFixed(1) : Math.round(c.percentage_of_total_reviews)) + "%</span>"; }).join("")
        : variants.length ? variants.slice(0, 14).map(function (v) { return '<span class="badge gray">' + esc(v.name) + "</span>"; }).join("") + (variants.length > 14 ? '<span class="badge gray">+' + (variants.length - 14) + " more</span>" : "") : '<span class="mut">This listing has no options.</span>') +
      (colors.length ? '<div class="fine" style="margin-top:8px;width:100%">Based on ' + colors[0].sample_size + " recent reviews</div>" : "") + "</div></div>";
    var facts = [];
    if (since) facts.push("Listed since " + since.toLocaleDateString(m.locale, { month: "short", year: "numeric" }) + (yrs >= 1 ? " · " + yrs.toFixed(1) + " yrs" : ""));
    if (L.refPrice) facts.push("Price " + money(L.refPrice, m));
    if (L.coupon) facts.push(L.coupon);
    if (L.deal) facts.push("Deal running");
    if (facts.length) cards += '<div class="card s6"><div class="chiprow">' + facts.map(function (f) { return '<span class="badge gray">' + esc(f) + "</span>"; }).join("") + "</div></div>";
    return vhead("Sales & Revenue", "Read from this page · " + esc(m.label)) + hero + '<div class="grid" style="margin-top:12px">' + cards + "</div>" +
      '';
  }
  function bindRevenue() { bindCommon(null, null); }
  function loadPaid() {
    if (S.paid.status === "loading") return;
    var key = S.market.code + ":" + S.asin;
    S.paid = { status: "loading", data: null, err: null }; if (S.tab === "revenue") renderTab();
    paidCall({ type: "STOMA_FETCH_PRODUCT", asin: S.asin, marketplace: S.market.code }).then(function (res) {
      clearInterval(loadingTimer);
      if (!res.ok) S.paid = { status: "error", data: null, err: res };
      else { cacheSet(key, res.data); S.paid = { status: "ready", data: res.data, err: null, cached: false }; }
      if (S.tab === "revenue" || S.tab === "overview") renderTab();
    });
  }

  // ── view: trend (reading is free for tracked ASINs; tracking costs 8) ────
  function chartSvg(points, color, fmt) {
    var Wd = 688, Ht = 170, pl = 56, pr = 12, pt = 12, pb = 24;
    var vals = points.map(function (p) { return p.value; }), lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    var rng = hi - lo || 1, pad = rng * 0.1; lo -= pad; hi += pad; rng = hi - lo;
    var x = function (i) { return pl + i * (Wd - pl - pr) / Math.max(1, points.length - 1); };
    var y = function (v) { return pt + (1 - (v - lo) / rng) * (Ht - pt - pb); };
    var line = points.map(function (p, i) { return (i ? "L" : "M") + x(i).toFixed(1) + "," + y(p.value).toFixed(1); }).join(" ");
    var area = line + " L" + x(points.length - 1).toFixed(1) + "," + (Ht - pb) + " L" + x(0).toFixed(1) + "," + (Ht - pb) + " Z";
    var gid = "g" + Math.random().toString(36).slice(2, 7), grid = "";
    for (var g = 0; g < 4; g++) { var gv = lo + rng * g / 3, gy = y(gv); grid += '<line x1="' + pl + '" x2="' + (Wd - pr) + '" y1="' + gy.toFixed(1) + '" y2="' + gy.toFixed(1) + '" stroke="#1c2433" stroke-dasharray="3 4"/><text x="' + (pl - 8) + '" y="' + (gy + 3.5).toFixed(1) + '" text-anchor="end" fill="#556073" font-size="10" font-weight="600">' + esc(fmt(gv)) + "</text>"; }
    var d0 = new Date(points[0].date), d1 = new Date(points[points.length - 1].date), fd = function (d) { return d.toLocaleDateString(S.market.locale, { day: "numeric", month: "short" }); };
    return '<svg viewBox="0 0 ' + Wd + " " + Ht + '"><defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + color + '" stop-opacity=".32"/><stop offset="1" stop-color="' + color + '" stop-opacity="0"/></linearGradient></defs>' + grid +
      '<path d="' + area + '" fill="url(#' + gid + ')"/><path d="' + line + '" fill="none" stroke="' + color + '" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>' + (points.length <= 40 ? points.map(function (p, i) { return '<circle cx="' + x(i).toFixed(1) + '" cy="' + y(p.value).toFixed(1) + '" r="3" fill="#0d1117" stroke="' + color + '" stroke-width="1.8"/>'; }).join("") : "") + '<circle cx="' + x(points.length - 1).toFixed(1) + '" cy="' + y(vals[vals.length - 1]).toFixed(1) + '" r="4.5" fill="' + color + '"/>' +
      '<text x="' + pl + '" y="' + (Ht - 6) + '" fill="#556073" font-size="10" font-weight="600">' + fd(d0) + '</text><text x="' + (Wd - pr) + '" y="' + (Ht - 6) + '" text-anchor="end" fill="#556073" font-size="10" font-weight="600">' + fd(d1) + "</text></svg>";
  }
  var METRICS = { price: { label: "Price", color: "#2d7ef7" }, bsr: { label: "BSR", color: "#f5a623" }, revenue: { label: "Revenue (Sellsi estimate)", color: "#00d084" } };
  function roughSales(bsr) { return !bsr || bsr <= 0 ? 0 : Math.max(1, Math.round(200 / Math.pow(bsr, 0.65) * 30)); }
  function series(cmp, metric, days) {
    var cut = Date.now() - days * 864e5, ok = function (p) { var t = new Date(p.date).getTime(); return !isNaN(t) && t >= cut; };
    if (metric === "price") return (cmp.price_history || []).filter(ok).map(function (p) { return { date: p.date, value: p.price }; });
    if (metric === "bsr") return (cmp.bsr_history || []).filter(ok).map(function (p) { return { date: p.date, value: p.bsr }; });
    var pm = {}; (cmp.price_history || []).forEach(function (p) { pm[p.date] = p.price; });
    return (cmp.bsr_history || []).filter(ok).filter(function (p) { return pm[p.date] != null; }).map(function (p) { return { date: p.date, value: Math.round(roughSales(p.bsr) * pm[p.date]) }; });
  }
  function cmpBtn() {
    return '<div style="margin-top:12px;display:flex;justify-content:center"><button class="btn ghost" data-open="' + DASH + "/competitor?asin=" + encodeURIComponent(S.asin) + "&marketplace=" + encodeURIComponent(S.market.code) + '" type="button">Track this competitor in Sellsi ' + I.ext() + "</button></div>";
  }
  function viewTrend() {
    var t = S.trend, m = S.market;
    if (!S.session.signedIn) return vhead("Price & BSR Trend", "History for products you track in Sellsi") + signedOutCard("price & BSR history");
    if (t.status === "idle" || t.status === "loading") return vhead("Price & BSR Trend", "Checking whether you track this product…") + '<div class="card center"><div class="spin"></div><div class="mut">Checking tracking status…</div></div>';
    if (t.status === "error") return vhead("Price & BSR Trend", "") + errorCard(t.err || { error: "network" }, "retrytrend");
    var trackBox = t.tracking ? '<div class="confirm"><div class="spin sm"></div>Tracking…</div>'
      : t.confirm ? '<div class="confirm"><span>Track this product for ' + COST.track + ' credits?</span><button class="btn primary sm" id="trackok" type="button">Confirm</button><button class="btn ghost sm" id="trackno" type="button">Cancel</button></div>'
      : '<button class="btn primary" id="trackgo" type="button">' + I.bolt(14) + " Start tracking · " + COST.track + " credits</button>";
    if (t.status === "not_tracked") {
      return vhead("Price & BSR Trend", "Real history needs real daily readings") +
        '<div class="card center"><div class="ulock" style="background:rgba(245,166,35,.13);color:var(--amber)">' + I.trend(20) + '</div><div style="font-weight:800;font-size:16px">Not tracked yet</div><div class="mut" style="max-width:420px;line-height:1.6">Sellsi records price, BSR and stock every day once you track a product. Your trend chart builds from today. Viewing history of products you already track is free.</div>' + trackBox + t_err(t) + cmpBtn() + "</div>";
    }
    if (t.status === "insufficient") {
      var since = timeAgo(t.data && t.data.tracking_since);
      return vhead("Price & BSR Trend", "Tracked in Sellsi") + stateCard(I.cal(18), "Tracking started" + (since ? " " + since : ""), "Only one reading so far. A trend needs at least two days of data. Check back after tomorrow's refresh.") + cmpBtn();
    }
    var cmp = t.data, pts = series(cmp, t.metric, t.range), meta = METRICS[t.metric];
    var fmt = function (v) { return t.metric === "bsr" ? "#" + intf(Math.round(v), m) : t.metric === "price" ? money(v, m, v < 100 ? 2 : 0) : m.currency + compact(v, m); };
    var vals = pts.map(function (p) { return p.value; });
    return vhead("Price & BSR Trend", "From your Sellsi tracker", "Free to view") +
      '<div class="tabs">' + Object.keys(METRICS).map(function (k) { return '<button class="tab' + (k === t.metric ? " on" : "") + '" data-m="' + k + '" type="button">' + METRICS[k].label + "</button>"; }).join("") +
      '<span class="r"><button class="tab' + (t.range === 7 ? " on" : "") + '" data-r="7" type="button">7D</button><button class="tab' + (t.range === 30 ? " on" : "") + '" data-r="30" type="button">30D</button></span></div>' +
      (pts.length >= 2 ? '<div class="chart">' + chartSvg(pts, meta.color, fmt) + '</div><div class="mini3" style="margin-top:12px"><div class="tile"><b>' + fmt(vals[vals.length - 1]) + '</b><i>Now</i></div><div class="tile"><b>' + fmt(Math.min.apply(null, vals)) + '</b><i>Low</i></div><div class="tile"><b>' + fmt(Math.max.apply(null, vals)) + "</b><i>High</i></div></div>" + (t.metric === "revenue" ? '<p class="fine" style="margin-top:10px"><b>Sellsi estimate, not measured sales.</b> Each point is that day\'s rank and price run through the same model your Sellsi app uses, so "Now" matches the revenue shown in Sales &amp; Revenue and in your Sellsi competitor page. Amazon\'s own count on the product page can be higher.</p>' : '<p class="fine" style="margin-top:10px">' + pts.length + " real reading" + (pts.length === 1 ? "" : "s") + " recorded by your Sellsi tracker. Dots mark the days data was captured; lines between them are not measurements.</p>")
        : '<div class="card center"><div class="mut">Not enough ' + meta.label.toLowerCase() + " history in the last " + t.range + " days yet. Try 30D, or check back after more daily refreshes.</div></div>") + cmpBtn();
  }
  function t_err(t) { return t.err && t.err.msg ? '<div class="err" style="color:var(--red)">' + esc(t.err.msg) + "</div>" : ""; }
  function bindTrend() {
    bindCommon(loadTrend, "retrytrend");
    $$("[data-m]").forEach(function (b) { b.addEventListener("click", function () { S.trend.metric = b.dataset.m; renderTab(); }); });
    $$("[data-r]").forEach(function (b) { b.addEventListener("click", function () { S.trend.range = Number(b.dataset.r); renderTab(); }); });
    var go = $("#trackgo"); if (go) go.addEventListener("click", function () { S.trend.confirm = true; renderTab(); });
    var no = $("#trackno"); if (no) no.addEventListener("click", function () { S.trend.confirm = false; renderTab(); });
    var ok = $("#trackok"); if (ok) ok.addEventListener("click", doTrack);
    if (S.session.signedIn && S.trend.status === "idle") loadTrend();
  }
  function loadTrend() {
    var id = ++trendReq, keep = S.trend;
    S.trend = { status: "loading", data: null, metric: keep.metric, range: keep.range, err: null, confirm: false, tracking: false };
    if (S.tab === "trend") renderTab();
    callApi({ type: "STOMA_FETCH_COMPETITOR", asin: S.asin, marketplace: S.market.code }).then(function (res) {
      if (id !== trendReq) return;
      var t = { status: "", data: null, metric: S.trend.metric, range: S.trend.range, err: null, confirm: false, tracking: false };
      if (!res.ok) {
        // the backend answers 404 or 500 for an untracked ASIN
        if (res.error === "not_logged_in") t.status = "error", t.err = res;
        else if (res.status === 404 || res.status === 500) t.status = "not_tracked";
        else t.status = "error", t.err = res;
      } else {
        var cmp = res.data, n = Math.max((cmp.bsr_history || []).length, (cmp.price_history || []).length);
        t.status = n >= 2 ? "ready" : "insufficient"; t.data = cmp;
      }
      S.trend = t; if (S.tab === "trend") renderTab();
    });
  }
  function doTrack() {
    S.trend.confirm = false; S.trend.tracking = true; renderTab();
    paidCall({ type: "STOMA_TRACK_COMPETITOR", asin: S.asin, marketplace: S.market.code }).then(function (res) {
      if (!res.ok) {
        var d = res.data && res.data.detail;
        S.trend.tracking = false; S.trend.err = { msg: typeof d === "string" ? d : (d && d.message) || "Tracking failed." }; renderTab(); return;
      }
      toast("Now tracking this product"); loadTrend();
    });
  }

  // ── view: keywords (4 credits) ───────────────────────────────────────────
  var KW_MSGS = ["Scanning the listing for keywords…", "Matching each term's search volume…", "Scoring keyword competition…"];
  function viewKeywords() {
    var k = S.kw, m = S.market;
    if (k.status === "loading") return vhead("Keywords", "Terms this listing ranks for") + loadingCard(KW_MSGS);
    if (k.status === "error") return vhead("Keywords", "") + errorCard(k.err, "retrykw");
    if (k.status === "ready") {
      var list = k.data || [];
      if (!list.length) return vhead("Keywords", "") + stateCard(I.key(18), "No keywords found yet", "Nothing came back for this listing. Try again later.");
      var lbl = { low: "Low", medium: "Medium", high: "High" };
      return vhead("Keywords", "<b style=\"color:var(--text)\">" + intf(list.length, m) + "</b> phrases buyers are likely to search for this product", "Ideas") +
        '<div class="kwlist">' + list.slice(0, 10).map(function (x) {
          var lv = x.competition_level, mp = x.matching_products || 0;
          var facts = [];
          if (x.avg_opportunity_score) facts.push("Opportunity " + Math.round(x.avg_opportunity_score) + "/100");
          if (mp > 0) facts.push((mp >= 50 ? "50+" : intf(mp, m)) + " similar products");
          if (x.revenue_pool) facts.push("~" + m.currency + compact(x.revenue_pool, m) + "/mo est. revenue");
          if (x.avg_reviews != null) facts.push("avg " + intf(x.avg_reviews, m) + " reviews");
          if (x.avg_price) facts.push("avg " + money(x.avg_price, m, 2));
          return '<div class="kw"><div class="t" title="' + esc(x.keyword) + '">' + esc(x.keyword) + '</div><div class="m"><span class="fine">' + (facts.length ? esc(facts.join(" · ")) : "Phrase from the listing") + '</span>' + (lbl[lv] ? '<span class="badge comp-' + esc(lv) + '">' + lbl[lv] + " competition</span>" : "") + "</div></div>";
        }).join("") + '</div><p class="fine" style="margin-top:10px">Sellsi shows no monthly search numbers here because Amazon does not publish them. Competition and product counts come from products Sellsi has already collected. </p><p class="fine">' + creditLine(COST.keywords, false) + '</p><div style="display:flex;align-items:center;gap:12px;margin-top:10px"><button class="btn primary" data-open="' + DASH + "/keywords/expand?seed=" + encodeURIComponent(S.asin) + '" type="button">See 100 more keywords in Sellsi ' + I.ext() + '</button><span class="fine">' + COST.keywords + " credits used · Pro feature</span></div>";
    }
    return vhead("Keywords", "What shoppers type to find this product") +
      '<div class="card center" style="background:linear-gradient(135deg,rgba(139,124,246,.12),rgba(45,126,247,.06));border-color:rgba(139,124,246,.3)"><div class="ulock" style="background:rgba(139,124,246,.16);color:var(--purple)">' + I.key(20) + '</div><div style="font-weight:800;font-size:17px">Reveal this listing\'s keywords</div><div class="mut" style="max-width:420px;line-height:1.6">See the search terms this product ranks for, with estimated monthly searches and how competitive each one is.</div>' +
      (S.session.signedIn ? '<button class="btn primary" id="unlockkw" type="button">' + I.bolt(14) + " Reveal for " + COST.keywords + ' credits</button>' : '<button class="btn primary" data-open="' + DASH + '/signup" type="button">Create free account</button>') + "</div>";
  }
  function bindKeywords() {
    bindCommon(loadKeywords, "retrykw");
    var b = $("#unlockkw"); if (b) b.addEventListener("click", loadKeywords);
    if (S.kw.status === "loading") rotate(KW_MSGS);
  }
  function loadKeywords() {
    if (S.kw.status === "loading") return;
    S.kw = { status: "loading", data: null, err: null }; if (S.tab === "keywords") renderTab();
    paidCall({ type: "STOMA_FETCH_KEYWORDS", asin: S.asin, marketplace: S.market.code }).then(function (res) {
      clearInterval(loadingTimer);
      S.kw = res.ok ? { status: "ready", data: (res.data && res.data.keywords) || [], err: null } : { status: "error", data: null, err: res };
      if (S.tab === "keywords") renderTab();
    });
  }

  // ── boot + SPA navigation ────────────────────────────────────────────────
  function resetForAsin() {
    S.paid = { status: "idle", data: null, err: null }; S.trend = { status: "idle", data: null, metric: S.trend.metric, range: S.trend.range, err: null, confirm: false, tracking: false };
    S.kw = { status: "idle", data: null, err: null }; S.listing = null; S.health = null;
    S.calc.price = null; S.calc.touchedPrice = false; S.calc.units = null; S.calc.touchedUnits = false; S.calc.autoDone = false; S.calc.est = {};
  }
  function main() {
    chrome.storage.local.get(["stoma_overlay_enabled"]).then(function (st) {
      if (st.stoma_overlay_enabled === false || S.closed) return;
      var market = C.detectMarket(location.hostname); if (!market) return;
      var asin = C.asinFromPath(location.pathname);
      if (!asin) { if (host) { host.remove(); host = null; } S.asin = null; return; }
      if (asin === S.asin && host) return;
      var changed = S.asin && S.asin !== asin;
      S.market = market; S.asin = asin;
      if (!host) { build(market); layout(); }
      else {
        resetForAsin(); var a = $("#copyasin"); if (a) a.innerHTML = esc(asin) + I.copy(11);
      }
      if (changed && S.open) setTimeout(function () { rescan(); renderTab(); }, 700);
      else if (!S.open) { el.launcher.classList.remove("hidden"); }
    });
  }
  (function watch() {
    var fire = function () { setTimeout(main, 250); };
    var p = history.pushState, r = history.replaceState;
    history.pushState = function () { p.apply(this, arguments); fire(); };
    history.replaceState = function () { r.apply(this, arguments); fire(); };
    window.addEventListener("popstate", fire);
    window.addEventListener("online", function () {
      if (!host) return;
      if (S.kw.status === "error" && isNetFail(S.kw.err)) loadKeywords();
      if (S.paid.status === "error" && isNetFail(S.paid.err)) loadPaid();
      if (S.trend.status === "error" && isNetFail(S.trend.err)) loadTrend();
    });
    try { chrome.storage.onChanged.addListener(function (ch, area) { if (area === "local" && (ch.stoma_access_token || ch.stoma_user) && host) loadSession().then(renderSide); }); } catch (e) {}
  })();
  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, send) {
      if (!msg || msg.type !== "SELLSI_OPEN_PANEL") return;
      var market = C.detectMarket(location.hostname), asin = C.asinFromPath(location.pathname);
      if (!market || !asin) { send({ ok: false }); return; }
      S.closed = false; S.market = market; S.asin = asin;
      if (!host) { build(market); layout(); }
      openPanel(); send({ ok: true });
    });
  } catch (e) {}
  main();
})();