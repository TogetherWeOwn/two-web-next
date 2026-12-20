(function () {
  "use strict";
  var root = document.querySelector('[data-island="deals-filter"]');
  if (!root) return;
  var heading = root.querySelector("[data-deals-heading]");
  var storesNav = root.querySelector("[data-deals-stores]");
  var priceNav = root.querySelector("[data-deals-price]");
  var budgetHost = root.querySelector("[data-deals-budget]");
  var resultsHost = root.querySelector("[data-deals-results]");
  var statusEl = root.querySelector("[data-deals-status]");
  if (!heading || !storesNav || !priceNav || !budgetHost || !resultsHost || !statusEl) return;

  var stores = [];
  try {
    var parsedStores = JSON.parse(root.dataset.stores || "[]");
    if (Array.isArray(parsedStores)) stores = parsedStores;
  } catch {
    return;
  }
  var storeNameBySlug = new Map();
  var storeKeyBySlug = new Map();
  for (var si = 0; si < stores.length; si++) {
    var s = stores[si];
    if (s && typeof s.slug === "string" && typeof s.name === "string") {
      storeNameBySlug.set(s.slug, s.name);
      if (typeof s.key === "string") storeKeyBySlug.set(s.slug, s.key);
    }
  }

  var gamesEnabled = root.dataset.gamesEnabled === "1";
  var loadErrorCopy = root.dataset.loadError || "Could not update deals right now. Try again.";
  var BUDGET_PATTERN = "[0-9]{1,3}(?:\\.[0-9]{1,2})?|1000(?:\\.0{1,2})?";
  var budgetRe = new RegExp("^(?:" + BUDGET_PATTERN + ")$");
  var SITE_NAME = "Together We Own";
  var CACHE_TTL_MS = 60000;
  var READ_DEADLINE_MS = 10000;
  var PREFETCH_DELAY_MS = 40;
  var JSON_MAX_BYTES = 2097152;
  var OFFER_LIMIT = 100;
  var canTimeout = typeof setTimeout !== "undefined" && typeof clearTimeout !== "undefined";

  var cache = new Map();
  var cardCache = new Map();
  var observedLabels = new Map();
  var isoCache = new Map();
  var bundleState = null;
  var bundleInflight = null;
  var inflight = new Map();
  var activeController = null;
  var deadlineTimer = null;
  var prefetchTimer = null;
  var requestSeq = 0;
  var renderedStoreSlug = null;
  var renderedPrice = null;
  var initialSeeded = false;

  function el(tag, props, kids) {
    var node = document.createElement(tag);
    if (props) {
      for (var k in props) {
        var v = props[k];
        if (v === null || v === undefined) continue;
        if (k === "cls") node.className = v;
        else if (k === "text") node.textContent = v;
        else node.setAttribute(k, String(v));
      }
    }
    if (kids) {
      for (var i = 0; i < kids.length; i++) {
        var child = kids[i];
        if (child === null || child === undefined) continue;
        node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  function safeHref(url) {
    if (typeof url !== "string" || !url) return null;
    if (url.charAt(0) === "/") return url;
    try {
      var u = new URL(url);
      return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
    } catch {
      return null;
    }
  }

  function parseBudgetCents(raw) {
    if (!budgetRe.test(raw)) return null;
    var parts = raw.split(".");
    return Number(parts[0]) * 100 + Number((parts[1] || "").padEnd(2, "0"));
  }

  function parseDealsUrl(href) {
    var url;
    try {
      url = new URL(href, window.location.href);
    } catch {
      return null;
    }
    if (url.origin !== window.location.origin || url.pathname !== "/deals" || url.hash) return null;
    var params = url.searchParams;
    if (params.has("out") || params.has("view")) return null;
    var storeAll = params.getAll("store");
    var storeParam = storeAll[0];
    var storeSlug =
      storeParam === undefined ? null : storeNameBySlug.has(storeParam) ? storeParam : null;
    if (storeParam !== undefined && (!storeSlug || storeAll.length > 1)) return null;
    var priceAll = params.getAll("price");
    var priceParam = priceAll[0];
    var freeOnly = priceParam === "free" && priceAll.length === 1;
    var lowOnly = priceParam === "low" && priceAll.length === 1;
    var price = freeOnly ? "free" : lowOnly ? "low" : null;
    var budgetAll = storeSlug ? [] : params.getAll("price_max");
    var budgetParam = budgetAll[0] || "";
    var maxUsdCents = parseBudgetCents(budgetParam);
    var invalidBudget = budgetAll.length > 1 || (budgetParam !== "" && maxUsdCents === null);
    var budgetValue = invalidBudget || maxUsdCents === null ? "" : (maxUsdCents / 100).toFixed(2);
    return {
      url: url,
      storeSlug: storeSlug,
      storeName: storeSlug ? storeNameBySlug.get(storeSlug) || null : null,
      freeOnly: freeOnly,
      lowOnly: lowOnly,
      price: price,
      maxUsdCents: maxUsdCents,
      invalidBudget: invalidBudget,
      budget: storeSlug ? null : { value: budgetValue, invalid: invalidBudget },
    };
  }

  function stateKey(st) {
    return (
      (st.storeSlug || "") +
      "|" +
      (st.freeOnly ? 1 : 0) +
      "|" +
      (st.lowOnly ? 1 : 0) +
      "|" +
      (st.maxUsdCents === null ? "" : st.maxUsdCents) +
      "|" +
      (st.invalidBudget ? 1 : 0)
    );
  }

  function dealsHref(storeSlug, price) {
    var params = new URLSearchParams();
    if (storeSlug) params.set("store", storeSlug);
    if (price) params.set("price", price);
    var qs = params.toString();
    return qs ? "/deals?" + qs : "/deals";
  }

  function pageTitle(storeName) {
    return storeName ? storeName + " game deals" : "Game deals";
  }

  function pageDescription(storeName) {
    return storeName
      ? "Current " +
          storeName +
          " game deals and free games, with the lowest price Together We Own has recorded for each. Check the offer before you buy."
      : "Compare game deals from verified stores, see the lowest price Together We Own has recorded, and check the current offer before you buy.";
  }

  function pageCanonical(storeSlug) {
    var link = document.querySelector('link[rel="canonical"]');
    var baseOrigin = (bundleState && bundleState.canonicalOrigin) || window.location.origin;
    if (link && link.href) {
      try {
        baseOrigin = new URL(link.href).origin;
      } catch {}
    }
    return baseOrigin + (storeSlug ? "/deals?store=" + storeSlug : "/deals");
  }

  function parseIsoMs(iso) {
    if (typeof iso !== "string" || !iso) return NaN;
    var hit = isoCache.get(iso);
    if (hit !== undefined) return hit;
    var ts = Date.parse(iso);
    if (isoCache.size > 200) isoCache.clear();
    isoCache.set(iso, ts);
    return ts;
  }

  function minValidUntilMs(list, getUntil) {
    var min = Infinity;
    for (var i = 0; i < list.length; i++) {
      var ts = parseIsoMs(getUntil(list[i]));
      if (Number.isFinite(ts) && ts < min) min = ts;
    }
    return min;
  }

  function isFresh(entry, now) {
    return Boolean(entry && now < entry.expiresAt && entry.minValidUntil > now);
  }

  function buildDealsJsonLd(canonical, deals, storeName) {
    var bySlug = new Map();
    for (var i = 0; i < deals.length; i++) {
      var d = deals[i];
      var list = bySlug.get(d.slug);
      if (!list) {
        list = [];
        bySlug.set(d.slug, list);
      }
      list.push(d);
    }
    var name = pageTitle(storeName);
    var crumbs = [{ name: "Home", path: "/" }];
    if (storeName) crumbs.push({ name: "Game deals", path: "/deals" });
    crumbs.push({ name: name, path: canonical });
    var origin = new URL(canonical).origin;
    var items = [];
    var pos = 0;
    bySlug.forEach(function (group) {
      pos++;
      var first = group[0];
      var gameUrl = origin + "/games/" + first.slug;
      var item = { "@type": "VideoGame", name: first.game };
      if (gamesEnabled) {
        item["@id"] = gameUrl + "#game";
        item.url = gameUrl;
      }
      if (first.coverUrl) {
        item.image = first.coverUrl.charAt(0) === "/" ? origin + first.coverUrl : first.coverUrl;
      }
      var byCur = new Map();
      for (var j = 0; j < group.length; j++) {
        var o = group[j];
        var curList = byCur.get(o.currency);
        if (!curList) {
          curList = [];
          byCur.set(o.currency, curList);
        }
        curList.push(o);
      }
      var aggs = [];
      byCur.forEach(function (priced, currency) {
        var low = priced[0].amount;
        var high = priced[0].amount;
        var offerNodes = [];
        for (var k = 0; k < priced.length; k++) {
          var p = priced[k];
          if (p.amount < low) low = p.amount;
          if (p.amount > high) high = p.amount;
          var node = {
            "@type": "Offer",
            seller: { "@type": "Organization", name: p.store },
            price: p.amount,
            priceCurrency: p.currency,
          };
          if (p.validUntil) {
            node.priceValidUntil = p.validUntil.slice(0, 10);
            node.validThrough = p.validUntil;
          }
          node.availability = "https://schema.org/InStock";
          node.url = p.sponsored ? canonical : p.href;
          offerNodes.push(node);
        }
        aggs.push({
          "@type": "AggregateOffer",
          priceCurrency: currency,
          lowPrice: low,
          highPrice: high,
          offerCount: priced.length,
          offers: offerNodes,
        });
      });
      item.offers = aggs.length === 1 ? aggs[0] : aggs;
      items.push({ "@type": "ListItem", position: pos, item: item });
    });
    return JSON.stringify({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "BreadcrumbList",
          itemListElement: crumbs.map(function (c, idx) {
            return {
              "@type": "ListItem",
              position: idx + 1,
              name: c.name,
              item: c.path.charAt(0) === "/" ? origin + c.path : c.path,
            };
          }),
        },
        {
          "@type": "CollectionPage",
          url: canonical,
          name: name,
          mainEntity: { "@type": "ItemList", itemListElement: items },
        },
      ],
    })
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e")
      .replace(/&/g, "\\u0026")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
  }

  function reinterleave(deals) {
    var byStore = new Map();
    for (var i = 0; i < deals.length; i++) {
      var d = deals[i];
      var key = d.storeKey || d.store || "";
      var bucket = byStore.get(key);
      if (!bucket) {
        bucket = [];
        byStore.set(key, bucket);
      }
      bucket.push(d);
    }
    var keys = Array.from(byStore.keys()).sort();
    var out = [];
    var rank = 0;
    while (out.length < OFFER_LIMIT) {
      var added = false;
      for (var k = 0; k < keys.length && out.length < OFFER_LIMIT; k++) {
        var list = byStore.get(keys[k]);
        if (rank < list.length) {
          out.push(list[rank]);
          added = true;
        }
      }
      if (!added) break;
      rank++;
    }
    return out;
  }

  function buildJsonEntry(st, deals, now, maxExpires) {
    var minUntil = minValidUntilMs(deals, function (d) {
      return d.validUntil;
    });
    var canonical = pageCanonical(st.storeSlug);
    var wantsJsonLd = !st.freeOnly && !st.lowOnly && !st.invalidBudget && st.maxUsdCents === null;
    return {
      kind: "json",
      state: st,
      deals: deals,
      hasAffiliateLinks: deals.some(function (d) {
        return d.sponsored;
      }),
      canonical: canonical,
      title: pageTitle(st.storeName),
      description: pageDescription(st.storeName),
      jsonLd: wantsJsonLd ? buildDealsJsonLd(canonical, deals, st.storeName) : null,
      minValidUntil: minUntil,
      expiresAt: Math.min(maxExpires || now + CACHE_TTL_MS, minUntil),
    };
  }

  function deriveFromBundle(st, now) {
    if (!bundleState || now >= bundleState.expiresAt || bundleState.minValidUntil <= now)
      return null;
    var deals;
    if (st.maxUsdCents !== null) {
      if (!bundleState.budgetComplete) return null;
      var matched = [];
      for (var i = 0; i < bundleState.budget.length; i++) {
        var b = bundleState.budget[i];
        if (
          b.currency === "USD" &&
          typeof b.localPriceMinor === "number" &&
          b.localPriceMinor <= st.maxUsdCents &&
          (!st.freeOnly || (b.localPriceMinor === 0 && b.amount === 0)) &&
          parseIsoMs(b.validUntil) > now
        ) {
          matched.push(b);
        }
      }
      deals = reinterleave(matched);
    } else {
      var sourceList = st.freeOnly ? bundleState.free : bundleState.sale;
      var targetKey = st.storeSlug ? storeKeyBySlug.get(st.storeSlug) : null;
      if (st.storeSlug && !targetKey) return null;
      deals = [];
      for (var j = 0; j < sourceList.length; j++) {
        var d = sourceList[j];
        if (parseIsoMs(d.validUntil) <= now) continue;
        if (targetKey) {
          if (d.storeKey === targetKey) deals.push(d);
        } else if (d.hubIncluded) {
          deals.push(d);
        }
      }
    }
    if (st.lowOnly) {
      deals = deals.filter(function (d) {
        return d.isHistoricalLow;
      });
    }
    return buildJsonEntry(st, deals, now, bundleState.expiresAt);
  }

  function deriveEntry(st, now) {
    var key = stateKey(st);
    var exact = cache.get(key);
    if (isFresh(exact, now)) return exact;

    if (!st.storeSlug && st.invalidBudget) {
      return buildJsonEntry(st, [], now);
    }

    var fromBundle = deriveFromBundle(st, now);
    if (fromBundle) {
      cache.set(key, fromBundle);
      return fromBundle;
    }

    if (st.lowOnly) {
      var baseEntry = cache.get(
        stateKey({
          storeSlug: st.storeSlug,
          freeOnly: false,
          lowOnly: false,
          maxUsdCents: st.maxUsdCents,
          invalidBudget: false,
        }),
      );
      if (isFresh(baseEntry, now)) {
        if (baseEntry.kind === "dom") {
          var lowItems = baseEntry.items.filter(function (it) {
            return it.isHistoricalLow && parseIsoMs(it.validUntil) > now;
          });
          var lowMin = minValidUntilMs(lowItems, function (it) {
            return it.validUntil;
          });
          var derivedDom = {
            kind: "dom",
            state: st,
            items: lowItems,
            hasAffiliateLinks: lowItems.some(function (it) {
              return it.sponsored;
            }),
            canonical: baseEntry.canonical,
            title: baseEntry.title,
            description: baseEntry.description,
            jsonLd: null,
            minValidUntil: lowMin,
            expiresAt: Math.min(baseEntry.expiresAt, lowMin),
          };
          cache.set(key, derivedDom);
          return derivedDom;
        }
        var lowDeals = baseEntry.deals.filter(function (d) {
          return d.isHistoricalLow && parseIsoMs(d.validUntil) > now;
        });
        var derivedLow = buildJsonEntry(st, lowDeals, now, baseEntry.expiresAt);
        cache.set(key, derivedLow);
        return derivedLow;
      }
    }

    return null;
  }

  function ensureInitialSeeded() {
    if (initialSeeded) return;
    initialSeeded = true;
    var st = parseDealsUrl(window.location.href);
    if (!st) return;
    renderedStoreSlug = st.storeSlug;
    renderedPrice = st.price;
    var items = [];
    var lis = resultsHost.querySelectorAll("ul.deals-grid > li[data-deal-id]");
    for (var i = 0; i < lis.length; i++) {
      items.push({
        el: lis[i],
        id: lis[i].getAttribute("data-deal-id") || "",
        isHistoricalLow: lis[i].getAttribute("data-deal-low") === "1",
        validUntil: lis[i].getAttribute("data-deal-until") || "",
        sponsored: lis[i].getAttribute("data-deal-sponsored") === "1",
      });
    }
    var now = Date.now();
    var minUntil = minValidUntilMs(items, function (it) {
      return it.validUntil;
    });
    var jsonLdEl = document.querySelector('script[data-testid="catalog-jsonld"]');
    cache.set(stateKey(st), {
      kind: "dom",
      state: st,
      items: items,
      hasAffiliateLinks: items.some(function (it) {
        return it.sponsored;
      }),
      canonical: pageCanonical(st.storeSlug),
      title: pageTitle(st.storeName),
      description: pageDescription(st.storeName),
      jsonLd: jsonLdEl ? jsonLdEl.textContent : null,
      minValidUntil: minUntil,
      expiresAt: Math.min(now + CACHE_TTL_MS, minUntil),
    });
  }

  var cachedDisclosure = null;
  function getDisclosure() {
    if (!cachedDisclosure) {
      cachedDisclosure =
        resultsHost.querySelector(".affiliate-disclosure") ||
        el("p", { cls: "affiliate-disclosure" }, [
          el("strong", { text: "Disclosure." }),
          " Some links on this page are affiliate links. We may earn a commission when you buy through them, at no extra cost to you. ",
          el("a", { href: "/terms", text: "How affiliate links work (Terms, section 7)" }),
          ".",
        ]);
    }
    return cachedDisclosure;
  }

  function getDealItem(deal, source) {
    var ck =
      deal.id +
      "|" +
      source +
      "|" +
      deal.price +
      "|" +
      (deal.regularPrice || "") +
      "|" +
      (deal.isHistoricalLow ? 1 : 0) +
      "|" +
      deal.observedAt;
    var hit = cardCache.get(ck);
    if (hit) return hit;

    var kids = [];
    if (deal.coverUrl) {
      var cover = safeHref(deal.coverUrl.replace("/t_cover_big/", "/t_cover_small/"));
      var retina = safeHref(deal.coverUrl.replace("/t_cover_big/", "/t_cover_small_2x/"));
      if (cover) {
        kids.push(
          el("img", {
            src: cover,
            srcset: retina ? cover + " 1x, " + retina + " 2x" : null,
            alt: "",
            width: 264,
            height: 374,
            loading: "lazy",
            referrerpolicy: "no-referrer",
          }),
        );
      }
    }
    var gh = gamesEnabled && deal.gameHref ? safeHref(deal.gameHref) : null;
    kids.push(el("h2", null, [gh ? el("a", { href: gh, text: deal.game }) : deal.game]));
    kids.push(el("p", { text: deal.store }));

    var priceKids = [deal.price];
    if (deal.regularPrice && deal.percentOff) {
      priceKids.push(
        " ",
        el("s", { cls: "regular" }, [
          el("span", { cls: "sr-only", text: "Regular price" }),
          deal.regularPrice,
        ]),
      );
      priceKids.push(
        " ",
        el("span", { cls: "off" }, [
          "\u2212" + deal.percentOff + "%",
          el("span", { cls: "sr-only", text: "off" }),
        ]),
      );
    }
    kids.push(el("p", { cls: "price" }, priceKids));

    if (deal.historicalLow) {
      kids.push(
        el("p", {
          text: deal.isHistoricalLow
            ? "At its recorded low"
            : "Recorded low: " + deal.historicalLow,
        }),
      );
    }

    var btnHref = deal.sponsored
      ? "/deals?out=" + encodeURIComponent(deal.id) + "&source=" + source
      : safeHref(deal.href) || "/deals";
    kids.push(
      el("div", { cls: "deal-actions" }, [
        el(
          "a",
          {
            cls: "btn",
            href: btnHref,
            rel: deal.sponsored ? "sponsored nofollow noreferrer noopener" : "noopener",
          },
          ["View on " + deal.store, el("span", { cls: "sr-only", text: "for " + deal.game })],
        ),
        el("p", null, [
          "Price checked ",
          el("time", {
            datetime: deal.observedAt,
            text:
              (deal.observedLabel || observedLabels.get(deal.observedAt) || deal.observedAt) +
              " UTC",
          }),
          ". Verify the current price at the store.",
        ]),
      ]),
    );

    var li = el(
      "li",
      {
        "data-deal-id": deal.id,
        "data-deal-low": deal.isHistoricalLow ? "1" : "0",
        "data-deal-until": deal.validUntil,
        "data-deal-sponsored": deal.sponsored ? "1" : "0",
      },
      [el("article", { cls: "deal-card" }, kids)],
    );

    if (cardCache.size > 600) cardCache.clear();
    cardCache.set(ck, li);
    return li;
  }

  function setAttr(node, attr, val) {
    if (node && node.getAttribute(attr) !== val) node.setAttribute(attr, val);
  }

  function updateHead(st, entry) {
    var fullTitle = entry.title + " \u2014 " + SITE_NAME;
    if (document.title !== fullTitle) document.title = fullTitle;
    setAttr(document.querySelector('meta[name="description"]'), "content", entry.description);
    setAttr(document.querySelector('link[rel="canonical"]'), "href", entry.canonical);
    setAttr(document.querySelector('meta[property="og:url"]'), "content", entry.canonical);
    setAttr(document.querySelector('meta[property="og:title"]'), "content", fullTitle);
    setAttr(
      document.querySelector('meta[property="og:description"]'),
      "content",
      entry.description,
    );
    setAttr(document.querySelector('meta[name="twitter:title"]'), "content", fullTitle);
    setAttr(
      document.querySelector('meta[name="twitter:description"]'),
      "content",
      entry.description,
    );

    var showAlt =
      !st.storeSlug && !st.price && !(st.budget && (st.budget.value || st.budget.invalid));
    var alt = document.querySelector('link[rel="alternate"][type="text/markdown"]');
    if (showAlt && !alt) {
      document.head.appendChild(
        el("link", {
          rel: "alternate",
          type: "text/markdown",
          title: "Markdown version",
          href: "/deals.md",
        }),
      );
    } else if (!showAlt && alt) {
      alt.remove();
    }

    var ld = document.querySelector('script[data-testid="catalog-jsonld"]');
    if (entry.jsonLd) {
      if (!ld) {
        ld = el("script", { type: "application/ld+json", "data-testid": "catalog-jsonld" });
        document.head.appendChild(ld);
      }
      if (ld.textContent !== entry.jsonLd) ld.textContent = entry.jsonLd;
    } else if (ld) {
      ld.remove();
    }
  }

  function renderControls(st) {
    var nextHeading = pageTitle(st.storeName);
    if (heading.textContent !== nextHeading) heading.textContent = nextHeading;

    if (renderedStoreSlug !== st.storeSlug || renderedPrice !== st.price) {
      var navHadFocus = storesNav.contains(document.activeElement);
      var navFrag = document.createDocumentFragment();
      if (st.storeSlug)
        navFrag.appendChild(el("a", { href: dealsHref(null, st.price), text: "All game deals" }));
      for (var i = 0; i < stores.length; i++) {
        if (stores[i].slug !== st.storeSlug) {
          navFrag.appendChild(
            el("a", { href: dealsHref(stores[i].slug, st.price), text: stores[i].name + " deals" }),
          );
        }
      }
      storesNav.replaceChildren(navFrag);
      if (navHadFocus) {
        var firstLink = storesNav.querySelector("a");
        if (firstLink) firstLink.focus();
      }
      renderedStoreSlug = st.storeSlug;
      renderedPrice = st.price;
    }

    var priceLinks = priceNav.querySelectorAll("a");
    var hasBudget = Boolean(st.budget && (st.budget.value || st.budget.invalid));
    var specs = [
      [dealsHref(st.storeSlug, null), !st.price && !hasBudget],
      [dealsHref(st.storeSlug, "free"), st.price === "free"],
      [dealsHref(st.storeSlug, "low"), st.price === "low"],
    ];
    for (var p = 0; p < specs.length && p < priceLinks.length; p++) {
      setAttr(priceLinks[p], "href", specs[p][0]);
      if (specs[p][1]) setAttr(priceLinks[p], "aria-current", "true");
      else priceLinks[p].removeAttribute("aria-current");
    }

    if (!st.budget) {
      if (budgetHost.firstChild) budgetHost.replaceChildren();
      return;
    }

    var form = budgetHost.querySelector("form.budget-form");
    if (!form) {
      form = el("form", { method: "get", action: "/deals", cls: "budget-form" }, [
        el("label", { for: "deals-price-max", text: "Maximum price (USD)" }),
        el("div", { cls: "budget-controls" }, [
          el("input", {
            id: "deals-price-max",
            name: "price_max",
            type: "text",
            inputmode: "decimal",
            autocomplete: "off",
            pattern: BUDGET_PATTERN,
            maxlength: 7,
            "aria-describedby": "deals-budget-help",
          }),
          el("button", { type: "submit", cls: "btn", text: "Apply filter" }),
        ]),
        el("p", { id: "deals-budget-help" }),
      ]);
      budgetHost.replaceChildren(form);
    }

    var hidden = form.querySelector('input[type="hidden"][name="price"]');
    if (st.price) {
      if (!hidden) {
        hidden = el("input", { type: "hidden", name: "price" });
        form.insertBefore(hidden, form.firstChild);
      }
      hidden.value = st.price;
    } else if (hidden) {
      hidden.remove();
    }

    var inputEl = form.querySelector("#deals-price-max");
    if (inputEl) {
      inputEl.value = st.budget.value;
      if (st.budget.invalid) inputEl.setAttribute("aria-invalid", "true");
      else inputEl.removeAttribute("aria-invalid");
    }

    var controlsEl = form.querySelector(".budget-controls");
    var clearLink = controlsEl ? controlsEl.querySelector("a") : null;
    if (st.budget.value || st.budget.invalid) {
      if (!clearLink && controlsEl) {
        clearLink = el("a", { text: "Clear maximum price" });
        controlsEl.appendChild(clearLink);
      }
      if (clearLink) setAttr(clearLink, "href", dealsHref(null, st.price));
    } else if (clearLink) {
      var clearFocused = clearLink === document.activeElement;
      clearLink.remove();
      if (clearFocused && inputEl) inputEl.focus();
    }

    var helpEl = form.querySelector("#deals-budget-help");
    if (helpEl) {
      var helpCopy = st.budget.invalid
        ? "Enter one amount from $0 to $1,000 with up to two decimal places."
        : "Up to $1,000 with two decimal places. Use 0 for free offers.";
      if (helpEl.textContent !== helpCopy) helpEl.textContent = helpCopy;
    }
  }

  function renderResults(st, entry) {
    var count = entry.kind === "dom" ? entry.items.length : entry.deals.length;
    if (count > 0) {
      var existingUl = resultsHost.querySelector("ul.deals-grid");
      var existingDisc = resultsHost.querySelector(".affiliate-disclosure");
      if (entry.hasAffiliateLinks && !existingDisc) {
        resultsHost.insertBefore(getDisclosure(), resultsHost.firstChild);
      } else if (!entry.hasAffiliateLinks && existingDisc) {
        existingDisc.remove();
      }
      var listFrag = document.createDocumentFragment();
      var source = st.storeSlug ? "store" : "hub";
      if (entry.kind === "dom") {
        for (var i = 0; i < entry.items.length; i++) listFrag.appendChild(entry.items[i].el);
      } else {
        for (var j = 0; j < entry.deals.length; j++)
          listFrag.appendChild(getDealItem(entry.deals[j], source));
      }
      if (existingUl) {
        existingUl.replaceChildren(listFrag);
        for (var c = resultsHost.firstChild; c; ) {
          var nx = c.nextSibling;
          if (c !== existingUl && c !== cachedDisclosure) c.remove();
          c = nx;
        }
      } else {
        var ul = el("ul", { cls: "deals-grid", role: "list" });
        ul.appendChild(listFrag);
        var wrap = document.createDocumentFragment();
        if (entry.hasAffiliateLinks) wrap.appendChild(getDisclosure());
        wrap.appendChild(ul);
        resultsHost.replaceChildren(wrap);
      }
    } else {
      var frag = document.createDocumentFragment();
      if (st.price && !(st.budget && st.budget.invalid)) {
        var kindText = st.price === "free" ? "free" : "recorded-low";
        var usdPart = st.budget && st.budget.value ? "USD " : "";
        var storePart = st.storeName ? st.storeName + " " : "";
        var maxPart = st.budget && st.budget.value ? " at or below $" + st.budget.value : "";
        frag.appendChild(
          el("p", null, [
            "There are no verified " +
              kindText +
              " " +
              usdPart +
              storePart +
              "offers" +
              maxPart +
              " right now. ",
            el("a", { href: dealsHref(st.storeSlug, null), text: "Show all prices" }),
            ".",
          ]),
        );
      } else if (st.budget && st.budget.value) {
        frag.appendChild(
          el("p", {
            text:
              "No verified USD deals at or below $" + st.budget.value + " are available right now.",
          }),
        );
      } else if (!(st.budget && st.budget.invalid)) {
        frag.appendChild(
          el("p", {
            text:
              "There are no verified " +
              (st.storeName ? st.storeName + " " : "") +
              "deals available right now.",
          }),
        );
      }
      resultsHost.replaceChildren(frag);
    }
    statusEl.textContent = count === 1 ? "Showing 1 deal." : "Showing " + count + " deals.";
  }

  function applyRendered(st, entry, push) {
    if (push) {
      var current = window.location.pathname + window.location.search;
      var next = st.url.pathname + st.url.search;
      if (current !== next) window.history.pushState({ dealsUrl: next }, "", st.url.href);
    }
    renderControls(st);
    renderResults(st, entry);
    updateHead(st, entry);
  }

  async function readJsonCapped(response, signal) {
    var reader = response.body && response.body.getReader && response.body.getReader();
    if (!reader || typeof TextDecoder === "undefined") {
      var text = await response.text();
      if (text.length > JSON_MAX_BYTES) throw new Error("Response too large");
      return JSON.parse(text);
    }
    var decoder = new TextDecoder();
    var total = 0;
    var text = "";
    for (var step; !(step = await reader.read()).done; ) {
      total += step.value.byteLength;
      if (total > JSON_MAX_BYTES || (signal && signal.aborted)) {
        reader.cancel().catch(function () {});
        throw signal && signal.aborted
          ? new DOMException("Aborted", "AbortError")
          : new Error("Response too large");
      }
      text += decoder.decode(step.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  }

  function mergeObservedLabels(map) {
    if (!map || typeof map !== "object") return;
    for (var k in map) {
      if (typeof map[k] === "string") observedLabels.set(k, map[k]);
    }
  }

  function registerStores(list) {
    if (!Array.isArray(list)) return;
    for (var i = 0; i < list.length; i++) {
      var ps = list[i];
      if (ps && typeof ps.slug === "string" && typeof ps.key === "string") {
        storeKeyBySlug.set(ps.slug, ps.key);
      }
    }
  }

  function fetchBundle() {
    if (
      bundleState &&
      Date.now() < bundleState.expiresAt &&
      bundleState.minValidUntil > Date.now()
    ) {
      return Promise.resolve(bundleState);
    }
    if (bundleInflight) return bundleInflight;

    var ownController = typeof AbortController !== "undefined" ? new AbortController() : null;
    var bundleTimer = canTimeout
      ? setTimeout(function () {
          if (ownController) {
            try {
              ownController.abort();
            } catch {}
          }
        }, READ_DEADLINE_MS)
      : null;

    var promise = fetch("/deals/filter?bundle=1", {
      method: "GET",
      headers: { Accept: "application/json", "X-Two-Island": "deals-filter" },
      credentials: "same-origin",
      signal: ownController ? ownController.signal : undefined,
    })
      .then(function (res) {
        if (!res.ok) throw new Error("Bundle HTTP " + res.status);
        return readJsonCapped(res, ownController ? ownController.signal : null);
      })
      .then(function (payload) {
        if (!payload || !Array.isArray(payload.sale) || !Array.isArray(payload.free)) {
          throw new Error("Invalid bundle");
        }
        registerStores(payload.stores);
        mergeObservedLabels(payload.observedLabels);
        var now = Date.now();
        var all = payload.sale.concat(payload.free, payload.budget || []);
        var minUntil = minValidUntilMs(all, function (d) {
          return d.validUntil;
        });
        bundleState = {
          canonicalOrigin: payload.canonicalOrigin || window.location.origin,
          sale: payload.sale,
          free: payload.free,
          budget: Array.isArray(payload.budget) ? payload.budget : [],
          budgetComplete: Boolean(payload.budgetComplete),
          minValidUntil: minUntil,
          expiresAt: Math.min(now + CACHE_TTL_MS, minUntil),
        };
        return bundleState;
      })
      .finally(function () {
        if (bundleTimer !== null && canTimeout) clearTimeout(bundleTimer);
        if (bundleInflight === promise) bundleInflight = null;
      });

    bundleInflight = promise;
    return promise;
  }

  function fetchSingleEntry(st, signal) {
    var key = stateKey(st);
    var existing = inflight.get(key);
    if (existing) return existing.promise;

    var ownController = typeof AbortController !== "undefined" ? new AbortController() : null;
    var record = { promise: null, controller: ownController };
    var onAbort = function () {
      if (inflight.get(key) === record) inflight.delete(key);
      if (ownController) ownController.abort();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    var promise = fetch("/deals/filter" + st.url.search, {
      method: "GET",
      headers: { Accept: "application/json", "X-Two-Island": "deals-filter" },
      credentials: "same-origin",
      signal: ownController ? ownController.signal : undefined,
    })
      .then(function (res) {
        if (!res.ok) throw new Error("Filter HTTP " + res.status);
        return readJsonCapped(res, ownController ? ownController.signal : null);
      })
      .then(function (payload) {
        if (!payload || !Array.isArray(payload.deals)) throw new Error("Invalid deals payload");
        registerStores(payload.stores);
        mergeObservedLabels(payload.observedLabels);
        var entry = buildJsonEntry(st, payload.deals, Date.now());
        cache.set(key, entry);
        return entry;
      })
      .finally(function () {
        if (signal) signal.removeEventListener("abort", onAbort);
        if (inflight.get(key) === record) inflight.delete(key);
      });

    record.promise = promise;
    inflight.set(key, record);
    return promise;
  }

  function clearDeadline() {
    if (deadlineTimer !== null) {
      if (canTimeout) clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  }

  function clearPrefetch() {
    if (prefetchTimer !== null) {
      if (canTimeout) clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
  }

  function abortActive() {
    clearDeadline();
    if (activeController) {
      try {
        activeController.abort();
      } catch {}
      activeController = null;
    }
  }

  function navigateTo(st, push) {
    ensureInitialSeeded();
    var mySeq = ++requestSeq;
    clearPrefetch();
    abortActive();
    var derived = deriveEntry(st, Date.now());
    if (derived) {
      root.removeAttribute("aria-busy");
      applyRendered(st, derived, push);
      scheduleBundleAfterPaint();
      return;
    }

    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    activeController = controller;
    root.setAttribute("aria-busy", "true");

    if (canTimeout) {
      deadlineTimer = setTimeout(function () {
        if (mySeq !== requestSeq) return;
        abortActive();
        root.removeAttribute("aria-busy");
        statusEl.textContent = loadErrorCopy;
        if (!push) window.location.assign(st.url.href);
      }, READ_DEADLINE_MS);
    }

    var bundleValid = Boolean(
      bundleState && Date.now() < bundleState.expiresAt && bundleState.minValidUntil > Date.now(),
    );
    var loader =
      !bundleValid && bundleInflight
        ? bundleInflight.then(function () {
            if (mySeq !== requestSeq) return null;
            var fromBundle = deriveFromBundle(st, Date.now());
            if (fromBundle) {
              cache.set(stateKey(st), fromBundle);
              return fromBundle;
            }
            return fetchSingleEntry(st, controller ? controller.signal : null);
          })
        : fetchSingleEntry(st, controller ? controller.signal : null);

    loader
      .then(function (entry) {
        if (mySeq !== requestSeq || !entry) return;
        clearDeadline();
        activeController = null;
        root.removeAttribute("aria-busy");
        applyRendered(st, entry, push);
        scheduleBundleAfterPaint();
      })
      .catch(function (err) {
        if (mySeq !== requestSeq) return;
        clearDeadline();
        activeController = null;
        root.removeAttribute("aria-busy");
        if (err && err.name === "AbortError") return;
        statusEl.textContent = loadErrorCopy;
        if (!push) window.location.assign(st.url.href);
      });
  }

  function scheduleBundleAfterPaint() {
    if (bundleState && Date.now() < bundleState.expiresAt && bundleState.minValidUntil > Date.now())
      return;
    if (bundleInflight) return;
    var kick = function () {
      if (
        bundleState &&
        Date.now() < bundleState.expiresAt &&
        bundleState.minValidUntil > Date.now()
      )
        return;
      if (bundleInflight) return;
      fetchBundle().catch(function () {});
    };
    if (typeof requestAnimationFrame === "function" && canTimeout) {
      requestAnimationFrame(function () {
        setTimeout(kick, 0);
      });
    } else if (canTimeout) {
      setTimeout(kick, 0);
    } else {
      kick();
    }
  }

  function prefetchLinkNow(a) {
    clearPrefetch();
    if (!a) return;
    ensureInitialSeeded();
    var st = parseDealsUrl(a.href);
    if (!st || deriveEntry(st, Date.now())) return;
    fetchSingleEntry(st, null).catch(function () {});
  }

  function scheduleLinkPrefetch(a) {
    if (!a) return;
    ensureInitialSeeded();
    var st = parseDealsUrl(a.href);
    if (!st || deriveEntry(st, Date.now())) return;
    if (inflight.has(stateKey(st))) return;
    clearPrefetch();
    if (!canTimeout) {
      fetchSingleEntry(st, null).catch(function () {});
      return;
    }
    prefetchTimer = setTimeout(function () {
      prefetchTimer = null;
      fetchSingleEntry(st, null).catch(function () {});
    }, PREFETCH_DELAY_MS);
  }

  function scheduleBundleWarmup() {
    if (bundleState && Date.now() < bundleState.expiresAt && bundleState.minValidUntil > Date.now())
      return;
    if (bundleInflight || prefetchTimer !== null) return;
    if (!canTimeout) {
      fetchBundle().catch(function () {});
      return;
    }
    prefetchTimer = setTimeout(function () {
      prefetchTimer = null;
      fetchBundle().catch(function () {});
    }, PREFETCH_DELAY_MS);
  }

  function filterAnchorFrom(target) {
    if (!target || typeof target.closest !== "function") return null;
    var a = target.closest("a[href]");
    if (!a || !root.contains(a)) return null;
    if (a.closest("article.deal-card") || a.closest(".affiliate-disclosure")) return null;
    if (a.target || a.hasAttribute("download")) return null;
    return a;
  }

  root.addEventListener("click", function (event) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    var a = filterAnchorFrom(event.target);
    if (!a) return;
    var st = parseDealsUrl(a.href);
    if (!st) return;
    event.preventDefault();
    navigateTo(st, true);
  });

  root.addEventListener(
    "pointerenter",
    function (event) {
      var a = filterAnchorFrom(event.target);
      if (a) scheduleLinkPrefetch(a);
    },
    true,
  );

  root.addEventListener(
    "pointerleave",
    function (event) {
      if (filterAnchorFrom(event.target)) clearPrefetch();
    },
    true,
  );

  root.addEventListener("pointerdown", function (event) {
    if (event.button !== 0) return;
    var a = filterAnchorFrom(event.target);
    if (a) prefetchLinkNow(a);
  });

  root.addEventListener("focusin", function (event) {
    var t = event.target;
    var a = filterAnchorFrom(t);
    if (a) scheduleLinkPrefetch(a);
    else if (t && t.id === "deals-price-max") scheduleBundleWarmup();
  });

  root.addEventListener("submit", function (event) {
    var form = event.target;
    if (!form || !form.classList || !form.classList.contains("budget-form")) return;
    event.preventDefault();
    var params = new URLSearchParams();
    var hiddenPrice = form.querySelector('input[type="hidden"][name="price"]');
    if (hiddenPrice && hiddenPrice.value) params.set("price", hiddenPrice.value);
    var maxInput = form.querySelector("#deals-price-max");
    params.set("price_max", maxInput ? maxInput.value : "");
    var target = new URL("/deals?" + params.toString(), window.location.href);
    var st = parseDealsUrl(target.href);
    if (!st) {
      window.location.assign(target.href);
      return;
    }
    navigateTo(st, true);
  });

  window.addEventListener("popstate", function () {
    var st = parseDealsUrl(window.location.href);
    if (!st) {
      window.location.reload();
      return;
    }
    navigateTo(st, false);
  });
})();
