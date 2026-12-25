// ==UserScript==
// @name         TCG Arena MTG 中文卡图替换 (MTGCH)
// @namespace    https://github.com/claydeck/tcg-arena-mtg-zh
// @version      1.1.0
// @description  通过 MTGCH (大学院废墟) v2 批量 API 将 tcg-arena.fr 上的万智牌卡图快速替换为简体中文卡图；支持双面牌、异画自动回退、IndexedDB 持久化缓存与快捷键临时预览英文。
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
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // 1. Constants & Settings
  // =========================================================================
  const API_BASE = 'https://mtgch.com/api/v2';
  const DB_NAME = 'tcg_arena_mtgch_zhs_cache_v2';
  const DB_STORE = 'cards';

  const CACHE_TTL_OK_MS = 30 * 24 * 60 * 60 * 1000; // 30 days for valid Chinese images
  const CACHE_TTL_EMPTY_MS = 3 * 24 * 60 * 60 * 1000; // 3 days for cards without Chinese images

  // Batch & Rate limit config:
  // MTGCH /api/v2/result allows 60 req/min/IP; 20 cards/req => up to 1,200 cards/min.
  const BATCH_SIZE = 20;
  const BATCH_DEBOUNCE_MS = 100;
  const MAX_CONCURRENT_HTTP = 2;
  const BURST_TOKENS = 4;
  const REFILL_PER_SEC = 0.85; // ~51 req/min steady-state, safely below 60 req/min

  const SCRYFALL_IMG_RE =
    /^https?:\/\/cards\.scryfall\.io\/(small|normal|large|png|border_crop)\/(front|back)\/[0-9a-f]\/[0-9a-f]\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|jpeg|png|webp)(?:\?.*)?$/i;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  // 2. IndexedDB + Memory Cache Layer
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
  // 3. Paced HTTP Client (GM_xmlhttpRequest) with 429 Auto-Retry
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
  const httpQueue = []; // Array<{ url, priority, retries, resolve }>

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
  // 4. MTGCH Parsing & Batch Resolution Engine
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

  function extractFaceUrisFromResultItem(item) {
    if (!item || typeof item !== 'object') return { front: null, back: null };

    let front = pickUris(item.zhs_image_uris);
    if (!front && isZhsUrl(item.zhs_image_url)) {
      front = { small: item.zhs_image_url, normal: item.zhs_image_url, large: item.zhs_image_url };
    }

    let back = null;
    if (Array.isArray(item.other_faces) && item.other_faces.length > 0) {
      const f1 = item.other_faces[0];
      if (f1) {
        back = pickUris(f1.zhs_image_uris);
        if (!back && isZhsUrl(f1.zhs_image_url)) {
          back = { small: f1.zhs_image_url, normal: f1.zhs_image_url, large: f1.zhs_image_url };
        }
      }
    }

    return { front, back };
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

  // Fallback single-card lookup (used only when an ID wasn't returned by /api/v2/result)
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
    const exactFront = Array.isArray(data.faces) && data.faces[0] ? pickUris(data.faces[0].zhs_image_uris) : null;
    const exactBack = Array.isArray(data.faces) && data.faces[1] ? pickUris(data.faces[1].zhs_image_uris) : null;
    let { fallbackFront, fallbackBack } = findZhsInVersions(data.versions, isDfc);

    if ((!exactFront && !fallbackFront) && data.oracle_id && data.versions_total > (data.versions?.length || 0)) {
      const vRes = await pacedGetJson(`${API_BASE}/versions?oracle_id=${encodeURIComponent(data.oracle_id)}`, priority);
      if (vRes.status === 200 && Array.isArray(vRes.data)) {
        const extra = findZhsInVersions(vRes.data, isDfc);
        if (!fallbackFront && extra.fallbackFront) fallbackFront = extra.fallbackFront;
        if (!fallbackBack && extra.fallbackBack) fallbackBack = extra.fallbackBack;
      }
    }

    const hasAny = Boolean(exactFront || exactBack || fallbackFront || fallbackBack);
    return {
      id: scryfallId,
      status: hasAny ? 'ok' : 'none',
      exactFront,
      exactBack,
      fallbackFront,
      fallbackBack,
      cardName: data.primary_name || data.faces?.[0]?.name_zhs || data.faces?.[0]?.name || '',
      updatedAt: Date.now(),
    };
  }

  // Batch collector & deduplication (synchronous before any await!)
  const inFlightIds = new Set(); // scryfallIds currently queued/checking DB/fetching
  const pendingHigh = new Set(); // high-priority scryfallIds waiting for debounce flush
  const pendingLow = new Set(); // normal-priority scryfallIds waiting for debounce flush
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

    // 1. Check IndexedDB in a single fast transaction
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

    // 2. Chunk into batches of BATCH_SIZE and fetch via /api/v2/result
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
        // Batch failed (e.g. unexpected 400 or server hiccup): fallback per-card
        console.warn(`[TCG Arena MTGCH] Batch query returned HTTP ${res.status}; falling back per-card.`);
        for (const id of ids) {
          const rec = await fetchSingleCardFallback(id, priority);
          if (rec) {
            memCache.set(id, rec);
            recordsToSave.push(rec);
            applyRecordToMatchingImages(id, rec);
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

      // Build initial records & collect oracle_ids needing Chinese fallback printing
      const draftById = new Map();
      const missingIds = [];
      const oracleFallbackNeeded = new Map(); // oracleId -> Set<scryfallId>

      for (const id of ids) {
        const item = byId.get(id);
        if (!item) {
          missingIds.push(id);
          continue;
        }

        const isDfc = Boolean(item.is_double_faced) || (Array.isArray(item.other_faces) && item.other_faces.length > 0);
        const { front: exactFront, back: exactBack } = extractFaceUrisFromResultItem(item);

        const draft = {
          id,
          oracleId: item.oracle_id || '',
          isDfc,
          exactFront,
          exactBack,
          fallbackFront: null,
          fallbackBack: null,
          cardName: item.name_zhs || item.name_atomic || item.name || '',
        };
        draftById.set(id, draft);

        // If exact printing already has what we need, apply immediately for instant visual feedback!
        if (exactFront && (!isDfc || exactBack)) {
          const rec = {
            id,
            status: 'ok',
            exactFront,
            exactBack,
            fallbackFront: null,
            fallbackBack: null,
            cardName: draft.cardName,
            updatedAt: Date.now(),
          };
          memCache.set(id, rec);
          recordsToSave.push(rec);
          inFlightIds.delete(id);
          applyRecordToMatchingImages(id, rec);
          draftById.delete(id);
        } else if (draft.oracleId && UUID_RE.test(draft.oracleId)) {
          if (!oracleFallbackNeeded.has(draft.oracleId)) {
            oracleFallbackNeeded.set(draft.oracleId, new Set());
          }
          oracleFallbackNeeded.get(draft.oracleId).add(id);
        }
      }

      // Step 2: Single batch oracle_id fallback for any cards whose exact printing had no Chinese image
      if (oracleFallbackNeeded.size > 0) {
        const oracleIds = Array.from(oracleFallbackNeeded.keys());
        const oq = oracleIds.map((oid) => `oracle_id:${oid}`).join(' OR ');
        const fallbackUrl = `${API_BASE}/result?q=${encodeURIComponent(oq)}&include_extras=true&unique=oracle_id&prefer=default,chinese&view=1&page_size=50`;
        const fRes = await pacedGetJson(fallbackUrl, priority);

        if (fRes.status === 200 && fRes.data && Array.isArray(fRes.data.items)) {
          for (const item of fRes.data.items) {
            if (!item || !item.oracle_id) continue;
            const targetIds = oracleFallbackNeeded.get(item.oracle_id);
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

      // Finalize remaining drafts
      for (const [id, draft] of draftById.entries()) {
        const hasAny = Boolean(draft.exactFront || draft.exactBack || draft.fallbackFront || draft.fallbackBack);
        const rec = {
          id,
          status: hasAny ? 'ok' : 'none',
          exactFront: draft.exactFront,
          exactBack: draft.exactBack,
          fallbackFront: draft.fallbackFront,
          fallbackBack: draft.fallbackBack,
          cardName: draft.cardName,
          updatedAt: Date.now(),
        };
        memCache.set(id, rec);
        recordsToSave.push(rec);
        inFlightIds.delete(id);
        applyRecordToMatchingImages(id, rec);
      }

      // Step 3: For any scryfall_id not returned by /api/v2/result, fall back to /api/v2/card
      for (const id of missingIds) {
        const rec = await fetchSingleCardFallback(id, priority);
        if (rec) {
          memCache.set(id, rec);
          recordsToSave.push(rec);
          applyRecordToMatchingImages(id, rec);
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
      }
    } finally {
      updateUIStats();
    }
  }

  // =========================================================================
  // 5. Image Inspection, Replacement & Peek Handling
  // =========================================================================
  let isAltPeeking = false;
  let replacedOnPage = 0;
  let totalCardsOnPage = 0;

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

  function isHighPriorityImg(img) {
    if (isPlayPage()) return true;
    // Decklist cards are always high priority even if scrolled slightly below fold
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
      if (applied && orig && img.src === applied) {
        img.dataset.mtgchFailedSrc = applied;
        img.src = orig;
        recountReplaced();
      }
    });
  }

  function applyRecordToImg(img, rec) {
    if (!img || !img.isConnected) return;
    const origSrc = img.dataset.mtgchOrigSrc;
    if (!origSrc) return;

    const side = img.dataset.mtgchSide || 'front';
    const origSize = img.dataset.mtgchSize || 'normal';
    const zhUrl = selectChineseUrl(rec, side, origSize);

    if (!zhUrl || img.dataset.mtgchFailedSrc === zhUrl) {
      if (img.src !== origSrc) img.src = origSrc;
      delete img.dataset.mtgchAppliedSrc;
      return;
    }

    if (!isActiveOnCurrentRoute() || isAltPeeking) {
      if (img.src !== origSrc) img.src = origSrc;
      return;
    }

    attachErrorFallback(img);
    img.referrerPolicy = 'no-referrer';
    img.dataset.mtgchAppliedSrc = zhUrl;
    if (img.src !== zhUrl) {
      img.src = zhUrl;
    }
  }

  function applyRecordToMatchingImages(scryfallId, rec) {
    const imgs = document.querySelectorAll(`img[data-mtgch-card-id="${scryfallId}"]`);
    for (const img of imgs) {
      applyRecordToImg(img, rec);
    }
    recountReplaced();
  }

  function processImg(img) {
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

    // Fast path: in-memory cache hit -> swap synchronously
    const mem = memCache.get(parsed.id);
    if (isRecordFresh(mem)) {
      applyRecordToImg(img, mem);
      return;
    }

    enqueueCardId(parsed.id, isHighPriorityImg(img));
  }

  function scanAllImages() {
    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      processImg(img);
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
        applyRecordToImg(img, mem);
      } else {
        enqueueCardId(id, isHighPriorityImg(img));
      }
    }
    recountReplaced();
  }

  let recountTimer = null;
  function recountReplaced() {
    if (recountTimer) return;
    recountTimer = setTimeout(() => {
      recountTimer = null;
      const tracked = document.querySelectorAll('img[data-mtgch-orig-src]');
      let replaced = 0;
      for (const img of tracked) {
        if (img.dataset.mtgchAppliedSrc && img.src === img.dataset.mtgchAppliedSrc) {
          replaced += 1;
        }
      }
      totalCardsOnPage = tracked.length;
      replacedOnPage = replaced;
      updateUIStats();
    }, 120);
  }

  // =========================================================================
  // 6. DOM MutationObserver, Safety Sweep, SPA Route Hooks & Alt-Peek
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

  // Lightweight periodic sweep to catch any async React placeholder -> img transitions
  function startSafetySweep() {
    setInterval(() => {
      if (!isActiveOnCurrentRoute() || isAltPeeking) return;
      const imgs = document.querySelectorAll('img[src*="cards.scryfall.io"]');
      for (const img of imgs) {
        processImg(img);
      }
    }, 1500);
  }

  // =========================================================================
  // 7. Compact Floating Control Panel (Shadow DOM isolated)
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
          display: none; width: 280px; padding: 14px;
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
            <small>v1.1.0 · MTGCH</small>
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
            <div><b id="st-replaced">0/0</b><span>本页已替换</span></div>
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
      if (settings.enabled) scanAllImages();
      updateUIStats();
    });

    optScope.addEventListener('change', () => {
      saveSettings({ scope: optScope.value });
      reapplyAllTrackedImages();
      if (isActiveOnCurrentRoute()) scanAllImages();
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
        if (orig) img.src = orig;
      }
      recountReplaced();
      if (isActiveOnCurrentRoute()) scanAllImages();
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
    const pending = inFlightIds.size;

    uiRefs.fabDot.className = 'dot' + (isAltPeeking ? ' peek' : active ? '' : ' off');
    uiRefs.fabLabel.textContent = isAltPeeking ? 'EN(预览)' : active ? '中' : 'EN';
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
      if (settings.enabled) scanAllImages();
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

    scanAllImages();
    startSafetySweep();
  }

  if (document.body) {
    init();
  } else {
    window.addEventListener('DOMContentLoaded', init, { once: true });
  }
})();
