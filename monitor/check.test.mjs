import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedUrl, publicAddress, classify, appendSample } from './check.mjs';
const origins = new Set(['https://monitor.example']);
test('only approved HTTPS origins are allowed', () => {
  assert.equal(approvedUrl('https://monitor.example/status',origins).pathname,'/status');
  for (const url of ['http://monitor.example','https://other.example','https://monitor.example:8443','https://name@monitor.example']) assert.throws(() => approvedUrl(url,origins));
});
test('only public IPv4 addresses pass the network policy', () => {
  assert.equal(publicAddress('1.1.1.1'),true);
  for (const ip of ['127.0.0.1','192.0.2.1','10.0.0.1','169.254.0.1','100.64.0.1','224.0.0.1','::1']) assert.equal(publicAddress(ip),false);
});
test('HTTP classes do not claim geographic blocking', () => {
  for (const [code, state, reason] of [[200,'up','ok'],[403,'blocked','denied'],[401,'blocked','denied'],[406,'error','http'],[302,'error','redirect'],[503,'error','http']]) assert.deepEqual(classify(code),{state,reason});
});
test('repeat check replaces the sample in the same UTC slot', () => {
  assert.deepEqual(appendSample([[1800,'x',null]],1900,'up',42),[[1800,'u',42]]);
});
test('keeps gaps and drops samples outside the seven-day window', () => {
  const now = 7*86400;
  assert.deepEqual(appendSample([[0,'u',42],[now-3600,'x',null]],now,'up',10),[[now-3600,'x',null],[now,'u',10]]);
});
