#!/usr/bin/env node
/**
 * پایشگر دسترس‌پذیری — روی GitHub Actions (بیرون از ایران) اجرا می‌شود.
 *
 * 1. فهرست سایت‌ها را از API سرور اصلی می‌گیرد؛ اگر در دسترس نبود از sites.json.
 * 2. هر سایت را با مهلت مشخص و یک بار تلاش دوباره بررسی و وضعیتش را دسته‌بندی می‌کند.
 * 3. نتیجه را در data/latest.json و تاریخچهٔ هفت‌روزه را در data/history.json می‌نویسد.
 * 4. در صورت وجود آدرس گزارش، نتیجه را به سرور اصلی هم می‌فرستد.
 *
 * بدون وابستگی؛ Node 20 به بالا (fetch داخلی).
 */
import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = new URL('../', import.meta.url);
const DATA_DIR = new URL('data/', ROOT);

const env = process.env;
const CONFIG = {
  sitesSource: env.SITES_SOURCE || 'auto', // auto | api | local
  sitesApiUrl: env.SITES_API_URL ?? 'https://sadbarg.engare.net/scanner/api/websites.php?server=github_external',
  reportUrl: env.REPORT_API_URL ?? 'https://sadbarg.engare.net/scanner/api/check-now.php',
  token: env.MONITOR_TOKEN || '',
  timeoutMs: Number(env.CHECK_TIMEOUT_MS) || 15_000,
  retryDelayMs: 3_000,
  concurrency: 4,
  intervalMinutes: Number(env.CHECK_INTERVAL_MINUTES) || 30,
  historyLimit: 7 * 48, // هفت روز، هر ۳۰ دقیقه
  bodySniffBytes: 64 * 1024,
};

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 website-monitor/2.0 (+https://github.com/alirezach/website-monitor)';

/** وضعیت‌ها: up در دسترس · blocked مسدود برای IP خارجی · error خطای سرور · unreachable بی‌پاسخ */
const STATE_CODE = { up: 'u', blocked: 'b', error: 'e', unreachable: 'x' };

const GEO_TITLE = /<title[^>]*>[^<]*(403|forbidden|access denied|عدم دسترسی|دسترسی غیر ?مجاز|خارج از کشور)[^<]*<\/title>/i;
const GEO_BODY = /(access denied|forbidden|عدم دسترسی|دسترسی غیر ?مجاز|خارج از کشور|outside (of )?iran|not available in your (country|region))/i;
const FILTER_URL = /peyvandha\.ir|10\.10\.34\.3[4-6]/i;

const log = (...a) => console.log(...a);

// ---------------------------------------------------------------- sites

function normalizeSite(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name ?? '').trim();
  let url;
  try {
    url = new URL(String(raw.url ?? '').trim());
  } catch {
    return null;
  }
  if (!name || !/^https?:$/.test(url.protocol)) return null;
  const key = url.hostname.replace(/^www\./, '').toLowerCase();
  const id = raw.id != null && /^\d+$/.test(String(raw.id)) ? Number(raw.id) : null;
  return { key, id, name, url: url.href };
}

function dedupe(sites) {
  const seen = new Map();
  for (const s of sites) if (s && !seen.has(s.key)) seen.set(s.key, s);
  return [...seen.values()];
}

async function loadSitesFromApi() {
  const res = await fetch(CONFIG.sitesApiUrl, {
    headers: { accept: 'application/json', 'user-agent': UA },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const list = Array.isArray(json) ? json : json?.websites ?? json?.data;
  if (!Array.isArray(list)) throw new Error('پاسخ API آرایه نیست');
  const sites = dedupe(list.map(normalizeSite));
  if (!sites.length) throw new Error('فهرست API خالی است');
  return sites;
}

async function loadSitesFromFile() {
  const json = JSON.parse(await readFile(new URL('sites.json', ROOT), 'utf8'));
  return dedupe(json.map(normalizeSite));
}

async function loadSites() {
  if (CONFIG.sitesSource !== 'local' && CONFIG.sitesApiUrl) {
    try {
      const sites = await loadSitesFromApi();
      log(`فهرست از API: ${sites.length} سایت`);
      return { sites, source: 'api' };
    } catch (err) {
      if (CONFIG.sitesSource === 'api') throw err;
      log(`API فهرست در دسترس نبود (${err.message}) ← sites.json`);
    }
  }
  const sites = await loadSitesFromFile();
  log(`فهرست از sites.json: ${sites.length} سایت`);
  return { sites, source: 'local' };
}

// ---------------------------------------------------------------- checks

async function sniffBody(res, limit) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    /* بدنه مهم نیست؛ همان قدر که خواندیم کافی است */
  } finally {
    reader.cancel().catch(() => {});
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks).subarray(0, limit));
}

function classifyResponse(res, body) {
  const code = res.status;
  if (FILTER_URL.test(res.url)) return { state: 'blocked', reason: 'filter', code };
  if (code === 403 || code === 451) return { state: 'blocked', reason: 'geo', code };
  if (code >= 200 && code < 400) {
    if (GEO_TITLE.test(body)) return { state: 'blocked', reason: 'geo', code };
    return { state: 'up', reason: 'ok', code };
  }
  if (code === 401 || code === 406 || (code < 500 && GEO_BODY.test(body))) {
    return { state: 'blocked', reason: 'geo', code };
  }
  return { state: 'error', reason: 'http', code };
}

function classifyError(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timeout';
  const code = String(err?.cause?.code ?? err?.code ?? '');
  if (/ENOTFOUND|EAI_AGAIN|EAI_NODATA/.test(code)) return 'dns';
  if (/ECONNREFUSED/.test(code)) return 'refused';
  if (/ECONNRESET|EPIPE|UND_ERR_SOCKET/.test(code)) return 'reset';
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(code)) return 'tls';
  if (/CONNECT_TIMEOUT|ETIMEDOUT|HEADERS_TIMEOUT/.test(code)) return 'timeout';
  return 'network';
}

