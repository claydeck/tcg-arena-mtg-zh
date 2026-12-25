// ==UserScript==
// @name         TCG Arena MTG 中文卡图替换 (MTGCH)
// @namespace    https://github.com/claydeck/tcg-arena-mtg-zh
// @version      1.2.1
// @description  通过 MTGCH (大学院废墟) v2 批量 API 将 tcg-arena.fr 上的万智牌卡图快速替换为简体中文卡图，并在请求前拦截 cards.scryfall.io、全量切换至 MTGCH 图床（含英文镜像加速，解决中国大陆直连加载不出卡图的问题）。
// @author       claydeck
// @license      MIT
// @homepageURL  https://github.com/claydeck/tcg-arena-mtg-zh
// @supportURL   https://github.com/claydeck/tcg-arena-mtg-zh/issues
// @match        https://tcg-arena.fr/*
// @connect      mtgch.com
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // 1. Constants & Settings
  // =========================================================================
  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  const API_BASE = 'https://mtgch.com/api/v2';
  const DB_NAME = 'tcg_arena_mtgch_zhs_cache_v3';
  const DB_STORE = 'cards';

  const CACHE_TTL_OK_MS = 30 * 24 * 60 * 60 * 1000; // 30 days for valid entries
  const CACHE_TTL_EMPTY_MS = 3 * 24 * 60 * 60 * 1000; // 3 days for cards without MTGCH data

  // Batch & Rate limit config:
  // MTGCH /api/v2/result allows 60 req/min/IP; 20 cards/req => up to 1,200 cards/min.
  const BATCH_SIZE = 20;
  const BATCH_DEBOUNCE_MS = 100;
  const MAX_CONCURRENT_HTTP = 2;
  const BURST_TOKENS = 4;
  const REFILL_PER_SEC = 0.85;

  const SCRYFALL_IMG_RE =
    /^https?:\/\/cards\.scryfall\.io\/(small|normal|large|png|border_crop|crop)\/(front|back)\/[0-9a-f]\/[0-9a-f]\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|jpeg|png|webp)(?:\?.*)?$/i;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const DEFAULT_SETTINGS = {
    enabled: true,
    scope: 'all', // 'all' | 'play_only'
    allowFallback: true,
    mirrorFallback: true, // Intercept cards.scryfall.io & fallback to images.mtgch.com/sf/ for mainland China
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
  // 2. Native Image Hook (document-start) to Intercept Scryfall Requests Early
  // =========================================================================
  const imgSrcDesc = Object.getOwnPropertyDescriptor(pageWin.HTMLImageElement.prototype, 'src');
  const origImgSrcSet = imgSrcDesc && imgSrcDesc.set ? imgSrcDesc.set : null;
  const origImgSrcGet = imgSrcDesc && imgSrcDesc.get ? imgSrcDesc.get : null;
  const origSetAttribute = pageWin.Element.prototype.setAttribute;

  const pendingImgsById = new Map(); // scryfallId -> Set<HTMLImageElement>

  function setRawImgSrc(img, url) {
    try {
      if (origImgSrcSet) {
        origImgSrcSet.call(img, url);
        return;
      }
      if (origSetAttribute) {
        origSetAttribute.call(img, 'src', url);
        return;
      }
    } catch (_) {
      // fallback
    }
    img.src = url;
  }

  function getRawImgSrc(img) {
    if (origImgSrcGet) {
      try {
        return origImgSrcGet.call(img) || '';
      } catch (_) {
        // ignore
      }
    }
    return img.getAttribute('src') || img.src || '';
  }

  function trackPendingImg(id, img) {
    let set = pendingImgsById.get(id);
    if (!set) {
      set = new Set();
      pendingImgsById.set(id, set);
    }
    set.add(img);
  }

  function releasePendingImagesToOriginal(id) {
    const set = pendingImgsById.get(id);
    if (!set) return;
    pendingImgsById.delete(id);
    for (const img of set) {
      if (img.dataset.mtgchCardId !== id) continue;
      const orig = img.dataset.mtgchOrigSrc;
      if (orig && getRawImgSrc(img) !== orig) {
        setRawImgSrc(img, orig);
      }
    }
  }

  function clearTrackingDataset(img) {
    delete img.dataset.mtgchOrigSrc;
    delete img.dataset.mtgchCardId;
    delete img.dataset.mtgchSide;
    delete img.dataset.mtgchSize;
    delete img.dataset.mtgchAppliedSrc;
    delete img.dataset.mtgchFailedSrc;
  }

  function isPlayPage() {
    return /^\/play(?:\/|$)/i.test(location.pathname);
  }

  function isChineseActiveOnCurrentRoute() {
    if (!settings.enabled) return false;
    if (settings.scope === 'play_only' && !isPlayPage()) return false;
    return true;
  }

  function shouldInterceptNetwork() {
    return isChineseActiveOnCurrentRoute() || settings.mirrorFallback;
  }

  function handleInterceptedImgSrc(img, rawVal) {
    const val = rawVal == null ? '' : String(rawVal);
    if (!val || !val.includes('cards.scryfall.io')) {
      if (img.dataset && img.dataset.mtgchOrigSrc && val !== img.dataset.mtgchAppliedSrc) {
        clearTrackingDataset(img);
      }
      return false;
    }

    const parsed = parseScryfallUrl(val);
    if (!parsed) return false;

    if (img.dataset.mtgchOrigSrc !== val) {
      img.dataset.mtgchOrigSrc = val;
      img.dataset.mtgchCardId = parsed.id;
      img.dataset.mtgchSide = parsed.side;
      img.dataset.mtgchSize = parsed.size;
      delete img.dataset.mtgchAppliedSrc;
      delete img.dataset.mtgchFailedSrc;
    }

    if (!shouldInterceptNetwork()) return false;

    // Fast path: in-memory cache hit -> swap synchronously before any Scryfall request!
    const mem = memCache.get(parsed.id);
    if (isRecordFresh(mem)) {
      const targetUrl = selectTargetUrl(mem, parsed.side, parsed.size, val);
      if (targetUrl && targetUrl !== val && img.dataset.mtgchFailedSrc !== targetUrl) {
        applyResolvedUrl(img, targetUrl);
        return true;
      }
      return false;
    }

    const cd = cooldownUntil.get(parsed.id);
    if (cd && Date.now() < cd) return false;

    // Defer setting src until MTGCH batch resolves (~200ms) so browser skips blocked cards.scryfall.io!
    trackPendingImg(parsed.id, img);
    enqueueCardId(parsed.id, isHighPriorityImg(img));
    return true;
  }

  function installImageInterceptors() {
    try {
      if (origImgSrcSet && origImgSrcGet) {
        Object.defineProperty(pageWin.HTMLImageElement.prototype, 'src', {
          configurable: true,
          enumerable: true,
          get() {
            return origImgSrcGet.call(this);
          },
          set(val) {
            if (handleInterceptedImgSrc(this, val)) return;
            origImgSrcSet.call(this, val);
          },
        });
      }

      if (origSetAttribute) {
        pageWin.Element.prototype.setAttribute = function (name, val) {
          if (this && this.tagName === 'IMG' && typeof name === 'string' && name.toLowerCase() === 'src') {
            if (handleInterceptedImgSrc(this, val)) return;
          }
          return origSetAttribute.call(this, name, val);
        };
      }
    } catch (err) {
      console.warn('[TCG Arena MTGCH] Failed to install early src interceptor, falling back to DOM observer:', err);
    }
  }

  // =========================================================================
  // 3. IndexedDB + Memory Cache Layer
  // =========================================================================
  const memCache = new Map(); // scryfallId -> CacheRecord
  const cooldownUntil = new Map(); // scryfallId -> timestamp (transient failures only)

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

  async function dbGetMany(ids) {
    const out = new Map();
    if (!ids.length) return out;
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const store = tx.objectStore(DB_STORE);
        for (const id of ids) {
          const req = store.get(id);
          req.onsuccess = () => {
            if (req.result) out.set(id, req.result);
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // ignore
    }
    return out;
  }

  async function dbPutMany(records) {
    if (!records.length) return;
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        const store = tx.objectStore(DB_STORE);
        for (const rec of records) {
          store.put(rec);
        }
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
  // 4. Paced HTTP Client (GM_xmlhttpRequest) with 429 Auto-Retry
  // =========================================================================
  function gmGetJsonRaw(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        headers: { Accept: 'application/json' },
        timeout: 20000,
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

  let tokens = BURST_TOKENS;
  let lastRefill = Date.now();
  let activeHttp = 0;
  let globalBackoffUntil = 0;
  let consecutive429 = 0;
  let httpTimer = null;
  const httpQueue = [];

  function refillTokens() {
    const now = Date.now();
    const elapsedSec = (now - lastRefill) / 1000;
    if (elapsedSec > 0) {
      tokens = Math.min(BURST_TOKENS, tokens + elapsedSec * REFILL_PER_SEC);
      lastRefill = now;
    }
  }

  function scheduleHttpDrain(delayMs) {
    if (httpTimer) return;
    httpTimer = setTimeout(() => {
      httpTimer = null;
      drainHttpQueue();
    }, Math.max(50, delayMs));
  }

  function drainHttpQueue() {
    updateUIStats();
    if (httpQueue.length === 0) return;

    const now = Date.now();
    if (now < globalBackoffUntil) {
      scheduleHttpDrain(globalBackoffUntil - now);
      return;
    }

    refillTokens();

    while (activeHttp < MAX_CONCURRENT_HTTP && tokens >= 1 && httpQueue.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < httpQueue.length; i++) {
        if (httpQueue[i].priority > httpQueue[bestIdx].priority) bestIdx = i;
      }
      const job = httpQueue.splice(bestIdx, 1)[0];
      tokens -= 1;
      activeHttp += 1;
      updateUIStats();

      gmGetJsonRaw(job.url)
        .then((res) => {
          if (res.status === 429 || res.status === 503) {
            consecutive429 += 1;
            const waitMs =
              parseRetryAfterMs(res.headers) ||
              Math.min(25000, 2500 * Math.pow(2, Math.min(consecutive429 - 1, 3)));
            globalBackoffUntil = Date.now() + waitMs;
            if (job.retries < 4) {
              job.retries += 1;
              httpQueue.push(job);
              scheduleHttpDrain(waitMs);
              return;
            }
          } else if (res.status >= 200 && res.status < 500) {
            consecutive429 = 0;
          }
          job.resolve(res);
        })
        .catch(() => {
          if (job.retries < 2) {
            job.retries += 1;
            httpQueue.push(job);
            scheduleHttpDrain(1500);
            return;
          }
          job.resolve({ status: 0, headers: '', data: null });
        })
        .finally(() => {
          activeHttp -= 1;
          updateUIStats();
          drainHttpQueue();
        });
    }

    if (httpQueue.length > 0 && activeHttp < MAX_CONCURRENT_HTTP) {
      const waitMs = Math.ceil(((1 - tokens) / REFILL_PER_SEC) * 1000);
      scheduleHttpDrain(waitMs);
    }
  }

  function pacedGetJson(url, priority = 50) {
    return new Promise((resolve) => {
      httpQueue.push({ url, priority, retries: 0, resolve });
      drainHttpQueue();
    });
  }

  // =========================================================================
  // 5. MTGCH Parsing (Chinese Images + SF Mirror) & Batch Resolution Engine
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

  function isMtgchMirrorUrl(url) {
    return typeof url === 'string' && url.includes('images.mtgch.com/');
  }

  function pickMirrorUris(obj, fallbackSingleUrl) {
    const picked = pickUris(obj);
    if (picked && isMtgchMirrorUrl(picked.normal || picked.large || picked.small)) {
      return picked;
    }
    if (isMtgchMirrorUrl(fallbackSingleUrl)) {
      return { small: fallbackSingleUrl, normal: fallbackSingleUrl, large: fallbackSingleUrl };
    }
    return null;
  }

  function extractFaceUrisFromResultItem(item) {
    if (!item || typeof item !== 'object') {
      return { front: null, back: null, sfFront: null, sfBack: null };
    }

    let front = pickUris(item.zhs_image_uris);
    if (!front && isZhsUrl(item.zhs_image_url)) {
      front = { small: item.zhs_image_url, normal: item.zhs_image_url, large: item.zhs_image_url };
    }
    const sfFront = pickMirrorUris(item.image_uris, item.image_url);

    let back = null;
    let sfBack = null;
    if (Array.isArray(item.other_faces) && item.other_faces.length > 0) {
      const f1 = item.other_faces[0];
      if (f1) {
        back = pickUris(f1.zhs_image_uris);
        if (!back && isZhsUrl(f1.zhs_image_url)) {
          back = { small: f1.zhs_image_url, normal: f1.zhs_image_url, large: f1.zhs_image_url };
        }
        sfBack = pickMirrorUris(f1.image_uris, f1.image_url);
      }
    }

    return { front, back, sfFront, sfBack };
  }

  function findZhsInVersions(versions, isDfc) {
    let fallbackFront = null;
    let fallbackBack = null;
    if (!Array.isArray(versions)) return { fallbackFront, fallbackBack };

    for (const v of versions) {
      if (!v || !v.has_zhs_image) continue;
      if (!fallbackFront && v.image_uris) {
        const c = v.image_uris.normal || v.image_uris.large || v.image_uris.small;
        if (isZhsUrl(c)) fallbackFront = pickUris(v.image_uris);
      }
      if (isDfc && !fallbackBack && v.back_image_uris) {
        const c = v.back_image_uris.normal || v.back_image_uris.large || v.back_image_uris.small;
        if (isZhsUrl(c)) fallbackBack = pickUris(v.back_image_uris);
      }
      if (fallbackFront && (!isDfc || fallbackBack)) break;
    }

    return { fallbackFront, fallbackBack };
  }

  async function fetchSingleCardFallback(scryfallId, priority) {
    const url = `${API_BASE}/card?scryfall_id=${encodeURIComponent(scryfallId)}&view=1`;
    const res = await pacedGetJson(url, priority);

    if (res.status === 404 || res.status === 422) {
      return {
        id: scryfallId,
        status: 'not_found',
        exactFront: null,
        exactBack: null,
        fallbackFront: null,
        fallbackBack: null,
        sfFront: null,
        sfBack: null,
        cardName: '',
        updatedAt: Date.now(),
      };
    }

    if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
      cooldownUntil.set(scryfallId, Date.now() + 15000);
      return null;
    }

    const data = res.data;
    const isDfc = Boolean(data.is_dfc) || (Array.isArray(data.faces) && data.faces.length > 1);
    const f0 = Array.isArray(data.faces) ? data.faces[0] : null;
    const f1 = Array.isArray(data.faces) ? data.faces[1] : null;
    const exactFront = f0 ? pickUris(f0.zhs_image_uris) : null;
    const exactBack = f1 ? pickUris(f1.zhs_image_uris) : null;
    const sfFront = f0 ? pickMirrorUris(f0.image_uris, null) : null;
    const sfBack = f1 ? pickMirrorUris(f1.image_uris, null) : null;
    let { fallbackFront, fallbackBack } = findZhsInVersions(data.versions, isDfc);

    if (!exactFront && !fallbackFront && data.oracle_id && data.versions_total > (data.versions?.length || 0)) {
      const vRes = await pacedGetJson(`${API_BASE}/versions?oracle_id=${encodeURIComponent(data.oracle_id)}`, priority);
      if (vRes.status === 200 && Array.isArray(vRes.data)) {
        const extra = findZhsInVersions(vRes.data, isDfc);
        if (!fallbackFront && extra.fallbackFront) fallbackFront = extra.fallbackFront;
        if (!fallbackBack && extra.fallbackBack) fallbackBack = extra.fallbackBack;
      }
    }

    const hasAny = Boolean(exactFront || exactBack || fallbackFront || fallbackBack || sfFront || sfBack);
    return {
      id: scryfallId,
      status: hasAny ? 'ok' : 'none',
      exactFront,
      exactBack,
      fallbackFront,
      fallbackBack,
      sfFront,
      sfBack,
      cardName: data.primary_name || f0?.name_zhs || f0?.name || '',
      updatedAt: Date.now(),
    };
  }

  // Batch collector & synchronous deduplication
  const inFlightIds = new Set();
  const pendingHigh = new Set();
  const pendingLow = new Set();
  let batchDebounceTimer = null;

  function enqueueCardId(scryfallId, highPriority) {
    if (!UUID_RE.test(scryfallId)) return;
    if (isRecordFresh(memCache.get(scryfallId))) return;
    const cd = cooldownUntil.get(scryfallId);
    if (cd && Date.now() < cd) return;

    if (inFlightIds.has(scryfallId)) {
      if (highPriority && pendingLow.has(scryfallId)) {
        pendingLow.delete(scryfallId);
        pendingHigh.add(scryfallId);
      }
      return;
    }

    inFlightIds.add(scryfallId);
    if (highPriority) {
      pendingHigh.add(scryfallId);
    } else {
      pendingLow.add(scryfallId);
    }

    updateUIStats();

    if (pendingHigh.size + pendingLow.size >= BATCH_SIZE) {
      if (batchDebounceTimer) {
        clearTimeout(batchDebounceTimer);
        batchDebounceTimer = null;
      }
      flushPendingIds();
    } else if (!batchDebounceTimer) {
      batchDebounceTimer = setTimeout(() => {
        batchDebounceTimer = null;
        flushPendingIds();
      }, BATCH_DEBOUNCE_MS);
    }
  }

  async function flushPendingIds() {
    if (pendingHigh.size === 0 && pendingLow.size === 0) return;

    const highList = Array.from(pendingHigh);
    const lowList = Array.from(pendingLow);
    pendingHigh.clear();
    pendingLow.clear();

    const ordered = [...highList, ...lowList];
    const highSet = new Set(highList);

    const storedMap = await dbGetMany(ordered);
    const needFetchHigh = [];
    const needFetchLow = [];

    for (const id of ordered) {
      const rec = storedMap.get(id);
      if (isRecordFresh(rec)) {
        memCache.set(id, rec);
        inFlightIds.delete(id);
        applyRecordToMatchingImages(id, rec);
      } else if (highSet.has(id)) {
        needFetchHigh.push(id);
      } else {
        needFetchLow.push(id);
      }
    }

    updateUIStats();

    const chunks = [];
    for (let i = 0; i < needFetchHigh.length; i += BATCH_SIZE) {
      chunks.push({ ids: needFetchHigh.slice(i, i + BATCH_SIZE), priority: 80 });
    }
    for (let i = 0; i < needFetchLow.length; i += BATCH_SIZE) {
      chunks.push({ ids: needFetchLow.slice(i, i + BATCH_SIZE), priority: 40 });
    }

    for (const chunk of chunks) {
      fetchBatchFromMTGCH(chunk.ids, chunk.priority);
    }
  }

  async function fetchBatchFromMTGCH(ids, priority) {
    if (!ids.length) return;
    const recordsToSave = [];

    try {
      const q = ids.map((id) => `scryfall_id:${id}`).join(' OR ');
      const url = `${API_BASE}/result?q=${encodeURIComponent(q)}&include_extras=true&unique=id&view=1&page_size=50`;
      const res = await pacedGetJson(url, priority);

      if (res.status !== 200 || !res.data || !Array.isArray(res.data.items)) {
        console.warn(`[TCG Arena MTGCH] Batch query returned HTTP ${res.status}; falling back per-card.`);
        for (const id of ids) {
          const rec = await fetchSingleCardFallback(id, priority);
          if (rec) {
            memCache.set(id, rec);
            recordsToSave.push(rec);
            applyRecordToMatchingImages(id, rec);
          } else {
            releasePendingImagesToOriginal(id);
          }
          inFlightIds.delete(id);
        }
        await dbPutMany(recordsToSave);
        updateUIStats();
        return;
      }

      const byId = new Map();
      for (const item of res.data.items) {
        if (item && typeof item.id === 'string') {
          byId.set(item.id.toLowerCase(), item);
        }
      }

      const draftById = new Map();
      const missingIds = [];
      const oracleFallbackNeeded = new Map();

      for (const id of ids) {
        const item = byId.get(id);
        if (!item) {
          missingIds.push(id);
          continue;
        }

        const isDfc = Boolean(item.is_double_faced) || (Array.isArray(item.other_faces) && item.other_faces.length > 0);
        const { front: exactFront, back: exactBack, sfFront, sfBack } = extractFaceUrisFromResultItem(item);
        const oracleId = typeof item.oracle_id === 'string' ? item.oracle_id.toLowerCase() : '';

        const draft = {
          id,
          oracleId,
          isDfc,
          exactFront,
          exactBack,
          fallbackFront: null,
          fallbackBack: null,
          sfFront,
          sfBack,
          cardName: item.name_zhs || item.name_atomic || item.name || '',
        };
        draftById.set(id, draft);

        if (exactFront && (!isDfc || exactBack)) {
          const rec = {
            id,
            status: 'ok',
            exactFront,
            exactBack,
            fallbackFront: null,
            fallbackBack: null,
            sfFront,
            sfBack,
            cardName: draft.cardName,
            updatedAt: Date.now(),
          };
          memCache.set(id, rec);
          recordsToSave.push(rec);
          inFlightIds.delete(id);
          applyRecordToMatchingImages(id, rec);
          draftById.delete(id);
        } else if (oracleId && UUID_RE.test(oracleId)) {
          if (!oracleFallbackNeeded.has(oracleId)) {
            oracleFallbackNeeded.set(oracleId, new Set());
          }
          oracleFallbackNeeded.get(oracleId).add(id);
        }
      }

      // Step 2: Single batch oracle_id fallback for cards without exact-printing Chinese image
      if (oracleFallbackNeeded.size > 0) {
        const oracleIds = Array.from(oracleFallbackNeeded.keys());
        const oq = oracleIds.map((oid) => `oracle_id:${oid}`).join(' OR ');
        const fallbackUrl = `${API_BASE}/result?q=${encodeURIComponent(oq)}&include_extras=true&unique=oracle_id&prefer=default,chinese&view=1&page_size=50`;
        const fRes = await pacedGetJson(fallbackUrl, priority);

        if (fRes.status === 200 && fRes.data && Array.isArray(fRes.data.items)) {
          for (const item of fRes.data.items) {
            if (!item || typeof item.oracle_id !== 'string') continue;
            const targetIds = oracleFallbackNeeded.get(item.oracle_id.toLowerCase());
            if (!targetIds) continue;
            const { front, back } = extractFaceUrisFromResultItem(item);
            for (const tid of targetIds) {
              const draft = draftById.get(tid);
              if (!draft) continue;
              if (!draft.fallbackFront && front) draft.fallbackFront = front;
              if (!draft.fallbackBack && back) draft.fallbackBack = back;
            }
          }
        }
      }

      for (const [id, draft] of draftById.entries()) {
        const hasAny = Boolean(
          draft.exactFront || draft.exactBack || draft.fallbackFront || draft.fallbackBack || draft.sfFront || draft.sfBack
        );
        const rec = {
          id,
          status: hasAny ? 'ok' : 'none',
          exactFront: draft.exactFront,
          exactBack: draft.exactBack,
          fallbackFront: draft.fallbackFront,
          fallbackBack: draft.fallbackBack,
          sfFront: draft.sfFront,
          sfBack: draft.sfBack,
          cardName: draft.cardName,
          updatedAt: Date.now(),
        };
        memCache.set(id, rec);
        recordsToSave.push(rec);
        inFlightIds.delete(id);
        applyRecordToMatchingImages(id, rec);
      }

      for (const id of missingIds) {
        const rec = await fetchSingleCardFallback(id, priority);
        if (rec) {
          memCache.set(id, rec);
          recordsToSave.push(rec);
          applyRecordToMatchingImages(id, rec);
        } else {
          releasePendingImagesToOriginal(id);
        }
        inFlightIds.delete(id);
      }

      await dbPutMany(recordsToSave);
    } catch (err) {
      console.warn('[TCG Arena MTGCH] Batch error:', err);
      for (const id of ids) {
        if (inFlightIds.has(id)) {
          cooldownUntil.set(id, Date.now() + 10000);
          inFlightIds.delete(id);
        }
        releasePendingImagesToOriginal(id);
      }
    } finally {
      updateUIStats();
    }
  }

  // =========================================================================
  // 6. Image Resolution, Replacement & Peek Handling
  // =========================================================================
  let isAltPeeking = false;
  let replacedOnPage = 0;
  let totalCardsOnPage = 0;

  function parseScryfallUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const m = url.match(SCRYFALL_IMG_RE);
    if (!m) return null;
    return {
      size: m[1].toLowerCase(),
      side: m[2].toLowerCase(),
      id: m[3].toLowerCase(),
    };
  }

  function pickSizeFromUris(uris, origSize) {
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

  function selectTargetUrl(rec, side, origSize, origSrc) {
    if (!rec || rec.status !== 'ok') return origSrc;

    const sfUris = side === 'back' ? rec.sfBack : rec.sfFront;

    // If Chinese disabled on current route or Alt-peeking English -> use MTGCH /sf/ mirror if mirrorFallback is ON
    if (!isChineseActiveOnCurrentRoute() || isAltPeeking) {
      if (settings.mirrorFallback && sfUris) {
        return pickSizeFromUris(sfUris, origSize) || origSrc;
      }
      return origSrc;
    }

    const exactUris = side === 'back' ? rec.exactBack : rec.exactFront;
    const fallbackUris = side === 'back' ? rec.fallbackBack : rec.fallbackFront;
    const zhsUris = exactUris || (settings.allowFallback ? fallbackUris : null);

    if (zhsUris) {
      return pickSizeFromUris(zhsUris, origSize) || origSrc;
    }

    if (settings.mirrorFallback && sfUris) {
      return pickSizeFromUris(sfUris, origSize) || origSrc;
    }

    return origSrc;
  }

  function isHighPriorityImg(img) {
    if (!img.isConnected) return true;
    if (isPlayPage()) return true;
    if (img.closest && img.closest('[id^="decklist-"], .card-element')) return true;
    const rect = img.getBoundingClientRect();
    return rect.width > 0 && rect.top < window.innerHeight + 300 && rect.bottom > -300;
  }

  function attachErrorFallback(img) {
    if (img.dataset.mtgchErrBound === '1') return;
    img.dataset.mtgchErrBound = '1';
    img.addEventListener('error', () => {
      const applied = img.dataset.mtgchAppliedSrc;
      const orig = img.dataset.mtgchOrigSrc;
      const id = img.dataset.mtgchCardId;
      const side = img.dataset.mtgchSide || 'front';
      const origSize = img.dataset.mtgchSize || 'normal';
      const current = getRawImgSrc(img);
      if (!applied || !orig || current !== applied) return;

      img.dataset.mtgchFailedSrc = applied;

      if (applied.includes('/zhs/') && settings.mirrorFallback && id) {
        const rec = memCache.get(id);
        const sfUris = rec ? (side === 'back' ? rec.sfBack : rec.sfFront) : null;
        const sfUrl = pickSizeFromUris(sfUris, origSize);
        if (sfUrl && sfUrl !== applied) {
          img.dataset.mtgchAppliedSrc = sfUrl;
          setRawImgSrc(img, sfUrl);
          recountReplaced();
          return;
        }
      }

      delete img.dataset.mtgchAppliedSrc;
      setRawImgSrc(img, orig);
      recountReplaced();
    });
  }

  function applyResolvedUrl(img, targetUrl) {
    attachErrorFallback(img);
    img.referrerPolicy = 'no-referrer';
    img.dataset.mtgchAppliedSrc = targetUrl;
    if (getRawImgSrc(img) !== targetUrl) {
      setRawImgSrc(img, targetUrl);
    }
  }

  function applyRecordToImg(img, rec, expectedId) {
    if (!img) return;
    if (expectedId && img.dataset.mtgchCardId !== expectedId) return;
    const origSrc = img.dataset.mtgchOrigSrc;
    if (!origSrc) return;

    const side = img.dataset.mtgchSide || 'front';
    const origSize = img.dataset.mtgchSize || 'normal';
    const targetUrl = selectTargetUrl(rec, side, origSize, origSrc);

    if (!targetUrl || targetUrl === origSrc || img.dataset.mtgchFailedSrc === targetUrl) {
      delete img.dataset.mtgchAppliedSrc;
      if (getRawImgSrc(img) !== origSrc) {
        setRawImgSrc(img, origSrc);
      }
      return;
    }

    applyResolvedUrl(img, targetUrl);
  }

  function applyRecordToMatchingImages(scryfallId, rec) {
    const pendingSet = pendingImgsById.get(scryfallId);
    if (pendingSet) {
      pendingImgsById.delete(scryfallId);
      for (const img of pendingSet) {
        applyRecordToImg(img, rec, scryfallId);
      }
    }

    if (document.body) {
      const imgs = document.querySelectorAll(`img[data-mtgch-card-id="${scryfallId}"]`);
      for (const img of imgs) {
        applyRecordToImg(img, rec, scryfallId);
      }
    }
    recountReplaced();
  }

  function processImg(img) {
    if (!img || img.tagName !== 'IMG') return;

    const currentSrc = getRawImgSrc(img);
    const appliedSrc = img.dataset.mtgchAppliedSrc || '';
    const storedOrigSrc = img.dataset.mtgchOrigSrc || '';

    if (appliedSrc && currentSrc === appliedSrc) {
      if (!shouldInterceptNetwork()) {
        if (storedOrigSrc) setRawImgSrc(img, storedOrigSrc);
        delete img.dataset.mtgchAppliedSrc;
      }
      return;
    }

    if (!currentSrc && storedOrigSrc && img.dataset.mtgchCardId) {
      const mem = memCache.get(img.dataset.mtgchCardId);
      if (isRecordFresh(mem)) {
        applyRecordToImg(img, mem, img.dataset.mtgchCardId);
      } else {
        trackPendingImg(img.dataset.mtgchCardId, img);
        enqueueCardId(img.dataset.mtgchCardId, isHighPriorityImg(img));
      }
      return;
    }

    const parsed = parseScryfallUrl(currentSrc);
    if (!parsed) {
      if (storedOrigSrc && currentSrc && currentSrc !== storedOrigSrc) {
        clearTrackingDataset(img);
      }
      return;
    }

    if (storedOrigSrc !== currentSrc) {
      img.dataset.mtgchOrigSrc = currentSrc;
      img.dataset.mtgchCardId = parsed.id;
      img.dataset.mtgchSide = parsed.side;
      img.dataset.mtgchSize = parsed.size;
      delete img.dataset.mtgchAppliedSrc;
      delete img.dataset.mtgchFailedSrc;
    }

    if (!shouldInterceptNetwork()) return;

    const mem = memCache.get(parsed.id);
    if (isRecordFresh(mem)) {
      applyRecordToImg(img, mem, parsed.id);
      return;
    }

    trackPendingImg(parsed.id, img);
    enqueueCardId(parsed.id, isHighPriorityImg(img));
  }

  function scanAllImages() {
    if (!document.body) return;
    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      processImg(img);
    }
    recountReplaced();
  }

  function reapplyAllTrackedImages() {
    if (!document.body) return;
    const imgs = document.querySelectorAll('img[data-mtgch-orig-src]');
    for (const img of imgs) {
      const orig = img.dataset.mtgchOrigSrc;
      const id = img.dataset.mtgchCardId;
      if (!orig || !id) continue;

      if (!shouldInterceptNetwork()) {
        delete img.dataset.mtgchAppliedSrc;
        if (getRawImgSrc(img) !== orig) setRawImgSrc(img, orig);
        continue;
      }

      const mem = memCache.get(id);
      if (isRecordFresh(mem)) {
        applyRecordToImg(img, mem, id);
      } else {
        trackPendingImg(id, img);
        enqueueCardId(id, isHighPriorityImg(img));
      }
    }
    recountReplaced();
  }

  let recountTimer = null;
  function recountReplaced() {
    if (!document.body || recountTimer) return;
    recountTimer = setTimeout(() => {
      recountTimer = null;
      const tracked = document.querySelectorAll('img[data-mtgch-orig-src]');
      let replaced = 0;
      for (const img of tracked) {
        const applied = img.dataset.mtgchAppliedSrc;
        if (applied && getRawImgSrc(img) === applied && applied.includes('images.mtgch.com/')) {
          replaced += 1;
        }
      }
      totalCardsOnPage = tracked.length;
      replacedOnPage = replaced;
      updateUIStats();
    }, 120);
  }

  // =========================================================================
  // 7. DOM MutationObserver, Safety Sweep, SPA Route Hooks & Alt-Peek
  // =========================================================================
  const domObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target && m.target.tagName === 'IMG') {
        processImg(m.target);
      } else if (m.type === 'childList') {
        for (const node of m.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.tagName === 'IMG') {
            processImg(node);
          } else if (node.querySelectorAll) {
            const imgs = node.querySelectorAll('img');
            for (const img of imgs) processImg(img);
          }
        }
      }
    }
    recountReplaced();
  });

  function hookRouteChanges() {
    let lastPath = location.pathname;
    const onRouteChange = () => {
      if (location.pathname === lastPath) return;
      lastPath = location.pathname;
      reapplyAllTrackedImages();
      setTimeout(scanAllImages, 250);
      setTimeout(scanAllImages, 1000);
      updateUIStats();
    };

    const origPushState = pageWin.history.pushState;
    pageWin.history.pushState = function (...args) {
      const ret = origPushState.apply(this, args);
      onRouteChange();
      return ret;
    };

    const origReplaceState = pageWin.history.replaceState;
    pageWin.history.replaceState = function (...args) {
      const ret = origReplaceState.apply(this, args);
      onRouteChange();
      return ret;
    };

    window.addEventListener('popstate', onRouteChange);
  }

  function setupAltPeek() {
    window.addEventListener(
      'keydown',
      (e) => {
        if (!settings.altPeek || !isChineseActiveOnCurrentRoute()) return;
        if (e.key === 'Alt' && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
          // Prevent Windows Chrome/Edge from moving focus to the browser menu bar on Alt release
          e.preventDefault();
          if (!isAltPeeking) {
            isAltPeeking = true;
            reapplyAllTrackedImages();
            updateUIStats();
          }
        }
      },
      true
    );

    const endPeek = () => {
      if (!isAltPeeking) return;
      isAltPeeking = false;
      reapplyAllTrackedImages();
      updateUIStats();
    };

    window.addEventListener(
      'keyup',
      (e) => {
        if (e.key === 'Alt' && isAltPeeking) {
          e.preventDefault();
          endPeek();
        }
      },
      true
    );
    window.addEventListener('blur', endPeek);
  }

  function startSafetySweep() {
    setInterval(() => {
      if (!shouldInterceptNetwork() || isAltPeeking) return;
      const imgs = document.querySelectorAll('img[src*="cards.scryfall.io"]');
      for (const img of imgs) {
        processImg(img);
      }
    }, 1500);
  }

  // =========================================================================
  // 8. Compact Floating Control Panel (Shadow DOM isolated)
  // =========================================================================
  let uiRefs = null;

  function createFloatingUI() {
    const host = document.createElement('div');
    host.id = 'tcg-arena-mtgch-ui-host';
    host.style.cssText =
      'position:fixed;right:14px;bottom:14px;z-index:2147483640;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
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
          display: none; width: 296px; padding: 14px;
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
            <small>v1.2.1 · MTGCH</small>
          </div>

          <div class="row">
            <label for="opt-enabled">启用中文卡图替换</label>
            <input type="checkbox" id="opt-enabled" />
          </div>

          <div class="row">
            <label for="opt-mirror" title="拦截 cards.scryfall.io 请求，无中文图或按 Alt 看英文时自动走 MTGCH 英文图床镜像（解决大陆直连加载不出卡图）">大陆直连镜像加速 (全走 MTGCH)</label>
            <input type="checkbox" id="opt-mirror" />
          </div>

          <div class="row">
            <label for="opt-scope">中文生效页面</label>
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
            <label for="opt-alt">按住 Alt 临时看英文图</label>
            <input type="checkbox" id="opt-alt" />
          </div>

          <div class="stats">
            <div><b id="st-replaced">0/0</b><span>本页已加速/换图</span></div>
            <div><b id="st-cached">0</b><span>本地已缓存</span></div>
            <div><b id="st-queue">0</b><span>查询中</span></div>
          </div>

          <div class="actions">
            <button class="btn" id="btn-rescan">重新扫描</button>
            <button class="btn danger" id="btn-clear">清空缓存</button>
          </div>

          <div class="hint">仅本地替换卡图，不影响联机同步。请保持网站语言为 English。</div>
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
    const optMirror = $('opt-mirror');
    const optScope = $('opt-scope');
    const optFallback = $('opt-fallback');
    const optQuality = $('opt-quality');
    const optAlt = $('opt-alt');

    optEnabled.checked = settings.enabled;
    optMirror.checked = settings.mirrorFallback;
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
      if (shouldInterceptNetwork()) scanAllImages();
      updateUIStats();
    });

    optMirror.addEventListener('change', () => {
      saveSettings({ mirrorFallback: optMirror.checked });
      reapplyAllTrackedImages();
      if (shouldInterceptNetwork()) scanAllImages();
      updateUIStats();
    });

    optScope.addEventListener('change', () => {
      saveSettings({ scope: optScope.value });
      reapplyAllTrackedImages();
      if (shouldInterceptNetwork()) scanAllImages();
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
      cooldownUntil.clear();
      scanAllImages();
    });

    $('btn-clear').addEventListener('click', async () => {
      await dbClear();
      const imgs = document.querySelectorAll('img[data-mtgch-orig-src]');
      for (const img of imgs) {
        const orig = img.dataset.mtgchOrigSrc;
        delete img.dataset.mtgchAppliedSrc;
        delete img.dataset.mtgchFailedSrc;
        if (orig) setRawImgSrc(img, orig);
      }
      recountReplaced();
      if (shouldInterceptNetwork()) scanAllImages();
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
    const active = isChineseActiveOnCurrentRoute();
    const pending = inFlightIds.size;

    uiRefs.fabDot.className = 'dot' + (isAltPeeking ? ' peek' : active ? '' : ' off');
    uiRefs.fabLabel.textContent = isAltPeeking ? 'EN(预览)' : active ? '中' : settings.mirrorFallback ? 'EN(镜像)' : 'EN';
    uiRefs.fabBadge.textContent = String(pending);
    uiRefs.fabBadge.className = 'badge' + (pending > 0 ? ' show' : '');

    uiRefs.stReplaced.textContent = `${replacedOnPage}/${totalCardsOnPage}`;
    uiRefs.stCached.textContent = String(cachedCount);
    uiRefs.stQueue.textContent = String(pending);
    uiRefs.optEnabled.checked = settings.enabled;
  }

  function registerMenuCommands() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('切换中文卡图开关', () => {
      saveSettings({ enabled: !settings.enabled });
      reapplyAllTrackedImages();
      if (shouldInterceptNetwork()) scanAllImages();
      updateUIStats();
    });
    GM_registerMenuCommand('清空中文卡图本地缓存', () => {
      dbClear();
    });
  }

  // =========================================================================
  // 9. Bootstrap
  // =========================================================================
  installImageInterceptors();

  function initDOM() {
    if (!document.body) return;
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

    scanAllImages();
    startSafetySweep();
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initDOM, { once: true });
  } else {
    initDOM();
  }
})();
