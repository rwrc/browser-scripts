// ==UserScript==
// @name         mBank – eksport historii transakcji (JSON/CSV)
// @namespace    mbank-sfi-export
// @version      1.0.2
// @description  Dodaje przycisk „eksportuj” obok „wyczyść filtry”. Monitoruje zapytania strony (fetch/XHR), zapamiętuje ostatni request listy z filtrami i eksportuje wszystkie transakcje do JSON oraz CSV. Działa również przy nawigacji SPA bez przeładowania.
// @match        https://online.mbank.pl/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const LIST_PATH = '/api/investmentfunds/v2/history/operations';
  const DETAIL_PATH_PREFIX = LIST_PATH + '/';
  const HISTORY_PATH = '/investment-funds/history';

  const state = {
    lastListUrl: null,        // bazowy URL listy bez parametru cursor (z aktualnymi filtrami)
    lastListAt: 0,
    detailCache: new Map(),   // id -> szczegóły (z rozwiniętych wierszy lub z eksportu)
  };

  // ---------------------------------------------------------------------------
  // Monitorowanie fetch / XHR
  // ---------------------------------------------------------------------------

  function resolveUrl(input) {
    try {
      if (typeof input === 'string') return input;
      if (input && typeof input.url === 'string') return input.url;
      if (input && typeof input.href === 'string') return input.href;
      return String(input);
    } catch (_) {
      return '';
    }
  }

  function parseApiUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, location.origin);
      const path = u.pathname.replace(/\/+$/, '');
      if (path === LIST_PATH) {
        const base = new URL(u.href);
        base.searchParams.delete('cursor');
        return { kind: 'list', baseUrl: base.pathname + base.search };
      }
      if (path.startsWith(DETAIL_PATH_PREFIX)) {
        const rest = path.slice(DETAIL_PATH_PREFIX.length);
        if (/^\d+$/.test(rest)) return { kind: 'detail', id: Number(rest) };
      }
    } catch (_) {}
    return null;
  }

  function noteListRequest(rawUrl) {
    const info = parseApiUrl(rawUrl);
    if (!info || info.kind !== 'list') return;
    state.lastListUrl = info.baseUrl;
    state.lastListAt = Date.now();
  }

  function unwrapDetail(json) {
    if (json && json.data && json.data.sourceFund) return json.data;
    return json;
  }

  function noteDetailResponse(id, json) {
    const detail = unwrapDetail(json);
    if (detail && typeof detail === 'object' && detail.sourceFund) {
      state.detailCache.set(Number(id), detail);
    }
  }

  function readJsonSafely(response) {
    try {
      const ct = response.headers.get('content-type') || '';
      if (!/json/i.test(ct)) return Promise.resolve(null);
      return response.clone().json().catch(function () { return null; });
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      let info = null;
      try {
        const rawUrl = resolveUrl(input);
        info = parseApiUrl(rawUrl);
        if (info && info.kind === 'list') noteListRequest(rawUrl);
      } catch (_) {}

      const promise = nativeFetch.apply(this, arguments);

      if (info && info.kind === 'detail') {
        try {
          promise.then(function (resp) {
            if (!resp || !resp.ok) return;
            readJsonSafely(resp).then(function (json) {
              noteDetailResponse(info.id, json);
            });
          }).catch(function () {});
        } catch (_) {}
      }

      return promise;
    };
  }

  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const nativeOpen = XHR.prototype.open;
    const nativeSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url) {
      this.__mbxMethod = String(method || 'GET').toUpperCase();
      this.__mbxUrl = resolveUrl(url);
      return nativeOpen.apply(this, arguments);
    };

    XHR.prototype.send = function () {
      try {
        if (this.__mbxMethod === 'GET' && this.__mbxUrl) {
          const info = parseApiUrl(this.__mbxUrl);
          if (info && info.kind === 'list') noteListRequest(this.__mbxUrl);
          if (info && info.kind === 'detail') {
            const xhr = this;
            const id = info.id;
            xhr.addEventListener('load', function () {
              try {
                if (xhr.status < 200 || xhr.status >= 300) return;
                let json = null;
                if (xhr.responseType === 'json') {
                  json = xhr.response;
                } else if (!xhr.responseType || xhr.responseType === 'text') {
                  const ct = xhr.getResponseHeader('content-type') || '';
                  if (/json/i.test(ct)) json = JSON.parse(xhr.responseText);
                }
                noteDetailResponse(id, json);
              } catch (_) {}
            }, { once: true });
          }
        }
      } catch (_) {}
      return nativeSend.apply(this, arguments);
    };
  }

  // ---------------------------------------------------------------------------
  // Pobieranie danych do eksportu
  // ---------------------------------------------------------------------------

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function fetchAllListItems(baseUrl) {
    const out = [];
    const seen = new Set();
    let cursor = null;
    let pages = 0;

    while (true) {
      let url = baseUrl;
      if (cursor !== null && cursor !== undefined) {
        url += (url.indexOf('?') === -1 ? '?' : '&') + 'cursor=' + encodeURIComponent(cursor);
      }

      const resp = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (!resp.ok) throw new Error('lista operacji: HTTP ' + resp.status);

      const json = await resp.json();
      const pageItems = json && Array.isArray(json.data)
        ? json.data
        : (Array.isArray(json) ? json : []);

      for (const it of pageItems) {
        const id = Number(it && it.id);
        if (!Number.isFinite(id) || seen.has(id)) continue;
        seen.add(id);
        out.push(it);
      }

      pages++;
      if (!json || !json.hasNext || json.nextCursor === null || json.nextCursor === undefined) break;
      if (pages > 500) throw new Error('lista operacji: zbyt wiele stron');
      cursor = json.nextCursor;
    }

    return out;
  }

  async function fetchDetail(id) {
    const key = Number(id);
    const cached = state.detailCache.get(key);
    if (cached) return cached;

    let lastError = null;

    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const resp = await fetch(DETAIL_PATH_PREFIX + encodeURIComponent(key), {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
        });

        if (resp.ok) {
          const json = await resp.json();
          const detail = unwrapDetail(json);
          state.detailCache.set(key, detail);
          return detail;
        }

        if (resp.status === 401 || resp.status === 403) {
          const err = new Error('brak autoryzacji (sesja wygasła?)');
          err.nonRetry = true;
          throw err;
        }
        if (resp.status === 404) {
          const err = new Error('HTTP 404');
          err.nonRetry = true;
          throw err;
        }

        lastError = new Error('HTTP ' + resp.status);
        if (resp.status === 429 || resp.status >= 500) {
          await sleep(600 * attempt);
          continue;
        }
        throw lastError;
      } catch (err) {
        lastError = err;
        if (err && err.nonRetry) throw err;
        if (attempt < 4) await sleep(350 * attempt);
      }
    }

    throw new Error('szczegóły #' + key + ': ' + (lastError ? lastError.message : 'nieznany błąd'));
  }

  async function fetchAllDetails(items, onProgress) {
    const results = new Array(items.length);
    let nextIndex = 0;
    let done = 0;
    let aborted = false;

    async function worker() {
      while (!aborted) {
        const i = nextIndex++;
        if (i >= items.length) return;
        try {
          results[i] = await fetchDetail(items[i].id);
        } catch (err) {
          aborted = true;
          throw err;
        }
        done++;
        if (onProgress) onProgress(done, items.length);
      }
    }

    const workers = [];
    const concurrency = Math.min(5, items.length);
    for (let k = 0; k < concurrency; k++) workers.push(worker());
    await Promise.all(workers);
    return results;
  }

  // ---------------------------------------------------------------------------
  // Budowa plików
  // ---------------------------------------------------------------------------

  function stripTime(value) {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return value.slice(0, 10);
    return value;
  }

  function calcPrice(value, units) {
    const v = Math.abs(Number(value));
    const u = Math.abs(Number(units));
    if (!Number.isFinite(v) || !Number.isFinite(u) || u === 0 || v === 0) return '';
    return (Math.round((v / u) * 10000) / 10000).toFixed(4);
  }

  const CSV_COLUMNS = [
    ['id', function (r) { return r.detail.id; }],
    ['type', function (r) { return r.detail.type; }],
    ['valuationDate', function (r) { return stripTime(r.detail.valuationDate); }],
    ['orderDate', function (r) { return stripTime(r.detail.orderDate); }],
    ['executionDate', function (r) { return stripTime(r.detail.executionDate); }],
    ['status', function (r) { return r.detail.status; }],
    ['currency', function (r) { return r.detail.currency; }],
    ['value', function (r) { return r.item.value; }],
    ['tax', function (r) { return r.detail.tax; }],
    ['sourceFund.name', function (r) { return r.detail.sourceFund && r.detail.sourceFund.name; }],
    ['sourceFund.registry', function (r) { return r.detail.sourceFund && r.detail.sourceFund.registry; }],
    ['sourceFund.isin', function (r) { return r.detail.sourceFund && r.detail.sourceFund.isin; }],
    ['sourceFund.units', function (r) { return r.detail.sourceFund && r.detail.sourceFund.units; }],
    ['sourceFund.pricePerUnit', function (r) { return calcPrice(r.item.value, r.detail.sourceFund && r.detail.sourceFund.units); }],
    ['sourceFund.postOperationUnits', function (r) { return r.detail.sourceFund && r.detail.sourceFund.postOperationUnits; }],
    ['sourceFund.postOperationValue', function (r) { return r.detail.sourceFund && r.detail.sourceFund.postOperationValue; }],
    ['destinationFund.name', function (r) { return r.detail.destinationFund && r.detail.destinationFund.name; }],
    ['destinationFund.registry', function (r) { return r.detail.destinationFund && r.detail.destinationFund.registry; }],
    ['destinationFund.isin', function (r) { return r.detail.destinationFund && r.detail.destinationFund.isin; }],
    ['destinationFund.units', function (r) { return r.detail.destinationFund && r.detail.destinationFund.units; }],
    ['destinationFund.pricePerUnit', function (r) { return r.detail.destinationFund ? calcPrice(r.item.value, r.detail.destinationFund.units) : ''; }],
    ['destinationFund.postOperationUnits', function (r) { return r.detail.destinationFund && r.detail.destinationFund.postOperationUnits; }],
    ['destinationFund.postOperationValue', function (r) { return r.detail.destinationFund && r.detail.destinationFund.postOperationValue; }],
  ];

  function csvCell(value) {
    if (value === null || value === undefined) return '';
    let s = String(value);
    if (/[";\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function buildCsv(data) {
    const lines = [];
    lines.push(CSV_COLUMNS.map(function (c) { return c[0]; }).join(';'));
    for (const row of data.merged) {
      lines.push(CSV_COLUMNS.map(function (col) { return csvCell(col[1](row)); }).join(';'));
    }
    return lines.join('\r\n') + '\r\n';
  }

  function buildJson(data) {
    const payload = {
      exportedAt: new Date().toISOString(),
      query: data.baseUrl,
      count: data.merged.length,
      transactions: data.merged.map(function (r) {
        return Object.assign({}, r.item, { detail: r.detail });
      }),
    };
    return JSON.stringify(payload, null, 2);
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function fileBaseName(data) {
    let from = 'all';
    let to = 'all';
    try {
      const u = new URL(data.baseUrl, location.origin);
      from = (u.searchParams.get('dateFrom') || 'all').replace(/-/g, '');
      to = (u.searchParams.get('dateTo') || 'all').replace(/-/g, '');
    } catch (_) {}
    const d = data.createdAt || new Date();
    const stamp = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
      '-' + pad2(d.getHours()) + pad2(d.getMinutes());
    return 'mbank_transakcje_' + from + '_' + to + '_' + stamp;
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      try {
        a.remove();
        URL.revokeObjectURL(url);
      } catch (_) {}
    }, 1500);
  }

  function downloadExport(fmt) {
    const data = currentRun.data;
    if (!data) return;
    const base = fileBaseName(data);
    if (fmt === 'json') {
      downloadFile(base + '.json', buildJson(data), 'application/json;charset=utf-8');
    } else {
      downloadFile(base + '.csv', '\uFEFF' + buildCsv(data), 'text/csv;charset=utf-8');
    }
  }

  // ---------------------------------------------------------------------------
  // UI: przycisk + panel
  // ---------------------------------------------------------------------------

  function fmtIsoDate(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value || '');
    return m ? m[3] + '.' + m[2] + '.' + m[1] : value;
  }

  function describeFilters(baseUrl) {
    try {
      const u = new URL(baseUrl, location.origin);
      const parts = [];
      const from = u.searchParams.get('dateFrom');
      const to = u.searchParams.get('dateTo');
      if (from || to) {
        parts.push('okres: ' + (from ? fmtIsoDate(from) : '…') + ' – ' + (to ? fmtIsoDate(to) : '…'));
      }
      const seen = new Set(['dateFrom', 'dateTo', 'cursor']);
      for (const pair of u.searchParams) {
        const key = pair[0];
        const value = pair[1];
        if (seen.has(key)) continue;
        parts.push(key + ': ' + value);
      }
      return parts.length ? parts.join(' · ') : 'bez filtrów';
    } catch (_) {
      return '';
    }
  }

  const PANEL_CSS = `
#mbank-export-panel {
  position: fixed;
  z-index: 2147483647;
  display: none;
  box-sizing: border-box;
  background: #ffffff;
  color: #1a1a1a;
  border: 1px solid #d6d6d6;
  border-radius: 12px;
  box-shadow: 0 10px 34px rgba(0, 0, 0, 0.22);
  padding: 16px;
  font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
  text-align: left;
}
#mbank-export-panel .mbx-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}
#mbank-export-panel .mbx-title {
  font-weight: 600;
  font-size: 15px;
}
#mbank-export-panel .mbx-close {
  border: 0;
  background: transparent;
  font-size: 22px;
  line-height: 1;
  cursor: pointer;
  color: #666666;
  padding: 0 2px;
}
#mbank-export-panel .mbx-close:hover { color: #000000; }
#mbank-export-panel .mbx-meta {
  color: #666666;
  font-size: 12px;
  margin-bottom: 8px;
  word-break: break-word;
}
#mbank-export-panel .mbx-status {
  min-height: 20px;
  margin-bottom: 8px;
}
#mbank-export-panel .mbx-status.mbx-error { color: #b00020; }
#mbank-export-panel .mbx-progress {
  display: none;
  height: 4px;
  background: #eeeeee;
  border-radius: 2px;
  overflow: hidden;
  margin-bottom: 12px;
  position: relative;
}
#mbank-export-panel.mbx-working .mbx-progress { display: block; }
#mbank-export-panel .mbx-bar {
  height: 100%;
  width: 0%;
  background: #b00020;
  transition: width 0.15s ease;
}
#mbank-export-panel.mbx-indeterminate .mbx-bar {
  width: 35%;
  animation: mbx-indet 1.1s ease-in-out infinite;
}
@keyframes mbx-indet {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(300%); }
}
#mbank-export-panel .mbx-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
#mbank-export-panel .mbx-btn {
  appearance: none;
  border: 1px solid #bdbdbd;
  background: #ffffff;
  color: #1a1a1a;
  border-radius: 8px;
  padding: 7px 12px;
  font: inherit;
  cursor: pointer;
}
#mbank-export-panel .mbx-btn:hover:not(:disabled) { background: #f4f4f4; }
#mbank-export-panel .mbx-btn:disabled { opacity: 0.45; cursor: not-allowed; }
#mbank-export-panel .mbx-btn-primary {
  background: #b00020;
  border-color: #b00020;
  color: #ffffff;
}
#mbank-export-panel .mbx-btn-primary:hover:not(:disabled) { background: #8f001a; }
`;

  let panel = null;
  let runSeq = 0;
  let currentRun = { key: null, status: 'idle', data: null };
  let globalCloseAttached = false;

  function injectStyles() {
    if (document.getElementById('mbank-export-style')) return;
    const style = document.createElement('style');
    style.id = 'mbank-export-style';
    style.textContent = PANEL_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function createPanel() {
    injectStyles();
    const p = document.createElement('div');
    p.id = 'mbank-export-panel';
    p.setAttribute('data-mbank-export-panel', '1');
    p.innerHTML = [
      '<div class="mbx-head">',
      '  <div class="mbx-title">Eksport historii transakcji</div>',
      '  <button class="mbx-close" type="button" aria-label="Zamknij">×</button>',
      '</div>',
      '<div class="mbx-meta"></div>',
      '<div class="mbx-status"></div>',
      '<div class="mbx-progress"><div class="mbx-bar"></div></div>',
      '<div class="mbx-actions">',
      '  <button class="mbx-btn mbx-btn-primary" type="button" data-fmt="json" disabled>Pobierz JSON</button>',
      '  <button class="mbx-btn" type="button" data-fmt="csv" disabled>Pobierz CSV</button>',
      '</div>',
    ].join('\n');
    p.querySelector('.mbx-close').addEventListener('click', closePanel);
    p.querySelector('[data-fmt="json"]').addEventListener('click', function () { downloadExport('json'); });
    p.querySelector('[data-fmt="csv"]').addEventListener('click', function () { downloadExport('csv'); });
    document.body.appendChild(p);
    return p;
  }

  function setPanelStatus(text, isError) {
    if (!panel) return;
    const el = panel.querySelector('.mbx-status');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('mbx-error', !!isError);
  }

  function setFormatButtonsEnabled(enabled) {
    if (!panel) return;
    panel.querySelectorAll('[data-fmt]').forEach(function (b) { b.disabled = !enabled; });
  }

  function setProgress(fraction) {
    if (!panel) return;
    const bar = panel.querySelector('.mbx-bar');
    if (!bar) return;
    bar.style.width = Math.max(0, Math.min(1, fraction)) * 100 + '%';
  }

  function setWorking(working) {
    if (!panel) return;
    panel.classList.toggle('mbx-working', !!working);
    if (!working) panel.classList.remove('mbx-indeterminate');
  }

  function setIndeterminate(on) {
    if (!panel) return;
    panel.classList.toggle('mbx-indeterminate', !!on);
  }

  function closePanel() {
    if (panel) panel.style.display = 'none';
  }

  function attachGlobalClose() {
    if (globalCloseAttached) return;
    globalCloseAttached = true;
    document.addEventListener('mousedown', function (ev) {
      if (!panel || panel.style.display === 'none') return;
      if (panel.contains(ev.target)) return;
      const target = ev.target;
      if (target && target.closest && target.closest('[data-mbank-export-root="1"]')) return;
      closePanel();
    }, true);
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && panel && panel.style.display !== 'none') closePanel();
    });
  }

  function positionPanel(anchor) {
    if (!panel) return;
    const rect = anchor.getBoundingClientRect();
    const margin = 12;
    const width = Math.min(360, window.innerWidth - margin * 2);
    panel.style.width = width + 'px';
    const left = Math.min(window.innerWidth - width - margin, Math.max(margin, rect.left));
    const top = rect.bottom + 8;
    panel.style.left = left + 'px';
    panel.style.top = Math.max(margin, top) + 'px';

    requestAnimationFrame(function () {
      if (!panel) return;
      const ph = panel.offsetHeight;
      if (top + ph > window.innerHeight - margin) {
        const above = rect.top - ph - 8;
        if (above >= margin) {
          panel.style.top = above + 'px';
        } else {
          panel.style.top = Math.max(margin, window.innerHeight - ph - margin) + 'px';
        }
      }
    });
  }

  async function startExport(baseUrl) {
    const run = ++runSeq;
    currentRun = { key: baseUrl, status: 'busy', data: null };

    setWorking(true);
    setIndeterminate(true);
    setFormatButtonsEnabled(false);
    setProgress(0);
    setPanelStatus('Pobieram listę operacji…', false);

    try {
      const items = await fetchAllListItems(baseUrl);
      if (run !== runSeq) return;

      setIndeterminate(false);
      setProgress(0);
      setPanelStatus('Lista: ' + items.length + ' transakcji. Pobieram szczegóły…', false);

      const details = await fetchAllDetails(items, function (done, total) {
        if (run !== runSeq) return;
        setProgress(total ? done / total : 1);
        setPanelStatus('Pobieram szczegóły: ' + done + '/' + total + '…', false);
      });
      if (run !== runSeq) return;

      const detailById = new Map();
      for (const d of details) {
        if (d && d.id !== null && d.id !== undefined) detailById.set(Number(d.id), d);
      }

      let missing = 0;
      const merged = items.map(function (item) {
        const detail = detailById.get(Number(item.id));
        if (!detail) missing++;
        return { item: item, detail: detail || null };
      });
      if (missing > 0) throw new Error('nie udało się pobrać szczegółów dla ' + missing + ' transakcji');

      currentRun = {
        key: baseUrl,
        status: 'done',
        data: {
          baseUrl: baseUrl,
          items: items,
          merged: merged,
          details: merged.map(function (x) { return x.detail; }),
          createdAt: new Date(),
        },
      };

      setWorking(false);
      setProgress(1);
      setPanelStatus('Gotowe: ' + items.length + ' transakcji. Wybierz format pliku.', false);
      setFormatButtonsEnabled(true);
    } catch (err) {
      if (run !== runSeq) return;
      currentRun = { key: baseUrl, status: 'error', data: null };
      setWorking(false);
      setProgress(0);
      setFormatButtonsEnabled(false);
      setPanelStatus('Błąd: ' + (err && err.message ? err.message : String(err)), true);
    }
  }

  function openExportPanel(anchor) {
    if (!panel || !document.body.contains(panel)) panel = createPanel();

    panel.style.display = 'block';
    positionPanel(anchor);
    attachGlobalClose();

    const baseUrl = state.lastListUrl;
    const meta = panel.querySelector('.mbx-meta');
    if (meta) {
      meta.textContent = baseUrl
        ? describeFilters(baseUrl)
        : 'Brak zapamiętanego zapytania listy.';
    }

    if (!baseUrl) {
      setWorking(false);
      setFormatButtonsEnabled(false);
      setPanelStatus('Nie przechwycono jeszcze zapytania listy – odśwież stronę (skrypt musi wystartować przed aplikacją).', true);
      return;
    }

    if (currentRun.key !== baseUrl || currentRun.status === 'error') {
      startExport(baseUrl);
    } else if (currentRun.status === 'busy') {
      setWorking(true);
    }
  }

  function scheduleEnsure() {
    if (ensureTimer) return;
    ensureTimer = setTimeout(function () {
      ensureTimer = null;
      ensureExportButton();
    }, 150);
  }

  let ensureTimer = null;

  function findClearButton() {
    if (!location.pathname.startsWith(HISTORY_PATH)) return null;
    const buttons = document.querySelectorAll('button');
    for (const b of buttons) {
      const text = (b.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (text === 'wyczyść filtry') return b;
    }
    return null;
  }

  function ensureExportButton() {
    if (!location.pathname.startsWith(HISTORY_PATH)) return;
    if (document.querySelector('[data-mbank-export-root="1"]')) return;

    const clearBtn = findClearButton();
    if (!clearBtn) return;

    // Zbierz cały wrapper przycisku „wyczyść filtry” (wszystkie wznoszące się
    // elementy, które zawierają tylko ten jeden przycisk). Skopiowany wrapper
    // wstawiamy jako rodzeństwo w poziomym rzędzie filtrów — dzięki temu
    // „eksportuj” jest obok, a nie pod „wyczyść filtry”.
    let wrapper = clearBtn;
    let parent = clearBtn.parentElement;
    while (parent && parent !== document.body) {
      if (parent.querySelectorAll('button').length !== 1) break;
      wrapper = parent;
      parent = parent.parentElement;
    }

    const newWrapper = wrapper.cloneNode(true);
    newWrapper.removeAttribute('id');
    newWrapper.removeAttribute('data-mbank-export-root');
    newWrapper.querySelectorAll('[id]').forEach(function (el) { el.removeAttribute('id'); });

    const newBtn = newWrapper.matches('button') ? newWrapper : newWrapper.querySelector('button');
    if (!newBtn) return;

    newBtn.removeAttribute('aria-disabled');
    newBtn.removeAttribute('aria-controls');
    newBtn.removeAttribute('aria-expanded');
    newBtn.removeAttribute('aria-haspopup');
    newBtn.removeAttribute('aria-pressed');
    newBtn.removeAttribute('aria-labelledby');

    const textNodes = [];
    (function walk(node) {
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE && /wyczy/i.test(child.nodeValue || '')) {
          textNodes.push(child);
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          walk(child);
        }
      }
    })(newBtn);

    if (textNodes.length) {
      textNodes[0].nodeValue = 'eksportuj';
    } else {
      newBtn.textContent = 'eksportuj';
    }

    newBtn.type = 'button';
    newBtn.title = 'Eksportuj transakcje z aktualnych filtrów (JSON / CSV)';
    newBtn.setAttribute('aria-label', 'Eksportuj transakcje');
    newBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      openExportPanel(newBtn);
    });

    newWrapper.setAttribute('data-mbank-export-root', '1');
    wrapper.insertAdjacentElement('afterend', newWrapper);
  }

  function initUi() {
    if (!document.body) return;
    ensureExportButton();

    const observer = new MutationObserver(scheduleEnsure);
    observer.observe(document.body, { childList: true, subtree: true });

    // zabezpieczenie dla nawigacji SPA / ponownego renderu
    setInterval(scheduleEnsure, 2000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initUi, { once: true });
  } else {
    initUi();
  }
})();