async function checkOnce(site) {
  const started = performance.now();
  try {
    const res = await fetch(site.url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(CONFIG.timeoutMs),
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'accept-language': 'fa-IR,fa;q=0.9,en;q=0.6',
        'cache-control': 'no-cache',
      },
    });
    const ms = Math.round(performance.now() - started); // زمان رسیدن سرآیندها
    const body = await sniffBody(res, CONFIG.bodySniffBytes);
    return { ...classifyResponse(res, body), ms, finalUrl: res.url };
  } catch (err) {
    const reason = classifyError(err);
    return {
      state: reason === 'tls' ? 'error' : 'unreachable',
      reason,
      code: null,
      ms: null,
      detail: String(err?.cause?.code ?? err?.name ?? 'Error'),
    };
  }
}

async function checkSite(site) {
  let result = await checkOnce(site);
  // یک تلاش دوباره برای خطاهای گذرا تا هشدار کاذب کم شود
  if (result.state === 'unreachable' || (result.state === 'error' && result.code >= 500)) {
    await sleep(CONFIG.retryDelayMs);
    result = { ...(await checkOnce(site)), retried: true };
  }
  const checked = { ...site, ...result, checkedAt: new Date().toISOString() };
  const ms = checked.ms != null ? `${checked.ms}ms` : '—';
  log(`  ${checked.state.padEnd(11)} ${String(checked.code ?? checked.reason).padEnd(8)} ${ms.padStart(7)}  ${site.url}`);
  return checked;
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---------------------------------------------------------------- data

async function readJson(name, fallback) {
  try {
    return JSON.parse(await readFile(new URL(name, DATA_DIR), 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeData(results, source) {
  await mkdir(DATA_DIR, { recursive: true });
  const now = Math.floor(Date.now() / 1000);

  const history = await readJson('history.json', { version: 1, sites: {} });
  history.version = 1;
  history.sites ??= {};
  const activeKeys = new Set(results.map((r) => r.key));
  for (const r of results) {
    const series = (history.sites[r.key] ??= []);
    series.push([now, STATE_CODE[r.state], r.ms]);
    if (series.length > CONFIG.historyLimit) series.splice(0, series.length - CONFIG.historyLimit);
  }
  // سایت‌هایی که از فهرست حذف شده‌اند پس از یک هفته پاک می‌شوند
  for (const key of Object.keys(history.sites)) {
    if (activeKeys.has(key)) continue;
    const last = history.sites[key].at(-1)?.[0] ?? 0;
    if (now - last > 7 * 86400) delete history.sites[key];
  }
  history.updatedAt = new Date(now * 1000).toISOString();

  const latest = {
    version: 1,
    generatedAt: new Date(now * 1000).toISOString(),
    intervalMinutes: CONFIG.intervalMinutes,
    source,
    vantage: 'github-actions',
    sites: results.map(({ key, id, name, url, state, reason, code, ms, checkedAt }) => ({
      key, id, name, url, state, reason, code, ms, checkedAt,
    })),
  };

  await writeFile(new URL('latest.json', DATA_DIR), JSON.stringify(latest, null, 2) + '\n');
  await writeFile(new URL('history.json', DATA_DIR), JSON.stringify(history) + '\n');
}

async function report(results) {
  if (!CONFIG.reportUrl) return;
  const checks = results
    .filter((r) => r.id != null)
    .map((r) => ({ id: r.id, s: r.state === 'up' ? 1 : 0, l: r.ms, n: `${r.state}:${r.code ?? r.reason}`, st: r.state }));
  if (!checks.length) {
    log('گزارش به سرور: سایتی با شناسهٔ سرور نبود، ارسال نشد.');
    return;
  }
  const headers = { 'content-type': 'application/json', 'user-agent': UA };
  if (CONFIG.token) headers.authorization = `Bearer ${CONFIG.token}`;
  try {
    const res = await fetch(CONFIG.reportUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ checks, source: 'github_action', at: new Date().toISOString() }),
      signal: AbortSignal.timeout(15_000),
    });
    log(res.ok ? 'گزارش به سرور ارسال شد.' : `سرور گزارش را نپذیرفت: HTTP ${res.status}`);
  } catch (err) {
    log(`ارسال گزارش ناموفق: ${err.message}`);
  }
}

async function writeSummary(results) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  const icon = { up: '🟢', blocked: '🟡', error: '🔴', unreachable: '⚫' };
  const rows = results.map(
    (r) => `| ${icon[r.state]} ${r.state} | ${r.name} | ${r.url} | ${r.code ?? r.reason} | ${r.ms ?? '—'} |`
  );
  await appendFile(
    env.GITHUB_STEP_SUMMARY,
    ['| وضعیت | نام | نشانی | کد/علت | ms |', '|---|---|---|---|---|', ...rows, ''].join('\n')
  );
}

// ---------------------------------------------------------------- main

const { sites, source } = await loadSites();
if (!sites.length) {
  console.error('هیچ سایتی برای بررسی نیست.');
  process.exit(1);
}
log(`بررسی ${sites.length} سایت (مهلت ${CONFIG.timeoutMs / 1000} ثانیه، ${CONFIG.concurrency} هم‌زمان)`);
const results = await pool(sites, CONFIG.concurrency, checkSite);
await writeData(results, source);
await report(results);
await writeSummary(results);
const up = results.filter((r) => r.state === 'up').length;
log(`پایان: ${up} از ${results.length} در دسترس.`);
