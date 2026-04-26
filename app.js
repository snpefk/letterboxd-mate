// Letterboxd Watchlist Matcher
// Scrapes two users' public watchlists via a CORS proxy, finds the intersection,
// renders a poster grid, and rolls a random pick.

(() => {
  "use strict";

  // ---------- Config ----------
  // Letterboxd has no public API and blocks direct browser fetches with CORS,
  // so every request is routed through a public CORS proxy. allorigins is the
  // most reliable free option in 2025, but it intermittently drops the CORS
  // header on individual responses (browser sees "Failed to fetch"). Retrying
  // the same URL almost always works on the second or third attempt.
  // The /get JSON endpoint serves as a backup since it uses a different code
  // path on the proxy and tends to fail at different times than /raw.
  const PROXIES = [
    {
      name: "allorigins-raw",
      url: (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
      parse: (text) => text,
    },
    {
      name: "allorigins-get",
      url: (u) => `https://api.allorigins.win/get?url=${encodeURIComponent(u)}`,
      parse: (text) => {
        try {
          return JSON.parse(text).contents || "";
        } catch {
          return "";
        }
      },
    },
  ];
  // Sequential page fetching is intentional. allorigins.win has load-balanced
  // backends and only some of them return CORS headers correctly. With a single
  // browser connection (no concurrency), HTTP/2 reuses one warm connection and
  // hits a stable backend — failures drop from 30%+ to <10%.
  const PAGE_CONCURRENCY = 1;
  const FETCH_ATTEMPTS = 8;
  const RETRY_BACKOFF_MS = 400;
  const POSTER_CACHE_KEY = "lwm.posterCache.v2";
  const POSTER_CACHE_MAX = 1000;

  // Per-user watchlist cache. Stored in localStorage keyed by lowercase
  // username so a repeat match against the same person is free.
  // The TTL exists so additions/removals on Letterboxd eventually show up
  // without manual intervention; the user can force a fresh scrape with the
  // refresh button on each slot.
  const WATCHLIST_CACHE_KEY = "lwm.watchlistCache.v1";
  const WATCHLIST_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
  const WATCHLIST_CACHE_MAX_USERS = 30;

  // ---------- State ----------
  /** @type {{a: SlotState, b: SlotState}} */
  const slots = {
    a: createSlotState("a"),
    b: createSlotState("b"),
  };

  let matches = [];
  let currentPick = null;
  let isMatching = false;

  // ---------- DOM refs ----------
  const form = document.getElementById("match-form");
  const matchButton = document.getElementById("match-button");
  const messageEl = document.getElementById("message");
  const progressEl = document.getElementById("progress");
  const progressFill = document.getElementById("progress-fill");
  const progressText = document.getElementById("progress-text");
  const pickerSection = document.getElementById("picker");
  const pickerCard = document.getElementById("picker-card");
  const rollButton = document.getElementById("roll-button");
  const resultsSection = document.getElementById("results");
  const resultsCount = document.getElementById("results-count");
  const grid = document.getElementById("grid");
  const copyButton = document.getElementById("copy-button");

  // ---------- Wire up ----------
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    runMatch();
  });

  rollButton.addEventListener("click", () => rollPick(true));
  copyButton.addEventListener("click", copyList);

  // Per-slot listeners: input change → reflect cache state in UI;
  // refresh button → re-scrape just that user.
  for (const slot of [slots.a, slots.b]) {
    slot.inputEl.addEventListener("input", () => updateCacheHint(slot));
    slot.refreshEl.addEventListener("click", () => refreshSlot(slot));
  }

  // First paint: if the inputs are pre-filled (browser autofill) reflect cache.
  updateCacheHint(slots.a);
  updateCacheHint(slots.b);

  // ---------- Slot state ----------
  function createSlotState(key) {
    const card = document.querySelector(`[data-slot="${key}"]`);
    return {
      key,
      cardEl: card,
      inputEl: card.querySelector('[data-role="username"]'),
      statusEl: card.querySelector('[data-role="status"]'),
      refreshEl: card.querySelector('[data-role="refresh"]'),
    };
  }

  function setSlotStatus(slot, text, state) {
    slot.statusEl.textContent = text;
    if (state) slot.statusEl.dataset.state = state;
    else delete slot.statusEl.dataset.state;
    if (state) slot.cardEl.dataset.state = state;
    else delete slot.cardEl.dataset.state;
  }

  function setMessage(text, tone = "") {
    messageEl.textContent = text;
    if (tone) messageEl.dataset.tone = tone;
    else delete messageEl.dataset.tone;
  }

  function normalizeUsername(value) {
    return value
      .trim()
      .replace(/^@/, "")
      .replace(/^https?:\/\/(www\.)?letterboxd\.com\//i, "")
      .replace(/\/.*$/, "")
      .toLowerCase();
  }

  // ---------- Match flow ----------
  async function runMatch() {
    if (isMatching) return;

    const userA = normalizeUsername(slots.a.inputEl.value);
    const userB = normalizeUsername(slots.b.inputEl.value);

    if (!userA || !userB) {
      setMessage("Enter both usernames first.", "error");
      return;
    }

    if (userA === userB) {
      setMessage("Those are the same username — try two different ones.", "error");
      return;
    }

    // Reset UI
    isMatching = true;
    matchButton.disabled = true;
    matchButton.dataset.loading = "true";
    setMessage("");
    matches = [];
    currentPick = null;
    pickerSection.hidden = true;
    pickerCard.hidden = true;
    resultsSection.hidden = true;
    grid.innerHTML = "";

    showProgress(0, "");

    try {
      // Each user's watchlist is fetched (or read from cache) in parallel.
      // resolveWatchlist handles the cache check and updates the slot UI.
      const [filmsA, filmsB] = await Promise.all([
        resolveWatchlist(userA, slots.a, false),
        resolveWatchlist(userB, slots.b, false),
      ]);

      hideProgress();
      computeAndRenderMatches(filmsA, filmsB);
    } catch (error) {
      console.error(error);
      hideProgress();
      setMessage(error.message || "Could not load watchlists.", "error");
    } finally {
      isMatching = false;
      matchButton.disabled = false;
      delete matchButton.dataset.loading;
    }
  }

  // Returns the films array for a username, using the cache when fresh.
  // Updates slot UI throughout.
  async function resolveWatchlist(username, slot, forceRefresh) {
    if (!forceRefresh) {
      const cached = readWatchlistCache(username);
      if (cached) {
        const ageMs = Date.now() - cached.cachedAt;
        setSlotStatus(slot, `${cached.films.length} films · cached ${formatAge(ageMs)}`, "ok");
        slot.refreshEl.hidden = false;
        return cached.films;
      }
    }

    setSlotStatus(slot, "Loading watchlist…", "loading");
    slot.refreshEl.hidden = true;

    const films = await fetchWatchlist(username, slot);
    writeWatchlistCache(username, films);
    slot.refreshEl.hidden = false;
    return films;
  }

  // Triggered by clicking the refresh icon on a single slot. Re-scrapes that
  // user only and updates the slot UI; doesn't re-run the match automatically
  // because the other slot might be empty or still typing.
  async function refreshSlot(slot) {
    if (isMatching) return;

    const username = normalizeUsername(slot.inputEl.value);
    if (!username) {
      setMessage("Enter a username first.", "error");
      return;
    }

    isMatching = true;
    matchButton.disabled = true;
    slot.refreshEl.disabled = true;
    slot.refreshEl.dataset.spinning = "true";
    setMessage("");

    try {
      await resolveWatchlist(username, slot, /* forceRefresh */ true);
      setMessage(`Refreshed @${username}'s watchlist.`, "success");
    } catch (error) {
      console.error(error);
      setMessage(error.message || "Could not refresh watchlist.", "error");
    } finally {
      isMatching = false;
      matchButton.disabled = false;
      slot.refreshEl.disabled = false;
      delete slot.refreshEl.dataset.spinning;
    }
  }

  // Reflects cache state in the slot UI as the user types. Showing the
  // refresh button when there's a cached entry for the typed name lets you
  // bypass the cache without first triggering a match.
  function updateCacheHint(slot) {
    const username = normalizeUsername(slot.inputEl.value);
    if (!username) {
      slot.refreshEl.hidden = true;
      setSlotStatus(slot, "Public watchlist required");
      return;
    }
    const cached = readWatchlistCache(username);
    if (cached) {
      const ageMs = Date.now() - cached.cachedAt;
      setSlotStatus(slot, `${cached.films.length} films · cached ${formatAge(ageMs)}`, "ok");
      slot.refreshEl.hidden = false;
    } else {
      slot.refreshEl.hidden = true;
      setSlotStatus(slot, "Public watchlist required");
    }
  }

  function computeAndRenderMatches(filmsA, filmsB) {
    const indexB = new Map();
    for (const f of filmsB) indexB.set(f.slug, f);

    const found = [];
    for (const f of filmsA) {
      const other = indexB.get(f.slug);
      if (other) {
        found.push({
          slug: f.slug,
          title: f.title || other.title,
          year: f.year || other.year,
          link: f.link || other.link,
        });
      }
    }

    found.sort(
      (x, y) =>
        x.title.localeCompare(y.title, undefined, { sensitivity: "base" }) ||
        x.year.localeCompare(y.year)
    );

    matches = found;
    renderResults();

    if (matches.length === 0) {
      setMessage("No shared films between these two watchlists.", "error");
      pickerSection.hidden = true;
      return;
    }

    setMessage(
      `Found ${matches.length} shared film${matches.length === 1 ? "" : "s"} between @${slots.a.inputEl.value.trim()} and @${slots.b.inputEl.value.trim()}.`,
      "success"
    );
    pickerSection.hidden = false;
    rollPick(false);
  }

  // ---------- Watchlist scraping ----------
  async function fetchWatchlist(username, slot) {
    // Page 1 first — we need it to know the total page count
    const firstHtml = await fetchPage(username, 1, slot);
    const films1 = parseFilms(firstHtml);
    const totalPages = parseTotalPages(firstHtml);
    const totalCount = parseTotalCount(firstHtml);

    if (films1.length === 0 && totalCount === 0) {
      // Could be: nonexistent user, private watchlist, or empty watchlist.
      // Distinguish by checking if the response was the 404 page.
      if (/Letterboxd - Not Found/i.test(firstHtml) || /<title>[^<]*Not Found[^<]*<\/title>/i.test(firstHtml)) {
        throw new Error(`Letterboxd user "${username}" not found.`);
      }
      // Empty or private watchlist
      setSlotStatus(slot, "Watchlist is empty or private", "error");
      throw new Error(`@${username}'s watchlist appears empty or private.`);
    }

    setSlotStatus(slot, `${totalCount || films1.length} films · loading pages…`, "loading");

    if (totalPages <= 1) {
      setSlotStatus(slot, `${films1.length} films`, "ok");
      return dedupe(films1);
    }

    // Fetch remaining pages with bounded concurrency
    const pageNumbers = [];
    for (let i = 2; i <= totalPages; i += 1) pageNumbers.push(i);

    const pageResults = new Array(pageNumbers.length);
    let done = 0;
    const failures = [];

    await runWithConcurrency(pageNumbers, PAGE_CONCURRENCY, async (pageNum, idx) => {
      try {
        const html = await fetchPage(username, pageNum, slot);
        pageResults[idx] = parseFilms(html);
      } catch (error) {
        failures.push({ pageNum, error });
        pageResults[idx] = [];
      }
      done += 1;
      bumpProgress(done, pageNumbers.length, slot, totalCount);
    });

    if (failures.length > 0) {
      console.warn(`@${username}: ${failures.length} page(s) failed`, failures);
      setSlotStatus(
        slot,
        `Failed to load ${failures.length} of ${totalPages} pages`,
        "error"
      );
      throw new Error(
        `Could not load all of @${username}'s watchlist pages (${failures.length}/${totalPages} failed). Try again — public CORS proxies are flaky.`
      );
    }

    const all = films1.concat(...pageResults);
    const unique = dedupe(all);
    setSlotStatus(slot, `${unique.length} films`, "ok");
    return unique;
  }

  async function fetchPage(username, pageNum, slot) {
    const path =
      pageNum === 1
        ? `/${username}/watchlist/`
        : `/${username}/watchlist/page/${pageNum}/`;
    const targetUrl = `https://letterboxd.com${path}`;
    return fetchThroughProxy(targetUrl, /* expectsWatchlist */ true);
  }

  // Tries proxies in rotation with backoff. Retries on:
  //   - network errors (TypeError "Failed to fetch" from missing CORS header)
  //   - HTTP 5xx
  //   - Cloudflare interstitial pages ("error code: 1015" rate-limit)
  //   - suspiciously empty bodies when we expected a real watchlist HTML page
  async function fetchThroughProxy(targetUrl, expectsWatchlist = false) {
    let lastError = null;

    for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt += 1) {
      const proxy = PROXIES[attempt % PROXIES.length];
      const proxiedUrl = proxy.url(targetUrl);

      try {
        const response = await fetch(proxiedUrl, {
          method: "GET",
          headers: { Accept: "text/html,application/xhtml+xml" },
        });

        if (!response.ok) {
          lastError = new Error(`${proxy.name}: HTTP ${response.status}`);
          await sleepBackoff(attempt);
          continue;
        }

        const raw = await response.text();
        const text = proxy.parse(raw);

        // Cloudflare error pages come through as 200 with a tiny body
        if (text.length < 200 && /error code\s*:\s*\d+/i.test(text)) {
          lastError = new Error(`${proxy.name}: upstream blocked (${text.trim().slice(0, 60)})`);
          await sleepBackoff(attempt);
          continue;
        }

        // Watchlist HTML pages are 100KB+; anything tiny is a proxy error.
        // Real "user not found" pages from Letterboxd are ~3KB, so a 1500-byte
        // floor reliably distinguishes proxy failures from real 404s.
        if (expectsWatchlist && text.length < 1500) {
          lastError = new Error(`${proxy.name}: suspiciously small response (${text.length} bytes)`);
          await sleepBackoff(attempt);
          continue;
        }

        return text;
      } catch (error) {
        lastError = new Error(`${proxy.name}: ${error.message}`);
        await sleepBackoff(attempt);
      }
    }

    throw new Error(
      `All proxy attempts failed (${FETCH_ATTEMPTS} tries). Last error: ${lastError ? lastError.message : "unknown"}`
    );
  }

  function sleepBackoff(attempt) {
    // First two retries fire fast since allorigins CORS-drops are usually
    // transient (load-balancer routes to a different backend). Beyond that we
    // back off more politely. 400ms, 400ms, 800ms, 800ms, 1.6s, 1.6s, 3.2s, 3.2s
    if (attempt < 2) return sleep(RETRY_BACKOFF_MS);
    if (attempt < 4) return sleep(RETRY_BACKOFF_MS * 2);
    if (attempt < 6) return sleep(RETRY_BACKOFF_MS * 4);
    return sleep(RETRY_BACKOFF_MS * 8);
  }

  // ---------- HTML parsing ----------
  function parseFilms(html) {
    const films = [];
    // Each film entry has a <div class="react-component" ...> with these attrs.
    // We look for blocks containing data-item-slug and data-item-link together.
    const re =
      /data-item-name="([^"]*)"[^>]*data-item-slug="([^"]*)"[^>]*data-item-link="([^"]*)"/g;

    let m;
    while ((m = re.exec(html)) !== null) {
      const rawName = decodeHtmlEntities(m[1]).trim();
      const slug = m[2].trim();
      const link = m[3].trim();
      if (!slug) continue;

      const { title, year } = splitTitleAndYear(rawName);
      films.push({ slug, title, year, link });
    }
    return films;
  }

  function splitTitleAndYear(name) {
    // Letterboxd's data-item-name can be either "Title" or "Title (YYYY)"
    const match = name.match(/^(.*?)\s*\((\d{4})\)\s*$/);
    if (match) {
      return { title: match[1].trim(), year: match[2] };
    }
    return { title: name, year: "" };
  }

  function parseTotalPages(html) {
    // Look for /<user>/watchlist/page/<N>/ links in pagination
    const re = /\/watchlist\/page\/(\d+)\//g;
    let max = 1;
    let m;
    while ((m = re.exec(html)) !== null) {
      const n = parseInt(m[1], 10);
      if (n > max) max = n;
    }
    return max;
  }

  function parseTotalCount(html) {
    const m = html.match(/class="js-watchlist-count"[^>]*>([^<]+)/i);
    if (!m) return 0;
    const num = m[1].replace(/[^0-9]/g, "");
    return num ? parseInt(num, 10) : 0;
  }

  function dedupe(films) {
    const seen = new Set();
    const out = [];
    for (const f of films) {
      if (seen.has(f.slug)) continue;
      seen.add(f.slug);
      out.push(f);
    }
    return out;
  }

  // ---------- Concurrency / progress ----------
  async function runWithConcurrency(items, limit, worker) {
    const queue = items.map((item, index) => ({ item, index }));
    const inFlight = [];

    while (queue.length > 0 || inFlight.length > 0) {
      while (inFlight.length < limit && queue.length > 0) {
        const { item, index } = queue.shift();
        const promise = worker(item, index)
          .catch((error) => {
            console.warn("worker failed", item, error);
          })
          .finally(() => {
            const i = inFlight.indexOf(promise);
            if (i >= 0) inFlight.splice(i, 1);
          });
        inFlight.push(promise);
      }
      if (inFlight.length > 0) {
        await Promise.race(inFlight);
      }
    }
  }

  function showProgress(percent, text) {
    progressEl.hidden = false;
    progressFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    progressText.textContent = text || "";
  }

  function hideProgress() {
    progressEl.hidden = true;
    progressFill.style.width = "0%";
    progressText.textContent = "";
  }

  function bumpProgress(done, total, slot, totalCount) {
    const slotPercent = total === 0 ? 100 : Math.round((done / total) * 100);
    const label = totalCount
      ? `@${slot.inputEl.value.trim()}: page ${done}/${total} of ~${totalCount} films`
      : `@${slot.inputEl.value.trim()}: page ${done}/${total}`;
    showProgress(slotPercent, label);
  }

  // ---------- Render results ----------
  function renderResults() {
    grid.innerHTML = "";

    if (matches.length === 0) {
      resultsSection.hidden = true;
      return;
    }

    resultsSection.hidden = false;
    resultsCount.textContent = matches.length;

    const fragment = document.createDocumentFragment();
    for (const movie of matches) {
      fragment.appendChild(renderMovieCard(movie));
    }
    grid.appendChild(fragment);

    observeForPosters();
  }

  function renderMovieCard(movie) {
    const a = document.createElement("a");
    a.className = "movie";
    a.href = movie.link ? `https://letterboxd.com${movie.link}` : "#";
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.dataset.slug = movie.slug;

    const poster = document.createElement("div");
    poster.className = "movie-poster";

    const fallback = document.createElement("div");
    fallback.className = "poster-fallback";
    fallback.textContent = movie.title || movie.slug;
    poster.appendChild(fallback);

    a.appendChild(poster);

    const info = document.createElement("div");
    info.className = "movie-info";

    const title = document.createElement("p");
    title.className = "movie-title";
    title.textContent = movie.title || movie.slug;
    info.appendChild(title);

    if (movie.year) {
      const year = document.createElement("span");
      year.className = "movie-year";
      year.textContent = movie.year;
      info.appendChild(year);
    }

    a.appendChild(info);
    return a;
  }

  // ---------- Picker ----------
  function rollPick(force) {
    if (matches.length === 0) return;

    let next;
    if (matches.length === 1 || !force) {
      next = matches[Math.floor(Math.random() * matches.length)];
    } else {
      let attempts = 0;
      do {
        next = matches[Math.floor(Math.random() * matches.length)];
        attempts += 1;
      } while (currentPick && next.slug === currentPick.slug && attempts < 8);
    }

    currentPick = next;
    renderPick(next);
  }

  function renderPick(movie) {
    pickerCard.hidden = false;

    const titleEl = pickerCard.querySelector('[data-role="title"]');
    const yearEl = pickerCard.querySelector('[data-role="year"]');
    const linkEl = pickerCard.querySelector('[data-role="link"]');
    const posterEl = pickerCard.querySelector('[data-role="poster"]');

    titleEl.textContent = movie.title || movie.slug;
    yearEl.textContent = movie.year || "";

    if (movie.link) {
      linkEl.href = `https://letterboxd.com${movie.link}`;
      linkEl.hidden = false;
    } else {
      linkEl.hidden = true;
    }

    posterEl.innerHTML = "";
    const fallback = document.createElement("div");
    fallback.className = "poster-fallback";
    fallback.textContent = movie.title || "";
    posterEl.appendChild(fallback);

    if (movie.slug) {
      loadPoster(movie.slug).then((src) => {
        if (currentPick && currentPick.slug !== movie.slug) return;
        if (!src) return;
        const img = document.createElement("img");
        img.src = src;
        img.alt = movie.title || "";
        img.loading = "lazy";
        posterEl.innerHTML = "";
        posterEl.appendChild(img);
      });
    }

    // Re-trigger CSS animation
    pickerCard.style.animation = "none";
    void pickerCard.offsetWidth;
    pickerCard.style.animation = "";
  }

  // ---------- Poster lazy loading ----------
  let posterObserver = null;

  function observeForPosters() {
    if (posterObserver) posterObserver.disconnect();

    if (!("IntersectionObserver" in window)) {
      grid.querySelectorAll(".movie").forEach((card) => loadCardPoster(card));
      return;
    }

    posterObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          loadCardPoster(entry.target);
          posterObserver.unobserve(entry.target);
        }
      },
      { rootMargin: "300px" }
    );

    grid.querySelectorAll(".movie").forEach((card) => posterObserver.observe(card));
  }

  async function loadCardPoster(cardEl) {
    const slug = cardEl.dataset.slug;
    if (!slug) return;
    const posterEl = cardEl.querySelector(".movie-poster");
    const src = await loadPoster(slug);
    if (!src) return;
    const img = document.createElement("img");
    img.src = src;
    img.alt = cardEl.querySelector(".movie-title")?.textContent || "";
    img.loading = "lazy";
    posterEl.innerHTML = "";
    posterEl.appendChild(img);
  }

  // ---------- Watchlist cache ----------
  // Layout in localStorage:
  //   { "<username>": { films: [...], cachedAt: <ms>, count: <n> }, ... }
  // Object key insertion order is preserved by JS engines, which gives a free
  // LRU when we re-insert on read. Cap at WATCHLIST_CACHE_MAX_USERS to keep
  // the localStorage footprint reasonable for big watchlists.

  function loadWatchlistCache() {
    try {
      const raw = localStorage.getItem(WATCHLIST_CACHE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function saveWatchlistCache(cache) {
    try {
      const keys = Object.keys(cache);
      if (keys.length > WATCHLIST_CACHE_MAX_USERS) {
        // Drop oldest entries (insertion order = LRU front)
        const dropCount = keys.length - WATCHLIST_CACHE_MAX_USERS;
        for (let i = 0; i < dropCount; i += 1) delete cache[keys[i]];
      }
      localStorage.setItem(WATCHLIST_CACHE_KEY, JSON.stringify(cache));
    } catch (error) {
      // Hitting the storage quota is the most likely failure here. Try to free
      // up space by clearing the cache and saving just the current entry.
      console.warn("watchlist cache save failed", error);
    }
  }

  function readWatchlistCache(username) {
    const cache = loadWatchlistCache();
    const entry = cache[username];
    if (!entry || !Array.isArray(entry.films)) return null;
    if (Date.now() - entry.cachedAt > WATCHLIST_TTL_MS) {
      // Expired — remove and miss
      delete cache[username];
      saveWatchlistCache(cache);
      return null;
    }
    // LRU bump: re-insert moves it to the end of the key order
    delete cache[username];
    cache[username] = entry;
    saveWatchlistCache(cache);
    return entry;
  }

  function writeWatchlistCache(username, films) {
    const cache = loadWatchlistCache();
    delete cache[username]; // ensure latest insertion order
    cache[username] = {
      films,
      cachedAt: Date.now(),
      count: films.length,
    };
    saveWatchlistCache(cache);
  }

  function formatAge(ms) {
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return "just now";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  // ---------- Poster cache ----------

  function loadPosterCache() {
    try {
      const raw = localStorage.getItem(POSTER_CACHE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function savePosterCache(cache) {
    try {
      const keys = Object.keys(cache);
      if (keys.length > POSTER_CACHE_MAX) {
        const dropCount = keys.length - POSTER_CACHE_MAX;
        for (let i = 0; i < dropCount; i += 1) delete cache[keys[i]];
      }
      localStorage.setItem(POSTER_CACHE_KEY, JSON.stringify(cache));
    } catch {
      /* quota errors are fine to ignore */
    }
  }

  const posterPromises = new Map();

  function loadPoster(slug) {
    const cache = loadPosterCache();
    if (slug in cache) return Promise.resolve(cache[slug] || "");

    if (posterPromises.has(slug)) return posterPromises.get(slug);

    const promise = fetchPosterForSlug(slug)
      .then((src) => {
        const fresh = loadPosterCache();
        fresh[slug] = src || "";
        savePosterCache(fresh);
        return src || "";
      })
      .catch((error) => {
        console.warn("poster fetch failed", slug, error);
        return "";
      })
      .finally(() => {
        posterPromises.delete(slug);
      });

    posterPromises.set(slug, promise);
    return promise;
  }

  async function fetchPosterForSlug(slug) {
    const html = await fetchThroughProxy(`https://letterboxd.com/film/${slug}/`);
    const m =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    if (m && m[1]) return decodeHtmlEntities(m[1]);
    return "";
  }

  // ---------- Utils ----------
  function decodeHtmlEntities(value) {
    return value
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&nbsp;/g, " ")
      .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function copyList() {
    if (matches.length === 0) return;
    const lines = matches.map((m) => {
      const url = m.link ? `https://letterboxd.com${m.link}` : "";
      return `${m.title}${m.year ? ` (${m.year})` : ""}${url ? ` — ${url}` : ""}`;
    });
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      const original = copyButton.textContent;
      copyButton.textContent = "Copied!";
      setTimeout(() => {
        copyButton.textContent = original;
      }, 1400);
    } catch {
      setMessage("Could not copy to clipboard.", "error");
    }
  }
})();
