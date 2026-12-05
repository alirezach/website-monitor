/* مانیتور دسترسی — رابط کاربری
 * داده‌ها را از data/latest.json و data/history.json (تولیدشده توسط GitHub Actions) می‌خواند.
 * هیچ دادهٔ بیرونی با innerHTML درج نمی‌شود.
 */

const SLOT_MIN = 30;            // هر خانهٔ نوار = ۳۰ دقیقه
const SLOTS_DAY = (24 * 60) / SLOT_MIN;
const REFRESH_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;

const STATE = {
  up: { label: 'در دسترس', tone: 'up' },
  blocked: { label: 'دسترسی رد شد', tone: 'blocked' },
  error: { label: 'خطا', tone: 'down' },
  unreachable: { label: 'بی‌پاسخ', tone: 'down' },
};
const CODE_STATE = { u: 'up', b: 'blocked', e: 'error', x: 'unreachable' };
const TONE_ORDER = { down: 0, blocked: 1, up: 2, none: 3 };
const REASON = {
  ok: 'پاسخ عادی',
  denied: 'رد درخواست از نقطهٔ بررسی',
  redirect: 'تغییر مسیر تأیید نشد',
  destination: 'مقصد شبکه مجاز نیست',
  http: 'خطای HTTP',
  timeout: 'بی‌پاسخ در مهلت ۱۵ ثانیه',
  dns: 'نام دامنه پیدا نشد (DNS)',
  refused: 'سرور اتصال را رد کرد',
  reset: 'اتصال در میانه قطع شد',
  tls: 'گواهی امنیتی (TLS) نامعتبر',
  network: 'خطای شبکه',
};

// ------------------------------------------------------------ format

