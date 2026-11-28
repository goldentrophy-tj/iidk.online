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
