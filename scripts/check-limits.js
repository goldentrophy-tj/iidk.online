// Quick check that hostile input stays fast and unknown modules are dropped: node scripts/check-limits.js
const { scrub, createCrashes } = require('../crashes');
const { createTelemetry } = require('../telemetry');

const hostile = {
    hex: 'A'.repeat(190000),
    dots: 'a.'.repeat(95000),
    plain: 'a'.repeat(190000),
    http: 'http://'.repeat(27000),
    dash: 'a'.repeat(100000) + '-',
    path: 'C:\\Users\\'.repeat(15000),
    email: 'a'.repeat(100000) + '.',
};

let slowest = 0;
for (const [name, text] of Object.entries(hostile)) {
    const start = Date.now();
    scrub(text);
    const ms = Date.now() - start;
    slowest = Math.max(slowest, ms);
    console.log(`scrub ${name}: ${ms} ms`);
}

const crashes = createCrashes({ dbRun() { }, dbAll() { }, dbGet() { }, hashKey: 'k' });
const start = Date.now();
const crash = crashes.validate({
    v: 1, kind: 'crash', install: 'abcdefgh1234', version: '1.0', gameVersion: '1',
    log: 'a.'.repeat(95000) + '\n' + '(x)'.repeat(10000),
    modules: ['Platforms', 'Fake Mod', 'platforms'], toggles: [{ t: 1, name: 'Nope' }, { t: 2, name: 'Walk Simulator' }]
});
console.log(`crash validate: ${Date.now() - start} ms`, crash.modules, crash.toggles);

const telemetry = createTelemetry({ hashKey: 'k' });
const report = telemetry.validate({
    v: 1, install: 'abcdefgh1234', version: '1.0', gameVersion: '1',
    modules: [{ name: 'Platforms', n: 99999 }, { name: 'Platforms', n: 5 }, { name: 'Fake', n: 3 }, { name: 'walk simulator', n: 7 }, { name: 'Platforms', n: 150 }],
    active: ['Fake', 'Disconnect']
});
console.log(report.counts.filter(c => c.kind === 'module' || c.kind === 'active'));

if (slowest > 500) { console.error('FAIL: scrub is too slow'); process.exit(1); }

// One address cannot pass itself off as many installs
const { createInstallGate, LIMITS } = require('../installGate');
const gate = createInstallGate();
let admitted = 0;
for (let i = 0; i < 10; i++) if (gate.admit('1.2.3.4', 'install-' + i, 'telemetry')) admitted++;
console.log(`10 installs from one address: ${admitted} admitted (limit ${LIMITS.installsPerAddressHour} per hour)`);
let repeats = 0;
for (let i = 0; i < 20; i++) if (gate.admit('5.6.7.8', 'same-install', 'telemetry')) repeats++;
console.log(`20 reports from one install: ${repeats} admitted (limit ${LIMITS.reportsPerInstallHour.telemetry} per hour)`);
let hops = 0;
for (let i = 0; i < 10; i++) if (gate.admit('9.9.9.' + i, 'hopper', 'telemetry')) hops++;
console.log(`one install from 10 addresses: ${hops} admitted (limit ${LIMITS.addressesPerInstallDay})`);
if (admitted !== LIMITS.installsPerAddressHour || repeats !== LIMITS.reportsPerInstallHour.telemetry || hops !== LIMITS.addressesPerInstallDay) { console.error('install gate limits are wrong'); process.exit(1); }
