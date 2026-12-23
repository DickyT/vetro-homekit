'use strict';
// Relay mode recovers by itself while the TV is up with its screen dark:
//   1. the relay is not up when the TV powers off (a NAS after a power cut);
//   2. the relay restarts while it stands in, and forgets the TV.
// Real shard and relay on this machine; stubbed TV and Bonjour.
//   node test/relay-recover-test.js

const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const root = path.join(__dirname, '..', 'homekit');
const hc = require(path.join(root, 'hap', 'crypto'));
const link = require(path.join(root, 'relaylink'));
const power = require(path.join(root, 'power'));

const SECRET = 'plugin-test-' + Math.random().toString(36).slice(2);
const PORT = 18145;
const VETRO = 18148;
process.env.HK_RELAY_CHECK_MS = '1500';
process.env.VETRO_PORT = String(VETRO);
const HAP = 18146;
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ': ' + detail : '')); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function stub(file, exports) {
  const p = require.resolve(path.join(root, file));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
const keys = [];
let lit = true;
let failHdmi = 0;
stub('hap/mdns', { advertise: () => ({ update() {}, restart() {}, stop() {}, status: () => null }) });
stub('tv', { Tv: class {
  key(name) {
    if (name === 'XF86DiscretHDMI2' && failHdmi > 0) { failHdmi--; return Promise.reject(new Error('POST /control -> 503 no root agent connected')); }
    keys.push(name);
    if (name === 'XF86PowerOff') lit = true;
    return Promise.resolve({});
  }
  launch() { return Promise.resolve({}); }
  readState() { return Promise.resolve({ pmState: lit ? 1 : 4, power: lit ? 'lcdon' : 'standby', screen: lit ? 1 : 0, foreground: 'APLauncher.Home', source: 'HDMI2', muted: false }); }
  hdmi() { return Promise.reject(new Error('not read in this test')); }
}, parseState: () => ({}) });

const acc = hc.edKeyPair();
const me = hc.edKeyPair();
const deviceId = 'AA:BB:CC:00:00:03';
let cfg = {
  deviceId, ltsk: acc.priv.toString('hex'), ltpk: acc.pub.toString('hex'), setupCode: '000-00-001', port: 18147, name: 'Test TV',
  pairings: { CTRL: { pub: me.pub.toString('hex'), admin: true } }, schema: 4, apps: [], sync: {}, custom: {}, hidden: {}, ports: {}, configNumber: 3,
  offMode: 'relay', deepSleepMin: 0, relay: { secret: SECRET, address: '127.0.0.1:' + PORT },
};
const ctx = {
  dir: root,
  config: { get: () => cfg, set(v) { cfg = v; } },
  execute: (cmd) => Promise.resolve({ stdout: cmd === power.STATE ? "('" + (lit ? 'lcdon' : 'lowpower') + "',)" : 'armed scope alive', stderr: '' }),
};
const state = (shard) => { let out = null; shard.route({ method: 'GET' }, { writeHead() {}, end(s) { out = JSON.parse(s); } }, 'state'); return out; };
const post = (shard, sub) => shard.route({ method: 'POST' }, { writeHead() {}, end() {} }, sub);
const startRelay = () => spawn('node', [path.join(__dirname, '..', 'relay', 'relay.js')], {
  stdio: 'ignore',
  env: Object.assign({}, process.env, { RELAY_SECRET: SECRET, RELAY_PORT: String(PORT), RELAY_HAP_PORT: String(HAP), RELAY_NAME: 'Recover Test Relay' }),
});
const standingIn = () => link.info({ ip: '127.0.0.1', port: PORT }).then((r) => r.standingIn, () => null);
async function until(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(200); }
  return false;
}
const stopRelay = (r) => new Promise((done) => { r.on('exit', done); r.kill(); });

(async () => {
  let shard = null;
  let relay = null;
  const vetro = http.createServer((req, res) => {
    const m = /^\/plugins\/homekit\/api\/(.+)$/.exec(req.url);
    if (!m || !shard || !shard.route(req, res, m[1])) { res.writeHead(404); res.end(); }
  }).listen(VETRO);
  const log = () => state(shard).log.slice(-3).join(' | ');
  try {
    shard = require(root)(ctx);
    shard.start();
    await wait(1200);
    lit = false;
    post(shard, 'standby');
    await wait(5000);
    check('no relay at power-off: not handed over', state(shard).relay.handedOver === false);
    const fails = state(shard).log.filter((l) => /handover failed/.test(l)).length;
    check('the same failure is logged once', fails === 1, fails + ' lines');

    relay = startRelay();
    check('handed over once the relay is up', await until(standingIn, 8000) && state(shard).relay.handedOver, log());

    await stopRelay(relay);
    await wait(3500);
    check('a relay that is away changes nothing', state(shard).relay.handedOver === true);
    relay = startRelay();
    check('handed over again after the relay restarted', await until(standingIn, 8000), log());

    lit = true;
    post(shard, 'power/lcdon/43');
    check('taken back when lit', await until(async () => !state(shard).relay.handedOver && await standingIn() === false, 5000), log());
    await wait(4000);
    check('a lit TV is never handed over', state(shard).relay.handedOver === false && await standingIn() === false);

    // The relay is gone when the TV lights up: HomeKit must still come back.
    lit = false;
    post(shard, 'standby');
    await until(standingIn, 5000);
    await stopRelay(relay);
    relay = null;
    lit = true;
    post(shard, 'power/lcdon/43');
    check('taken back without the relay', await until(() => !state(shard).relay.handedOver, 15000), log());
  } catch (e) {
    check('no exception', false, e.stack || e.message);
  } finally {
    try { if (shard) shard.stop(); } catch (e) { /* stopped */ }
    if (relay) relay.kill();
    vetro.close();
    process.exit(results.every(Boolean) ? 0 : 1);
  }
})();
