import { Resolver } from 'node:dns/promises';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = new URL('../', import.meta.url);
const data = new URL('data/', root);
const denied = new BlockList();
for (const [ip, bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]]) denied.addSubnet(ip,bits,'ipv4');
const stateCodes = { up:'u', blocked:'b', error:'e', unreachable:'x' };
const slotSecs = 1800;

export function approvedUrl(raw, origins) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || isIP(url.hostname) || !url.hostname.includes('.') || !origins.has(url.origin)) throw new Error('Destination not approved');
  return url;
}
export function publicAddress(address) {
  return isIP(address) === 4 && !denied.check(address, 'ipv4');
}
export function classify(code) {
  if (code >= 200 && code < 300) return { state:'up', reason:'ok' };
  if ([401,403,451].includes(code)) return { state:'blocked', reason:'denied' };
  return { state:'error', reason:code >= 300 && code < 400 ? 'redirect' : 'http' };
}
export function appendSample(series, now, state, ms) {
  const slot = Math.floor(now / slotSecs) * slotSecs;
  return series.filter(([t]) => t > slot - 7 * 86400 && t < slot).concat([[slot,stateCodes[state],ms]]);
}

async function get(url, signal) {
  const resolver = new Resolver({ timeout:2500, tries:1 });
  const cancel = () => resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener('abort',cancel,{ once:true });
  let addresses;
  try { addresses = await resolver.resolve4(url.hostname); }
  finally { signal.removeEventListener('abort',cancel); }
  signal.throwIfAborted();
  if (!addresses.length || !addresses.every(publicAddress)) throw Object.assign(new Error('Non-public destination'),{code:'DESTINATION'});
  return new Promise((ok, fail) => {
    const req = request(url, { signal, agent:false, family:4, lookup:(_name, options, cb) => options.all ? cb(null,[{ address:addresses[0], family:4 }]) : cb(null,addresses[0],4), headers:{'user-agent':'website-monitor/2.0 (+https://github.com/alirezach/website-monitor)'} }, res => {
      ok({ code:res.statusCode, location:res.headers.location });
      res.destroy();
    });
    req.once('error',fail);
    req.end();
  });
}

async function attempt(site, origins) {
  const start = performance.now();
  const signal = AbortSignal.timeout(15_000);
  try {
    let url = approvedUrl(site.url, origins);
    for (let hop = 0; hop <= 3; hop++) {
      const {code,location} = await get(url,signal);
      const ms = Math.round(performance.now() - start);
      if (![301,302,303,307,308].includes(code) || !location || hop === 3) return { ...classify(code),code,ms };
      try { url = approvedUrl(new URL(location,url),origins); }
      catch { return { state:'error',reason:'redirect',code,ms }; }
    }
  } catch (err) {
    const key = err.code ?? '';
    const reason = signal.aborted || key === 'ETIMEOUT' ? 'timeout' : key === 'DESTINATION' ? 'destination' : ['ENOTFOUND','ENODATA','EAI_AGAIN'].includes(key) ? 'dns' : /CERT|TLS|SSL|VERIFY/i.test(key) ? 'tls' : 'network';
    return { state:['destination','tls'].includes(reason) ? 'error' : 'unreachable',reason,code:null,ms:null };
  }
}

async function main() {
  const source = JSON.parse(await readFile(new URL('sites.json',root),'utf8'));
  if (!Array.isArray(source) || !source.length || source.length > 64) throw new Error('Expected 1–64 approved sites');
  const origins = new Set(source.flatMap(s => {
    const url = new URL(s.url);
    return [url.origin,`https://${url.hostname.startsWith('www.') ? url.hostname.slice(4) : 'www.'+url.hostname}`];
  }));
  const keys = new Set();
  const sites = source.map(s => {
    const url = approvedUrl(s.url,origins);
    const key = url.hostname.replace(/^www\./,'');
    if (keys.has(key) || typeof s.name !== 'string' || !s.name.trim()) throw new Error('Invalid or duplicate site');
    keys.add(key);
    return { key, name:s.name, url:url.href };
  });
  const results = new Array(sites.length);
  let next = 0;
  await Promise.all(Array.from({length:4},async () => {
    while (next < sites.length) {
      const i = next++;
      const site = sites[i];
      let result = await attempt(site,origins);
      if (result.state === 'unreachable' || result.code >= 500) { await sleep(2000); result = await attempt(site,origins); }
      results[i] = { ...site,...result,checkedAt:new Date().toISOString() };
      console.log(`${site.key} ${result.state} ${result.code ?? result.reason}`);
    }
  }));
  await mkdir(data,{recursive:true});
  const now = Math.floor(Date.now()/1000);
  const generatedAt = new Date(now*1000).toISOString();
  let previous = {};
  try { previous = JSON.parse(await readFile(new URL('history.json',data),'utf8')).sites ?? {}; }
  catch (err) { if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
  const history = Object.fromEntries(results.map(r => [r.key,appendSample(Array.isArray(previous[r.key]) ? previous[r.key] : [],now,r.state,r.ms)]));
  for (const [name,payload] of Object.entries({
    'history.json':{ version:1,updatedAt:generatedAt,sites:history },
    'latest.json':{ version:1,generatedAt,intervalMinutes:30,source:'local',vantage:'github-actions',sites:results },
  })) {
    const temp = new URL(`${name}.tmp`,data);
    await writeFile(temp,JSON.stringify(payload)+'\n');
    await rename(temp,new URL(name,data));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
