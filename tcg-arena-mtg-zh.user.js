// ==UserScript==
// @name         TCG Arena MTG 中文卡图替换 (MTGCH)
// @namespace    https://github.com/claydeck/tcg-arena-mtg-zh
// @version      1.0.0
// @description  通过 MTGCH (大学院废墟) v2 API 将 tcg-arena.fr 上的万智牌卡图替换为简体中文卡图；支持双面牌、异画自动回退、IndexedDB 持久化缓存、速率限制与快捷键临时预览英文。
// @author       claydeck
// @license      MIT
// @homepageURL  https://github.com/claydeck/tcg-arena-mtg-zh
// @supportURL   https://github.com/claydeck/tcg-arena-mtg-zh/issues
// @downloadURL  https://raw.githubusercontent.com/claydeck/tcg-arena-mtg-zh/main/tcg-arena-mtg-zh.user.js
// @updateURL    https://raw.githubusercontent.com/claydeck/tcg-arena-mtg-zh/main/tcg-arena-mtg-zh.user.js
// @match        https://tcg-arena.fr/*
// @connect      mtgch.com
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // 1. Constants & Settings
  // =========================================================================
  const API_BASE = 'https://mtgch.com/api/v2';
  const DB_NAME = 'tcg_arena_mtgch_zhs_cache_v1';
  const DB_STORE = 'cards';

  const CACHE_TTL_OK_MS = 30 * 24 * 60 * 60 * 1000; // 30 days for valid Chinese images
  const CACHE_TTL_EMPTY_MS = 3 * 24 * 60 * 60 * 1000; // 3 days for cards without Chinese images

  // Rate limit: MTGCH /api/v2/card allows 120 req/min/IP.
  // Keep steady-state around 90 req/min (1.5 req/s) with a small burst for snappy UX.
  const MAX_CONCURRENT = 3;
  const BURST_CAPACITY = 6;
  const REFILL_PER_SEC = 1.5;

  const SCRYFALL_IMG_RE =
    /^https?:\/\/cards\.scryfall\.io\/(small|normal|large|png|border_crop)\/(front|back)\/[0-9a-f]\/[0-9a-f]\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|png|webp)(?:\?.*)?$/i;

  const DEFAULT_SETTINGS = {
    enabled: true,
    scope: 'all', // 'all' | 'play_only'
    allowFallback: true,
    quality: 'auto', // 'auto' | 'large'
    altPeek: true,
  };

  function loadSettings() {
    try {
      const saved = GM_getValue('settings', null);
      if (saved && typeof saved === 'object') {
        return { ...DEFAULT_SETTINGS, ...saved };
      }
    } catch (_) {
      // ignore
    }
    return { ...DEFAULT_SETTINGS };
  }

  function saveSettings(next) {
    Object.assign(settings, next);
    try {
      GM_setValue('settings', { ...settings });
    } catch (_) {
      // ignore
    }
  }

  const settings = loadSettings();

  // =========================================================================
  // 2. IndexedDB Cache Layer + Memory Cache
  // =========================================================================
  const memCache = new Map(); // scryfallId -> CacheRecord
  const inFlight = new Map(); // scryfallId -> Promise<CacheRecord | null>
  const cooldownUntil = new Map(); // scryfallId -> timestamp (for transient errors)

  let dbPromise = null;
  let cachedCount = 0;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function dbGet(id) {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const req = tx.objectStore(DB_STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }

  async function dbPut(record) {
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      refreshCacheCount();
    } catch (_) {
      // ignore
    }
  }

  async function dbClear() {
    memCache.clear();
    cooldownUntil.clear();
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // ignore
    }
    cachedCount = 0;
    updateUIStats();
  }

  async function refreshCacheCount() {
    try {
      const db = await openDB();
      const count = await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const req = tx.objectStore(DB_STORE).count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(cachedCount);
      });
      cachedCount = count;
      updateUIStats();
    } catch (_) {
      // ignore
    }
  }

  function isRecordFresh(rec) {
    if (!rec || !rec.updatedAt) return false;
    const age = Date.now() - rec.updatedAt;
    if (rec.status === 'ok') return age < CACHE_TTL_OK_MS;
    return age < CACHE_TTL_EMPTY_MS;
  }

  // =========================================================================
  // 3. HTTP Client (GM_xmlhttpRequest) & Rate-Limited Priority Queue
  // =========================================================================
  function gmGetJson(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        headers: {
          Accept: 'application/json',
        },
        timeout: 15000,
        onload(res) {
          let json = null;
          try {
            json = res.responseText ? JSON.parse(res.responseText) : null;
          } catch (_) {
            json = null;
          }
          resolve({
            status: res.status,
            headers: res.responseHeaders || '',
            data: json,
          });
        },
        onerror(err) {
          reject(err || new Error('Network error'));
        },
        ontimeout() {
          reject(new Error('Request timeout'));
        },
      });
    });
  }

  function parseRetryAfterMs(rawHeaders) {
    if (!rawHeaders) return 0;
    const m = rawHeaders.match(/^retry-after:\s*(\d+)/im);
    if (!m) return 0;
    const sec = parseInt(m[1], 10);
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  }

  // Token bucket + priority queue
  let tokens = BURST_CAPACITY;
  let lastRefill = Date.now();
  let activeRequests = 0;
  let globalBackoffUntil = 0;
  let rateLimitHits = 0;
  let queueTimer = null;
  const requestQueue = []; // Array<{ id, priority, run, resolve, imgs: Set<HTMLImageElement> }>

  function refillTokens() {
    const now = Date.now();
    const elapsedSec = (now - lastRefill) / 1000;
    if (elapsedSec > 0) {
      tokens = Math.min(BURST_CAPACITY, tokens + elapsedSec * REFILL_PER_SEC);
      lastRefill = now;
    }
  }

  function scheduleQueueDrain(delayMs) {
    if (queueTimer) return;
    queueTimer = setTimeout(() => {
      queueTimer = null;
      drainQueue();
    }, Math.max(50, delayMs));
  }

  function drainQueue() {
    updateUIStats();
    if (requestQueue.length === 0) return;

    const now = Date.now();
    if (now < globalBackoffUntil) {
      scheduleQueueDrain(globalBackoffUntil - now);
      return;
    }

    refillTokens();

    while (activeRequests < MAX_CONCURRENT && tokens >= 1 && requestQueue.length > 0) {
      // Pick highest priority task that still has at least one connected <img>
      let pickIdx = -1;
      let bestPriority = -Infinity;
      for (let i = 0; i < requestQueue.length; i++) {
        const task = requestQueue[i];
        // Prune disconnected images from task
        for (const img of task.imgs) {
          if (!img.isConnected) task.imgs.delete(img);
        }
        if (task.imgs.size === 0) {
          // Nobody on screen needs this card right now -> cancel cleanly
          requestQueue.splice(i, 1);
          inFlight.delete(task.id);
          task.resolve(null);
          i--;
          continue;
        }
        if (task.priority > bestPriority) {
          bestPriority = task.priority;
          pickIdx = i;
        }
      }

      if (pickIdx === -1) break;

      const task = requestQueue.splice(pickIdx, 1)[0];
      tokens -= 1;
      activeRequests += 1;
      updateUIStats();

      task
        .run()
        .then((res) => {
          if (res && res.__retryAfter && task.retries < 2) {
            task.retries += 1;
            requestQueue.push(task);
            scheduleQueueDrain(res.__retryAfter - Date.now());
            return;
          }
          task.resolve(res && res.__retryAfter ? null : res);
        })
        .catch(() => task.resolve(null))
        .finally(() => {
          activeRequests -= 1;
          updateUIStats();
          drainQueue();
        });
    }

    if (requestQueue.length > 0 && activeRequests < MAX_CONCURRENT) {
      const waitMs = Math.ceil(((1 - tokens) / REFILL_PER_SEC) * 1000);
      scheduleQueueDrain(waitMs);
    }
  }

  // =========================================================================
  // 4. MTGCH API Parsing & Lookup
  // =========================================================================
  function pickUris(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const small = obj.small || obj.normal || obj.large || null;
    const normal = obj.normal || obj.large || obj.small || null;
    const large = obj.large || obj.normal || obj.small || null;
    if (!small && !normal && !large) return null;
    return { small, normal, large };
  }

  function isZhsUrl(url) {
    return typeof url === 'string' && url.includes('/zhs/');
  }

  function findZhsInVersions(versions, isDfc) {
    let fallbackFront = null;
    let fallbackBack = null;
    if (!Array.isArray(versions)) return { fallbackFront, fallbackBack };

    for (const v of versions) {
      if (!v || !v.has_zhs_image) continue;
      if (!fallbackFront && v.image_uris) {
        const candidate = v.image_uris.normal || v.image_uris.large || v.image_uris.small;
        if (isZhsUrl(candidate)) {
          fallbackFront = pickUris(v.image_uris);
        }
      }
      if (isDfc && !fallbackBack && v.back_image_uris) {
        const candidate = v.back_image_uris.normal || v.back_image_uris.large || v.back_image_uris.small;
        if (isZhsUrl(candidate)) {
          fallbackBack = pickUris(v.back_image_uris);
        }
      }
      if (fallbackFront && (!isDfc || fallbackBack)) break;
    }

    return { fallbackFront, fallbackBack };
  }

  async function fetchCardFromMTGCH(scryfallId) {
    const url = `${API_BASE}/card?scryfall_id=${encodeURIComponent(scryfallId)}&view=1`;
    const res = await gmGetJson(url);

    if (res.status === 429) {
      rateLimitHits += 1;
      const retryMs = parseRetryAfterMs(res.headers) || Math.min(30000, 4000 * Math.pow(2, rateLimitHits - 1));
      globalBackoffUntil = Date.now() + retryMs;
      console.warn(`[TCG Arena MTGCH] 429 rate limited; backing off ${retryMs}ms`);
      return { __retryAfter: globalBackoffUntil };
    }

    if (res.status === 404) {
      const rec = {
        id: scryfallId,
        status: 'not_found',
        exactFront: null,
        exactBack: null,
        fallbackFront: null,
        fallbackBack: null,
        cardName: '',
        updatedAt: Date.now(),
      };
      memCache.set(scryfallId, rec);
      await dbPut(rec);
      return rec;
    }

    if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
      cooldownUntil.set(scryfallId, Date.now() + 20000);
      return null;
    }

    rateLimitHits = 0;
    const data = res.data;
    const isDfc = Boolean(data.is_dfc) || (Array.isArray(data.faces) && data.faces.length > 1);

    let exactFront = null;
    let exactBack = null;
    if (Array.isArray(data.faces)) {
      if (data.faces[0] && data.faces[0].zhs_image_uris) {
        exactFront = pickUris(data.faces[0].zhs_image_uris);
      }
      if (data.faces[1] && data.faces[1].zhs_image_uris) {
        exactBack = pickUris(data.faces[1].zhs_image_uris);
      }
    }

    let { fallbackFront, fallbackBack } = findZhsInVersions(data.versions, isDfc);

    // Edge case: card has >50 printings and none of the first 50 had a Chinese image.
    const needFallbackFront = !exactFront && !fallbackFront;
    const needFallbackBack = isDfc && !exactBack && !fallbackBack;
    if (
      (needFallbackFront || needFallbackBack) &&
      data.oracle_id &&
      typeof data.versions_total === 'number' &&
      Array.isArray(data.versions) &&
      data.versions_total > data.versions.length
    ) {
      try {
        const vRes = await gmGetJson(`${API_BASE}/versions?oracle_id=${encodeURIComponent(data.oracle_id)}`);
        if (vRes.status === 200 && Array.isArray(vRes.data)) {
          const extra = findZhsInVersions(vRes.data, isDfc);
          if (!fallbackFront && extra.fallbackFront) fallbackFront = extra.fallbackFront;
          if (!fallbackBack && extra.fallbackBack) fallbackBack = extra.fallbackBack;
        }
      } catch (_) {
        // ignore secondary lookup failures
      }
    }

    const hasAny = Boolean(exactFront || exactBack || fallbackFront || fallbackBack);
    const rec = {
      id: scryfallId,
      status: hasAny ? 'ok' : 'none',
      exactFront,
      exactBack,
      fallbackFront,
      fallbackBack,
      cardName: data.primary_name || data.faces?.[0]?.name_zhs || data.faces?.[0]?.name || '',
      updatedAt: Date.now(),
    };

    memCache.set(scryfallId, rec);
    await dbPut(rec);
    return rec;
  }

  async function resolveCardRecord(scryfallId, img, priority) {
    // 1. Memory cache
    const mem = memCache.get(scryfallId);
    if (isRecordFresh(mem)) return mem;

    // 2. IndexedDB cache
    const stored = await dbGet(scryfallId);
    if (isRecordFresh(stored)) {
      memCache.set(scryfallId, stored);
      return stored;
    }

    // 3. Cooldown after transient error
    const cd = cooldownUntil.get(scryfallId);
    if (cd && Date.now() < cd) return null;

    // 4. Deduplicate in-flight requests
    if (inFlight.has(scryfallId)) {
      const existingTask = requestQueue.find((t) => t.id === scryfallId);
      if (existingTask) {
        if (img) existingTask.imgs.add(img);
        if (priority > existingTask.priority) existingTask.priority = priority;
      }
      return inFlight.get(scryfallId);
    }

    const promise = new Promise((resolve) => {
      const imgs = new Set();
      if (img) imgs.add(img);
      requestQueue.push({
        id: scryfallId,
        priority,
        retries: 0,
        imgs,
        run: () => fetchCardFromMTGCH(scryfallId),
        resolve,
      });
      drainQueue();
    }).finally(() => {
      inFlight.delete(scryfallId);
    });

    inFlight.set(scryfallId, promise);
    return promise;
  }

  // =========================================================================
  // 5. Image Inspection, Replacement & Peek Handling
  // =========================================================================
  let isAltPeeking = false;
  let replacedOnPage = 0;

  function isPlayPage() {
    return /^\/play(?:\/|$)/i.test(location.pathname);
  }

  function isActiveOnCurrentRoute() {
    if (!settings.enabled) return false;
    if (settings.scope === 'play_only' && !isPlayPage()) return false;
    return true;
  }

  function parseScryfallUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const m = url.match(SCRYFALL_IMG_RE);
    if (!m) return null;
    return {
      size: m[1].toLowerCase(),
      side: m[2].toLowerCase(), // 'front' | 'back'
      id: m[3].toLowerCase(),
    };
  }

  function selectChineseUrl(rec, side, origSize) {
    if (!rec || rec.status !== 'ok') return null;
    const exactUris = side === 'back' ? rec.exactBack : rec.exactFront;
    const fallbackUris = side === 'back' ? rec.fallbackBack : rec.fallbackFront;
    const uris = exactUris || (settings.allowFallback ? fallbackUris : null);
    if (!uris) return null;

    if (settings.quality === 'large') {
      return uris.large || uris.normal || uris.small;
    }
    if (origSize === 'small') return uris.small || uris.normal || uris.large;
    if (origSize === 'large' || origSize === 'png' || origSize === 'border_crop') {
      return uris.large || uris.normal || uris.small;
    }
    return uris.normal || uris.large || uris.small;
  }

  function computePriority(img) {
    // High priority on /play and enlarged previews; medium for visible deck builder cards
    if (isPlayPage()) {
      const rect = img.getBoundingClientRect();
      return rect.width >= 260 ? 100 : 80;
    }
    return 40;
  }

  function attachErrorFallback(img) {
    if (img.dataset.mtgchErrBound === '1') return;
    img.dataset.mtgchErrBound = '1';
    img.addEventListener('error', () => {
      const applied = img.dataset.mtgchAppliedSrc;
      const orig = img.dataset.mtgchOrigSrc;
      if (applied && orig && img.src === applied) {
        img.dataset.mtgchFailedSrc = applied;
        img.src = orig;
      }
    });
  }

  function applyRecordToImg(img, rec, expectedOrigSrc) {
    if (!img.isConnected) return;
    if (img.dataset.mtgchOrigSrc !== expectedOrigSrc) return;

    const side = img.dataset.mtgchSide || 'front';
    const origSize = img.dataset.mtgchSize || 'normal';
    const zhUrl = selectChineseUrl(rec, side, origSize);

    if (!zhUrl || img.dataset.mtgchFailedSrc === zhUrl) {
      if (img.src !== expectedOrigSrc) img.src = expectedOrigSrc;
      delete img.dataset.mtgchAppliedSrc;
      return;
    }

    if (!isActiveOnCurrentRoute() || isAltPeeking) {
      if (img.src !== expectedOrigSrc) img.src = expectedOrigSrc;
      return;
    }

    attachErrorFallback(img);
    img.referrerPolicy = 'no-referrer';
    img.dataset.mtgchAppliedSrc = zhUrl;
    if (img.src !== zhUrl) {
      img.src = zhUrl;
    }
    recountReplaced();
  }

  function processImgNow(img) {
    if (!img || img.tagName !== 'IMG') return;

    const currentSrc = img.getAttribute('src') || img.src || '';
    const appliedSrc = img.dataset.mtgchAppliedSrc || '';
    const storedOrigSrc = img.dataset.mtgchOrigSrc || '';

    // Already showing our applied Chinese image
    if (appliedSrc && (currentSrc === appliedSrc || img.src === appliedSrc)) {
      if (!isActiveOnCurrentRoute() || isAltPeeking) {
        if (storedOrigSrc) img.src = storedOrigSrc;
      }
      return;
    }

    const parsed = parseScryfallUrl(currentSrc);
    if (!parsed) {
      // Changed to a card back, placeholder, or unrelated asset -> clear tracking
      if (storedOrigSrc && currentSrc !== storedOrigSrc) {
        delete img.dataset.mtgchOrigSrc;
        delete img.dataset.mtgchCardId;
        delete img.dataset.mtgchSide;
        delete img.dataset.mtgchSize;
        delete img.dataset.mtgchAppliedSrc;
        delete img.dataset.mtgchFailedSrc;
      }
      return;
    }

    // Track original Scryfall metadata
    if (storedOrigSrc !== currentSrc) {
      img.dataset.mtgchOrigSrc = currentSrc;
      img.dataset.mtgchCardId = parsed.id;
      img.dataset.mtgchSide = parsed.side;
      img.dataset.mtgchSize = parsed.size;
      delete img.dataset.mtgchAppliedSrc;
      delete img.dataset.mtgchFailedSrc;
    }

    if (!isActiveOnCurrentRoute() || isAltPeeking) return;

    // Fast path: in-memory cache hit -> swap synchronously with zero flicker
    const mem = memCache.get(parsed.id);
    if (isRecordFresh(mem)) {
      applyRecordToImg(img, mem, currentSrc);
      return;
    }

    const priority = computePriority(img);
    resolveCardRecord(parsed.id, img, priority).then((rec) => {
      if (rec) applyRecordToImg(img, rec, currentSrc);
    });
  }

  // Use IntersectionObserver outside /play so browsing 30k+ cards in /deck only queries visible cards
  const visibilityObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const img = entry.target;
          visibilityObserver.unobserve(img);
          processImgNow(img);
        }
      }
    },
    { rootMargin: '250px 0px' }
  );

  function scheduleImg(img) {
    if (!img || img.tagName !== 'IMG') return;
    const currentSrc = img.getAttribute('src') || img.src || '';

    // Always inspect immediately on /play, or if already cached in memory, or if currently showing our Chinese image
    if (isPlayPage()) {
      processImgNow(img);
      return;
    }

    const parsed = parseScryfallUrl(currentSrc);
    if (!parsed) {
      processImgNow(img);
      return;
    }

    if (isRecordFresh(memCache.get(parsed.id))) {
      processImgNow(img);
      return;
    }

    visibilityObserver.observe(img);
  }

  function scanAllImages(forceImmediate = false) {
    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      if (forceImmediate) {
        processImgNow(img);
      } else {
        scheduleImg(img);
      }
    }
    recountReplaced();
  }

  function reapplyAllTrackedImages() {
    const imgs = document.querySelectorAll('img[data-mtgch-orig-src]');
    for (const img of imgs) {
      const orig = img.dataset.mtgchOrigSrc;
      const id = img.dataset.mtgchCardId;
      if (!orig || !id) continue;

      if (!isActiveOnCurrentRoute() || isAltPeeking) {
        if (img.src !== orig) img.src = orig;
        continue;
      }

      const mem = memCache.get(id);
      if (isRecordFresh(mem)) {
        applyRecordToImg(img, mem, orig);
      } else {
        scheduleImg(img);
      }
    }
    recountReplaced();
  }

  let recountTimer = null;
  function recountReplaced() {
    if (recountTimer) return;
    recountTimer = setTimeout(() => {
      recountTimer = null;
      const imgs = document.querySelectorAll('img[data-mtgch-applied-src]');
      let count = 0;
      for (const img of imgs) {
        if (img.src === img.dataset.mtgchAppliedSrc) count++;
      }
      replacedOnPage = count;
      updateUIStats();
    }, 150);
  }

  // =========================================================================
  // 6. DOM MutationObserver, SPA Route Hooks & Alt-Peek Shortcut
  // =========================================================================
  const domObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target && m.target.tagName === 'IMG') {
        scheduleImg(m.target);
      } else if (m.type === 'childList') {
        for (const node of m.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.tagName === 'IMG') {
            scheduleImg(node);
          } else if (node.querySelectorAll) {
            const imgs = node.querySelectorAll('img');
            for (const img of imgs) scheduleImg(img);
          }
        }
      }
    }
  });

  function hookRouteChanges() {
    let lastPath = location.pathname;
    const onRouteChange = () => {
      if (location.pathname === lastPath) return;
      lastPath = location.pathname;
      reapplyAllTrackedImages();
      setTimeout(() => scanAllImages(false), 300);
      updateUIStats();
    };

    const origPushState = history.pushState;
    history.pushState = function (...args) {
      const ret = origPushState.apply(this, args);
      onRouteChange();
      return ret;
    };

    const origReplaceState = history.replaceState;
    history.replaceState = function (...args) {
      const ret = origReplaceState.apply(this, args);
      onRouteChange();
      return ret;
    };

    window.addEventListener('popstate', onRouteChange);
  }

  function setupAltPeek() {
    window.addEventListener('keydown', (e) => {
      if (!settings.altPeek || !isActiveOnCurrentRoute()) return;
      if (e.key === 'Alt' && !isAltPeeking) {
        isAltPeeking = true;
        reapplyAllTrackedImages();
        updateUIStats();
      }
    });

    const endPeek = () => {
      if (!isAltPeeking) return;
      isAltPeeking = false;
      reapplyAllTrackedImages();
      updateUIStats();
    };

    window.addEventListener('keyup', (e) => {
      if (e.key === 'Alt') endPeek();
    });
    window.addEventListener('blur', endPeek);
  }

  // =========================================================================
  // 7. Compact Floating Control Panel (Shadow DOM isolated)
  // =========================================================================
  let uiRefs = null;

  function createFloatingUI() {
    const host = document.createElement('div');
    host.id = 'tcg-arena-mtgch-ui-host';
    host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483640;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .wrap { position: relative; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
        .fab {
          display: inline-flex; align-items: center; gap: 6px;
          height: 34px; padding: 0 12px; border-radius: 999px;
          border: 1px solid rgba(255,255,255,0.18);
          background: rgba(20, 24, 34, 0.88); color: #f3f5f8;
          font-size: 12px; font-weight: 600; cursor: pointer;
          box-shadow: 0 4px 16px rgba(0,0,0,0.35);
          backdrop-filter: blur(8px);
          transition: transform .12s ease, background .15s ease;
          user-select: none;
        }
        .fab:hover { background: rgba(30, 36, 52, 0.96); transform: translateY(-1px); }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #34d399; flex-shrink: 0; }
        .dot.off { background: #94a3b8; }
        .dot.peek { background: #fbbf24; }
        .badge {
          display: none; padding: 1px 6px; border-radius: 999px;
          background: #2563eb; color: #fff; font-size: 11px; font-weight: 600;
        }
        .badge.show { display: inline-block; }

        .panel {
          display: none; width: 272px; padding: 14px;
          border-radius: 12px;
          border: 1px solid rgba(255,255,255,0.14);
          background: rgba(17, 21, 30, 0.96); color: #e5e7eb;
          box-shadow: 0 12px 32px rgba(0,0,0,0.5);
          backdrop-filter: blur(12px);
          font-size: 12px; line-height: 1.4;
        }
        .panel.open { display: block; }
        .title {
          display: flex; justify-content: space-between; align-items: center;
          margin-bottom: 10px; padding-bottom: 8px;
          border-bottom: 1px solid rgba(255,255,255,0.1);
          font-size: 13px; font-weight: 700; color: #fff;
        }
        .title small { font-weight: 400; color: #94a3b8; font-size: 11px; }
        .row {
          display: flex; justify-content: space-between; align-items: center;
          padding: 6px 0; gap: 8px;
        }
        .row label { color: #d1d5db; cursor: pointer; }
        input[type="checkbox"] { width: 15px; height: 15px; accent-color: #34d399; cursor: pointer; }
        select {
          background: #1f2937; color: #f3f4f6;
          border: 1px solid rgba(255,255,255,0.16); border-radius: 6px;
          padding: 3px 6px; font-size: 12px; outline: none;
        }
        .stats {
          margin: 8px 0 10px; padding: 8px; border-radius: 8px;
          background: rgba(255,255,255,0.05); color: #cbd5e1;
          display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; text-align: center;
        }
        .stats b { display: block; font-size: 13px; color: #fff; }
        .stats span { font-size: 10px; color: #94a3b8; }
        .actions { display: flex; gap: 8px; }
        .btn {
          flex: 1; padding: 6px 8px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.14);
          background: rgba(255,255,255,0.07); color: #f3f4f6;
          font-size: 12px; cursor: pointer; transition: background .12s ease;
        }
        .btn:hover { background: rgba(255,255,255,0.15); }
        .btn.danger { color: #fca5a5; border-color: rgba(248,113,113,0.3); }
        .btn.danger:hover { background: rgba(248,113,113,0.15); }
        .hint { margin-top: 8px; font-size: 11px; color: #94a3b8; }
      </style>
      <div class="wrap">
        <div class="panel" id="panel">
          <div class="title">
            <span>MTG 中文卡图</span>
            <small>MTGCH v2</small>
          </div>

          <div class="row">
            <label for="opt-enabled">启用中文卡图替换</label>
            <input type="checkbox" id="opt-enabled" />
          </div>

          <div class="row">
            <label for="opt-scope">生效页面</label>
            <select id="opt-scope">
              <option value="all">全部页面 (牌桌+构筑)</option>
              <option value="play_only">仅对战牌桌 (/play)</option>
            </select>
          </div>

          <div class="row">
            <label for="opt-fallback" title="当该异画/系列无中文卡图时，自动使用同牌其他有中文卡图的版本">无中文版自动回退异画</label>
            <input type="checkbox" id="opt-fallback" />
          </div>

          <div class="row">
            <label for="opt-quality">卡图清晰度</label>
            <select id="opt-quality">
              <option value="auto">跟随原图 (推荐)</option>
              <option value="large">高清大图 (large)</option>
            </select>
          </div>

          <div class="row">
            <label for="opt-alt">按住 Alt 临时看英文原图</label>
            <input type="checkbox" id="opt-alt" />
          </div>

          <div class="stats">
            <div><b id="st-replaced">0</b><span>本页已替换</span></div>
            <div><b id="st-cached">0</b><span>本地已缓存</span></div>
            <div><b id="st-queue">0</b><span>查询队列</span></div>
          </div>

          <div class="actions">
            <button class="btn" id="btn-rescan">重新扫描</button>
            <button class="btn danger" id="btn-clear">清空缓存</button>
          </div>

          <div class="hint">仅本地替换卡图，不影响联机同步。</div>
        </div>

        <button class="fab" id="fab" title="点击打开 MTG 中文卡图设置">
          <span class="dot" id="fab-dot"></span>
          <span id="fab-label">中</span>
          <span class="badge" id="fab-badge">0</span>
        </button>
      </div>
    `;

    const $ = (id) => shadow.getElementById(id);
    const panel = $('panel');
    const fab = $('fab');
    const optEnabled = $('opt-enabled');
    const optScope = $('opt-scope');
    const optFallback = $('opt-fallback');
    const optQuality = $('opt-quality');
    const optAlt = $('opt-alt');

    optEnabled.checked = settings.enabled;
    optScope.value = settings.scope;
    optFallback.checked = settings.allowFallback;
    optQuality.value = settings.quality;
    optAlt.checked = settings.altPeek;

    fab.addEventListener('click', () => {
      panel.classList.toggle('open');
      if (panel.classList.contains('open')) refreshCacheCount();
    });

    optEnabled.addEventListener('change', () => {
      saveSettings({ enabled: optEnabled.checked });
      reapplyAllTrackedImages();
      if (settings.enabled) scanAllImages(false);
      updateUIStats();
    });

    optScope.addEventListener('change', () => {
      saveSettings({ scope: optScope.value });
      reapplyAllTrackedImages();
      if (isActiveOnCurrentRoute()) scanAllImages(false);
      updateUIStats();
    });

    optFallback.addEventListener('change', () => {
      saveSettings({ allowFallback: optFallback.checked });
      reapplyAllTrackedImages();
    });

    optQuality.addEventListener('change', () => {
      saveSettings({ quality: optQuality.value });
      reapplyAllTrackedImages();
    });

    optAlt.addEventListener('change', () => {
      saveSettings({ altPeek: optAlt.checked });
      if (!settings.altPeek && isAltPeeking) {
        isAltPeeking = false;
        reapplyAllTrackedImages();
      }
      updateUIStats();
    });

    $('btn-rescan').addEventListener('click', () => {
      scanAllImages(true);
    });

    $('btn-clear').addEventListener('click', async () => {
      await dbClear();
      // Restore originals then re-fetch if active
      const imgs = document.querySelectorAll('img[data-mtgch-orig-src]');
      for (const img of imgs) {
        const orig = img.dataset.mtgchOrigSrc;
        delete img.dataset.mtgchAppliedSrc;
        delete img.dataset.mtgchFailedSrc;
        if (orig) img.src = orig;
      }
      if (isActiveOnCurrentRoute()) scanAllImages(false);
    });

    uiRefs = {
      fabDot: $('fab-dot'),
      fabLabel: $('fab-label'),
      fabBadge: $('fab-badge'),
      stReplaced: $('st-replaced'),
      stCached: $('st-cached'),
      stQueue: $('st-queue'),
      optEnabled,
    };

    updateUIStats();
  }

  function updateUIStats() {
    if (!uiRefs) return;
    const active = isActiveOnCurrentRoute();
    const pending = requestQueue.length + activeRequests;

    uiRefs.fabDot.className = 'dot' + (isAltPeeking ? ' peek' : active ? '' : ' off');
    uiRefs.fabLabel.textContent = isAltPeeking ? 'EN(预览)' : active ? '中' : 'EN';
    uiRefs.fabBadge.textContent = String(pending);
    uiRefs.fabBadge.className = 'badge' + (pending > 0 ? ' show' : '');

    uiRefs.stReplaced.textContent = String(replacedOnPage);
    uiRefs.stCached.textContent = String(cachedCount);
    uiRefs.stQueue.textContent = String(pending);
    uiRefs.optEnabled.checked = settings.enabled;
  }

  function registerMenuCommands() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('切换中文卡图开关', () => {
      saveSettings({ enabled: !settings.enabled });
      reapplyAllTrackedImages();
      if (settings.enabled) scanAllImages(false);
      updateUIStats();
    });
    GM_registerMenuCommand('清空中文卡图本地缓存', () => {
      dbClear();
    });
  }

  // =========================================================================
  // 8. Bootstrap
  // =========================================================================
  function init() {
    createFloatingUI();
    registerMenuCommands();
    hookRouteChanges();
    setupAltPeek();
    refreshCacheCount();

    domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });

    scanAllImages(false);
  }

  if (document.body) {
    init();
  } else {
    window.addEventListener('DOMContentLoaded', init, { once: true });
  }
})();