const nf = new Intl.NumberFormat('fa-IR');
const pf = new Intl.NumberFormat('fa-IR', { style: 'percent', maximumFractionDigits: 1 });
const rtf = new Intl.RelativeTimeFormat('fa', { numeric: 'auto' });
const timeFmt = new Intl.DateTimeFormat('fa-IR', { hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('fa-IR', { weekday: 'long' });
const dayShort = new Intl.DateTimeFormat('fa-IR', { weekday: 'short' });
const fullFmt = new Intl.DateTimeFormat('fa-IR', { dateStyle: 'medium', timeStyle: 'short' });

const n = (v) => nf.format(v);
const sf = new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
/** زمان پاسخ به ثانیه، چون «ms» در متن راست‌به‌چپ جابه‌جا می‌شود */
const secs = (ms) => (ms == null ? '—' : `${sf.format(ms / 1000)} ثانیه`);

function ago(date, now = Date.now()) {
  const s = Math.round((date - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return 'همین حالا';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  return rtf.format(Math.round(s / 86400), 'day');
}

function duration(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${n(Math.max(min, 1))} دقیقه`;
  const h = Math.round(min / 60);
  if (h < 48) return `${n(h)} ساعت`;
  return `${n(Math.round(h / 24))} روز`;
}

const hostOf = (url) => {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
};
const safeHref = (url) => (/^https?:\/\//i.test(url) ? url : null);
const toneOf = (state) => STATE[state]?.tone ?? 'none';

// ------------------------------------------------------------ dom

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ data

async function getJson(path) {
  const res = await fetch(`${path}?t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
  if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.status = res.status; throw e; }
  return res.json();
}

async function loadData() {
  const [latest, history] = await Promise.allSettled([getJson('data/latest.json'), getJson('data/history.json')]);
  if (latest.status === 'fulfilled') {
    const series = history.status === 'fulfilled' ? history.value?.sites ?? {} : {};
    return { kind: 'ok', latest: latest.value, series };
  }
  if (latest.reason?.status === 404) {
    const sites = await getJson('sites.json').catch(() => []);
    return { kind: 'first-run', latest: { sites: sites.map((s) => ({ ...s, key: hostOf(s.url) })) }, series: {} };
  }
  throw latest.reason;
}

function buildModel({ latest, series }) {
  const anchor = latest.generatedAt ? Date.parse(latest.generatedAt) : Date.now();
  const sites = (latest.sites ?? []).map((s, i) => {
    const raw = (series[s.key] ?? []).map(([t, c, ms]) => ({ t: t * 1000, state: CODE_STATE[c], ms }));
    return { ...s, order: i, tone: toneOf(s.state), history: raw };
  });
  sites.sort((a, b) => TONE_ORDER[a.tone] - TONE_ORDER[b.tone] || a.order - b.order);
  return { anchor, interval: latest.intervalMinutes ?? SLOT_MIN, sites };
}

/** آخرین ثبت در هر بازهٔ ۳۰ دقیقه‌ای، از قدیم به جدید */
function slots(history, anchor, count, offsetSlots = 0) {
  const span = SLOT_MIN * 60_000;
  const end = Math.floor(anchor / span) * span - offsetSlots * span;
  const out = Array.from({ length: count }, (_, i) => ({ to: end - (count - 1 - i) * span, entry: null }));
  for (const e of history) {
    if (e.t > end) continue;
    const idx = count - 1 - Math.floor((end - e.t) / span);
    if (idx >= 0 && idx < count) out[idx].entry = e;
  }
  return out;
}

function uptime(history, since) {
  const pts = history.filter((e) => e.t > since);
  if (!pts.length) return null;
  return pts.filter((e) => e.state === 'up').length / pts.length;
}

function median(values) {
  const v = values.filter((x) => x != null).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
}

function stateSince(history) {
  if (!history.length) return null;
  const last = history.at(-1).state;
  let t = history.at(-1).t;
  for (let i = history.length - 1; i >= 0 && history[i].state === last; i--) t = history[i].t;
  return t;
}

// ------------------------------------------------------------ render: hero

function renderHero(model, kind) {
  const total = model.sites.length;
  const by = (tone) => model.sites.filter((s) => s.tone === tone).length;
  const up = by('up'), blocked = by('blocked'), down = by('down');

  const headline = $('headline');
  headline.replaceChildren();
  if (kind === 'first-run') {
    headline.append('هنوز هیچ بررسی‌ای ثبت نشده.');
  } else if (up === total) {
    headline.append('همهٔ ', h('span', { class: 'figure' }, n(total)), ' سایت در آخرین بررسی پاسخ موفق دادند.');
  } else if (up === 0) {
    headline.append('هیچ‌کدام از ', h('span', { class: 'figure' }, n(total)), ' سایت در آخرین بررسی پاسخ موفق نداد.');
  } else {
    headline.append(h('span', { class: 'figure' }, n(up)), ' از ', n(total), ' سایت در آخرین بررسی پاسخ موفق دادند.');
  }

  const parts = [];
  if (blocked) parts.push(`${n(blocked)} سایت درخواست را رد کرد${blocked > 1 ? 'ند' : ''}`);
  if (down) parts.push(`${n(down)} سایت ${down > 1 ? 'خطا دادند یا پاسخ ندادند' : 'خطا داد یا پاسخ نداد'}`);
  $('breakdown').textContent =
    kind === 'first-run'
      ? 'نخستین اجرای خودکار به‌زودی انجام می‌شود. تا آن موقع می‌توانید سایت‌ها را از شبکهٔ خودتان بیازمایید.'
      : parts.length ? parts.join(' و ') + '.' : 'در این نوبت خطایی ثبت نشد.';

  const mosaic = $('mosaic');
  mosaic.replaceChildren(
    ...model.sites.map((s, i) =>
      h('span', { class: `tile tone-${s.tone}`, style: `--i:${i}`, title: `${s.name}: ${STATE[s.state]?.label ?? 'بدون داده'}` })
    )
  );
}

function renderClock(model, kind) {
  const clock = $('clock');
  const notice = $('notice');
  if (kind === 'first-run') { clock.hidden = true; return; }
  clock.hidden = false;
  const tick = () => {
    const now = Date.now();
    const elapsed = now - model.anchor;
    const intervalMs = model.interval * 60_000;
    const late = elapsed > intervalMs + 20 * 60_000;
    const left = intervalMs - elapsed;
    $('clockText').textContent =
      `آخرین بررسی ${ago(model.anchor, now)}، ${timeFmt.format(model.anchor)} · ` +
      (left > 60_000 ? `بعدی حدود ${duration(left)} دیگر` : late ? 'بررسی بعدی دیر کرده' : 'بررسی بعدی در صف است');
    $('clockFill').style.transform = `scaleX(${Math.min(elapsed / intervalMs, 1)})`;
    clock.classList.toggle('is-late', late);

    const stale = elapsed > 6 * 3600_000;
    notice.hidden = !stale;
    if (stale) notice.textContent = `داده‌ها ${duration(elapsed)} است به‌روز نشده‌اند. احتمالاً اجرای زمان‌بندی‌شدهٔ GitHub Actions متوقف شده؛ تب Actions مخزن را ببینید.`;
  };
  tick();
  clearInterval(renderClock.timer);
  renderClock.timer = setInterval(tick, 15_000);
}

// ------------------------------------------------------------ render: rows

const probeResults = new Map();
const openRows = new Set();
let currentFilter = 'all';

function stripBars(site, anchor) {
  return slots(site.history, anchor, SLOTS_DAY).map((slot, i) =>
    h('i', { class: `bar tone-${toneOf(slot.entry?.state)}`, dataset: { i } })
  );
}

function rowReadout(site) {
  return latencyParts(site.ms);
}
function latencyParts(ms) {
  return ms == null ? ['—'] : [sf.format(ms / 1000), h('small', {}, ' ثانیه')];
}

function renderRow(site, model, index) {
  const anchor = model.anchor;
  const up24 = uptime(site.history, anchor - 86400_000);
  const host = hostOf(site.url);
  const detailId = `detail-${host.replace(/[^a-z0-9]/gi, '-')}`;
  const daySlots = slots(site.history, anchor, SLOTS_DAY);

  const latencyCell = h('span', { class: 'num latency' }, ...rowReadout(site));
  const stateCell = h('span', { class: 'state' }, h('i', { class: `dot ${site.tone}` }), h('span', {}, STATE[site.state]?.label ?? 'بدون داده'));
  const strip = h('span', {
    class: 'strip',
    role: 'img',
    'aria-label': up24 == null ? 'بدون تاریخچه' : `سهم آزمون‌های موفق در ۲۴ ساعت: ${pf.format(up24)}`,
  }, ...stripBars(site, anchor));

  // امضای صفحه: روی نوار حرکت کنید تا آن لحظه در همان ردیف بازپخش شود
  const scrub = (ev) => {
    const bar = ev.target.closest('.bar');
    if (!bar) return;
    const slot = daySlots[Number(bar.dataset.i)];
    strip.querySelectorAll('.bar.is-hot').forEach((b) => b.classList.remove('is-hot'));
    bar.classList.add('is-hot');
    strip.classList.add('is-scrubbing');
    const e = slot.entry;
    latencyCell.replaceChildren(...latencyParts(e?.ms));
    stateCell.replaceChildren(h('i', { class: `dot ${toneOf(e?.state)}` }), h('span', {}, e ? STATE[e.state].label : 'بدون داده'));
    stateCell.classList.add('is-past');
    showTip(bar, `${dayFmt.format(slot.to)}، ساعت ${timeFmt.format(slot.to)} · ${e ? STATE[e.state].label : 'بدون داده'}`);
  };
  const unscrub = () => {
    strip.classList.remove('is-scrubbing');
    strip.querySelectorAll('.bar.is-hot').forEach((b) => b.classList.remove('is-hot'));
    latencyCell.replaceChildren(...rowReadout(site));
    stateCell.replaceChildren(h('i', { class: `dot ${site.tone}` }), h('span', {}, STATE[site.state]?.label ?? 'بدون داده'));
    stateCell.classList.remove('is-past');
    hideTip();
  };
  strip.addEventListener('pointermove', scrub);
  strip.addEventListener('pointerleave', unscrub);

  const probeLine = h('span', { class: 'probe-line' });
  paintProbe(probeLine, probeResults.get(site.key));

  const detail = h('div', { class: 'detail', id: detailId, inert: true }, h('div', { class: 'detail-inner' }, renderDetail(site, model)));

  const row = h('button', {
    type: 'button',
    class: 'row',
    'aria-expanded': 'false',
    'aria-controls': detailId,
    onclick: () => setOpen(row.getAttribute('aria-expanded') !== 'true'),
  },
    h('span', { class: 'who' },
      h('span', { class: 'name' }, site.name),
      h('span', { class: 'host', dir: 'ltr' }, host),
      probeLine),
    strip,
    h('span', { class: 'num uptime' }, up24 == null ? '—' : pf.format(up24)),
    latencyCell,
    stateCell,
    h('span', { class: 'chev', 'aria-hidden': 'true' })
  );

  const li = h('li', { class: 'site', dataset: { tone: site.tone, key: site.key }, style: `--i:${index}` }, row, detail);
  function setOpen(open) {
    row.setAttribute('aria-expanded', String(open));
    li.classList.toggle('is-open', open);
    detail.inert = !open;
    if (open) openRows.add(site.key); else openRows.delete(site.key);
  }
  if (openRows.has(site.key)) setOpen(true);
  return li;
}

function renderDetail(site, model) {
  const anchor = model.anchor;
  const since = stateSince(site.history);
  const up7 = uptime(site.history, anchor - 7 * 86400_000);
  const med = median(site.history.filter((e) => e.t >= anchor - 86400_000).map((e) => e.ms));
  const reason = site.reason === 'http' && site.code ? `کد ${n(site.code)}، ${REASON.http}` : REASON[site.reason] ?? '—';
  const codeText = site.code ? `${reason}${site.reason !== 'http' ? ` (کد ${n(site.code)})` : ''}` : reason;
  const href = safeHref(site.url);

  const facts = h('dl', { class: 'facts' },
    fact('آخرین پاسخ', codeText),
    fact('در این وضعیت', since ? `از ${duration(anchor - since)} پیش` : '—'),
    fact('سهم آزمون‌های موفق در ۷ روز', up7 == null ? '—' : pf.format(up7)),
    fact('میانهٔ زمان پاسخ', secs(med)),
  );

  // هفت ردیف، هر ردیف یک روز؛ هر خانه ۳۰ دقیقه
  const week = h('div', { class: 'week', role: 'img', 'aria-label': `تاریخچهٔ هفت روز اخیر ${site.name}` });
  for (let d = 6; d >= 0; d--) {
    const daySlots = slots(site.history, anchor, SLOTS_DAY, d * SLOTS_DAY);
    week.append(
      h('span', { class: 'week-day' }, d === 0 ? 'امروز' : dayShort.format(daySlots.at(-1).to)),
      h('span', { class: 'week-row' }, ...daySlots.map((s) => h('i', { class: `cell tone-${toneOf(s.entry?.state)}` })))
    );
  }

  return [
    facts,
    site.history.length ? week : h('p', { class: 'muted' }, 'هنوز تاریخچه‌ای ثبت نشده.'),
    h('p', { class: 'detail-links' },
      href && h('a', { href, rel: 'noopener noreferrer', target: '_blank' }, `باز کردن ${hostOf(site.url)}`),
      site.checkedAt && h('span', { class: 'muted' }, `بررسی‌شده در ${fullFmt.format(Date.parse(site.checkedAt))}`)),
  ];
}

function fact(label, value) {
  return h('div', {}, h('dt', {}, label), h('dd', {}, value));
}

function renderList(model) {
  const list = $('sites');
  const firstPaint = list.getAttribute('aria-busy') === 'true';
  list.replaceChildren(...model.sites.map((s, i) => renderRow(s, model, i)));
  list.classList.toggle('enter', firstPaint);
  list.setAttribute('aria-busy', 'false');

  const counts = { all: model.sites.length, up: 0, blocked: 0, down: 0 };
  for (const s of model.sites) if (s.tone in counts) counts[s.tone]++;
  document.querySelectorAll('[data-count]').forEach((el) => { el.textContent = n(counts[el.dataset.count]); });
  applyFilter();
}

function applyFilter() {
  let shown = 0;
  document.querySelectorAll('#sites .site').forEach((li) => {
    const show = currentFilter === 'all' || li.dataset.tone === currentFilter;
    li.hidden = !show;
    if (show) shown++;
  });
  const empty = $('empty');
  empty.hidden = shown > 0;
  if (!shown) empty.textContent = 'سایتی با این وضعیت نیست.';
}

// ------------------------------------------------------------ tooltip

const tip = $('tip');
function showTip(anchorEl, text) {
  tip.textContent = text;
  tip.hidden = false;
  const r = anchorEl.getBoundingClientRect();
  const w = tip.offsetWidth;
  const x = Math.min(Math.max(r.left + r.width / 2 - w / 2, 8), innerWidth - w - 8);
  tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(r.top - tip.offsetHeight - 10)}px)`;
}
function hideTip() { tip.hidden = true; }

// ------------------------------------------------------------ probe (from visitor's network)

function paintProbe(el, res) {
  el.replaceChildren();
  el.className = 'probe-line';
  if (!res) return;
  if (res === 'pending') { el.classList.add('is-pending'); el.append('شبکهٔ شما: در حال آزمون…'); return; }
  el.classList.add(res.ok ? 'is-ok' : 'is-fail');
  el.append(res.ok ? 'شبکهٔ شما: پاسخ دریافت شد، وضعیت نامعلوم' : 'شبکهٔ شما: پاسخی دریافت نشد');
}

async function probe(url) {
  const target = url.replace(/^http:/i, 'https:'); // صفحهٔ https اجازهٔ درخواست http نمی‌دهد
  const t0 = performance.now();
  try {
    await fetch(target, { mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return { ok: true, ms: Math.round(performance.now() - t0) };
  } catch {
    return { ok: false };
  }
}

async function runProbe(model) {
  const btn = $('probeBtn');
  const label = $('probeLabel');
  btn.disabled = true;
  btn.classList.add('is-busy');
  let done = 0;
  const paint = (key) => {
    const el = document.querySelector(`.site[data-key="${CSS.escape(key)}"] .probe-line`);
    if (el) paintProbe(el, probeResults.get(key));
  };
  model.sites.forEach((s) => { probeResults.set(s.key, 'pending'); paint(s.key); });
  label.textContent = `در حال آزمون… ${n(0)} از ${n(model.sites.length)}`;

  const queue = [...model.sites];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const s = queue.shift();
      probeResults.set(s.key, await probe(s.url));
      paint(s.key);
      label.textContent = `در حال آزمون… ${n(++done)} از ${n(model.sites.length)}`;
    }
  }));
  const ok = model.sites.filter((s) => probeResults.get(s.key)?.ok).length;
  label.textContent = `از شبکهٔ شما ${n(ok)} از ${n(model.sites.length)} پاسخ داد · دوباره`;
  btn.disabled = false;
  btn.classList.remove('is-busy');
}

// ------------------------------------------------------------ boot

let model = null;

async function refresh({ first = false } = {}) {
  try {
    const data = await loadData();
    model = buildModel(data);
    renderHero(model, data.kind);
    renderClock(model, data.kind);
    renderList(model);
    if (!model.sites.length) {
      const empty = $('empty');
      empty.hidden = false;
      empty.textContent = 'فهرست سایت‌ها خالی است.';
    }
  } catch (err) {
    console.error(err);
    if (first) {
      $('headline').replaceChildren('داده‌ها بارگذاری نشد.');
      $('breakdown').replaceChildren('اتصال اینترنت را بررسی کنید و ', h('button', { type: 'button', class: 'link', onclick: () => refresh({ first: true }) }, 'دوباره تلاش کنید'), '.');
      $('sites').setAttribute('aria-busy', 'false');
    }
  }
}

$('filters').addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-filter]');
  if (!btn) return;
  currentFilter = btn.dataset.filter;
  document.querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
  applyFilter();
});
$('probeBtn').addEventListener('click', () => model && runProbe(model));
addEventListener('scroll', hideTip, { passive: true });

document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);

refresh({ first: true });
