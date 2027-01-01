/*

Copyright (C) 2026  Goldentrophy Software
https://tianjo.cc/goldentrophy/iidk.online

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.

*/

// Crash and low-FPS reports: scrubbing, signatures, cause scoring and cross-crash pattern analysis.
// A report is the previous session's state snapshot (written to disk by the menu every few seconds), its last 60 seconds of
// network events and menu actions, and the Unity log from the "Crash!!!" marker onward. The menu scrubs the log before sending,
// and everything is scrubbed again here.
const crypto = require('crypto');
const knownModules = require('./knownModules');

const RETENTION_DAYS = 60;
const MAX_BODY_BYTES = 192 * 1024;
const MAX_LOG = 48 * 1024;
const MAX_EVENTS = 400;
const KINDS = new Set(['crash', 'unclean', 'lowfps']);
const CAUSES = ['menu', 'others', 'external'];

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = days => new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);

// ---- Scrubbing: strip anything that could identify a person from log text ----
function scrub(text) {
    if (typeof text !== 'string') return '';
    // The body is untrusted. Cap it first so every pattern only ever sees MAX_LOG characters, and keep every repeat bounded
    // (or free of anything to backtrack into): a crafted log must never make these run for long, they block the whole server.
    return text.slice(0, MAX_LOG)
        .replace(/[A-Za-z]:\\Users\\[^\\\s"'<>|]{1,64}/gi, 'C:\\Users\\<user>')
        .replace(/\/(home|Users)\/[^/\s"']{1,64}/g, '/$1/<user>')
        .replace(/(https?:\/\/[^\s?"'<>]{1,300})\?[^\s"'<>]*/gi, '$1?<query>')
        .replace(/[\w.+-]{1,64}@[\w-]{1,63}\.[\w.-]{1,128}/g, '<email>')
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
        .replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, '<ip>')
        .replace(/\b7656119\d{10}\b/g, '<steamid>')
        .replace(/\b[0-9A-F]{14,16}\b/g, m => /[0-9]/.test(m) && /[A-F]/.test(m) ? '<id>' : m)
        .replace(/[A-Za-z0-9_-]{32,}/g, '<token>');
}

const safeText = (v, max) => typeof v === 'string' ? v.replace(/[^\x20-\x7E]/g, '').slice(0, max) : '';
const safeInt = (v, lo, hi, fallback = 0) => Number.isFinite(v) ? Math.min(Math.max(Math.round(v), lo), hi) : fallback;
const safeNum = (v, lo, hi, fallback = 0) => Number.isFinite(v) ? Math.min(Math.max(v, lo), hi) : fallback;
// Module names only count when the module exists in the menu
const nameList = (v, max) => Array.isArray(v) ? [...new Set(v.slice(0, max).map(x => knownModules.resolve(x)).filter(Boolean))] : [];

// ---- Signature: what the crash looks like, independent of addresses ----
function analyzeLog(log) {
    const marker = log.indexOf('Crash!!!');
    const text = marker >= 0 ? log.slice(marker) : log;
    // Bounded like scrub(): at most 2000 lines of 300 characters are looked at, so the frame patterns cannot be made to backtrack for long
    const lines = text.split(/\r?\n/, 2000).map(l => l.length > 300 ? l.slice(0, 300) : l);

    const frames = [];
    const managed = [];
    for (const line of lines) {
        const mono = /\(Mono JIT Code\)\s+(?:\([^)]{1,40}\)\s+)?([A-Za-z_][\w.`]*:[\w.<>$`]+)/.exec(line);
        if (mono) { if (managed.length < 12) managed.push(mono[1]); continue; }
        // "0x00007FF8... (UnityPlayer) UnityMain" or "at Namespace.Class.Method ()" or "Namespace.Class:Method ()"
        let m = /\(([^)\s]{2,60})\)\s+([A-Za-z_][\w.:<>$`]*)/.exec(line);
        if (m) { if (frames.length < 8) frames.push(`${m[1]}!${m[2]}`); continue; }
        m = /^\s*(?:at\s+)?([A-Za-z_][\w.]*[:.][A-Za-z_<][\w.<>$`]*)\s*\(/.exec(line);
        if (m && frames.length < 8) frames.push(m[1]);
    }
    const top = frames.slice(0, 6).concat(managed.slice(0, 6));
    const reasonLine = lines.find(l => !/SymGetSym|SymType|function-name/i.test(l) && /(exception|access violation|fatal|stack overflow|out of memory|device (lost|removed)|assertion|signal \d+|SIG[A-Z]+)/i.test(l)) || '';
    const reason = safeText(reasonLine.replace(/0x[0-9a-f]+/gi, '').trim(), 100);

    return { marker: marker >= 0, frames: top, managed, reason, text };
}

function signatureFor(kind, analysis) {
    if (kind === 'lowfps') return { sig: 'lowfps', title: 'Abnormally low FPS' };
    if (!analysis.frames.length && !analysis.reason)
        return { sig: kind === 'crash' ? 'crash-nostack' : 'unclean-exit', title: kind === 'crash' ? 'Crash, no stack found' : 'Unclean exit (no crash marker)' };

    const basis = [analysis.reason.replace(/\d+/g, '#'), ...analysis.frames.slice(0, 4).map(f => f.replace(/\d{3,}/g, '#')), ...analysis.managed.slice(0, 4)].join('|');
    const sig = crypto.createHash('sha1').update(basis).digest('hex').slice(0, 10);
    const short = f => f.split('.').slice(-1)[0];
    const m = analysis.managed.map(short);
    const chain = m.length ? ' | ' + (m.length > 4 ? m.slice(0, 3).join(' < ') + ' ... ' + m[m.length - 1] : m.join(' < ')) : '';
    return { sig, title: safeText(`${analysis.reason || 'Crash'}${analysis.frames[0] ? ' @ ' + analysis.frames[0] : ''}${chain}`, 220) };
}

// ---- Cause scoring: menu vs other players vs external (driver, VR runtime, memory, user) ----
function classify(report, analysis) {
    const scores = { menu: 0, others: 0, external: 0 };
    const evidence = [];
    const add = (cause, points, why) => { scores[cause] += points; evidence.push(`${cause} +${points}: ${why}`); };
    const log = analysis.text;
    const end = report.events.length ? Math.max(...report.events.map(e => e.t)) : 0;
    const recent = (secs) => report.events.filter(e => end - e.t <= secs);
    const frameText = analysis.frames.join(' ') + ' ' + analysis.reason;

    // Menu
    if (/iiMenu|Stupid ?Menu|Assembly-CSharp-firstpass|Harmony|MonoMod|BepInEx|DMD</i.test(frameText)) add('menu', 50, 'menu, patch or loader code in the crash stack');
    if (/iiMenu|HarmonyLib|MonoMod/i.test(log) && analysis.marker) add('menu', 10, 'menu or patching library named in the log after the crash marker');
    const lateToggle = report.toggles.filter(t => report.uptime - t.t <= 10 && report.uptime >= t.t);
    if (lateToggle.length) add('menu', 25, `module toggled within 10s of the end: ${lateToggle.slice(-3).map(t => t.name).join(', ')}`);
    else if (report.toggles.some(t => report.uptime - t.t <= 60)) add('menu', 10, 'module toggled within the last minute');
    if (report.patchErrors > 0) add('menu', 10, `${report.patchErrors} patch errors this session`);
    if (report.errorRate > 5) add('menu', 10, 'menu error rate was high before the end');

    // Other players
    const remote = recent(5).filter(e => !e.local && e.kind !== 'module');
    const bySender = {};
    for (const e of recent(10)) if (!e.local && e.actor) bySender[e.actor] = (bySender[e.actor] || 0) + 1;
    const [topSender, topCount] = Object.entries(bySender).sort((a, b) => b[1] - a[1])[0] || [];
    if (topCount > 600) add('others', 50, `${topSender} sent ${topCount} events in the last 10s`);
    else if (topCount > 150) add('others', 30, `${topSender} sent ${topCount} events in the last 10s`);
    const oversized = remote.filter(e => (e.argc || 0) > 50 || (e.maxStr || 0) > 1000);
    if (oversized.length) add('others', 35, `oversized remote event: ${oversized[oversized.length - 1].name}`);
    const lastEvent = report.events.filter(e => !e.local).sort((a, b) => b.t - a.t)[0];
    if (lastEvent && end - lastEvent.t <= 0.5 && report.kind !== 'lowfps') add('others', 15, `last remote event ${lastEvent.name} arrived right before the end`);

    // External
    if (/DXGI_ERROR|device (lost|removed|hung)|out of memory|VK_ERROR|nvwgf2umx|nvoglv|atidxx|amdxx|igd\w*umd|d3d11|GfxDevice/i.test(log)) add('external', 45, 'graphics driver or out-of-memory signature in the log');
    if (/OVR|OpenXR|openvr|vrcompositor|vrserver|oculus|libovr|steamvr/i.test(frameText)) add('external', 35, 'VR runtime in the crash stack');
    const memRatio = report.mem.workingSetMb && report.hw.ramMb ? report.mem.workingSetMb / report.hw.ramMb : 0;
    if (memRatio > 0.9) add('external', 30, `process used ${Math.round(memRatio * 100)}% of system memory`);
    else if (report.hw.vramMb && report.mem.gpuMb && report.mem.gpuMb / report.hw.vramMb > 0.95) add('external', 20, 'video memory nearly full');
    if (report.kind === 'unclean' && !analysis.marker) add('external', 25, 'exited without a crash marker (killed, power loss or forced close)');
    if (report.kind === 'crash' && !scores.menu && !scores.others && !remote.length && !report.toggles.length) add('external', 15, 'crashed with no menu activity and no remote events');

    const ranked = CAUSES.map(c => [c, scores[c]]).sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((s, [, v]) => s + v, 0);
    const cause = report.kind === 'lowfps' && ranked[0][1] < 40 ? 'unknown' : (ranked[0][1] >= 25 && ranked[0][1] > ranked[1][1] ? ranked[0][0] : 'unknown');
    return { cause, confidence: total ? Math.round((ranked[0][1] / total) * 100) : 0, scores, evidence };
}

function createCrashes({ dbRun, dbAll, dbGet, hashKey, livelog }) {
    const hits = new Map();
    const globalHits = [];

    async function init() {
        await dbRun(`CREATE TABLE IF NOT EXISTS tel_crashes (
            id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, day TEXT NOT NULL, install TEXT NOT NULL,
            kind TEXT NOT NULL, version TEXT, game_version TEXT, store TEXT, mode TEXT, platform TEXT,
            signature TEXT NOT NULL, title TEXT, cause TEXT NOT NULL, confidence INTEGER, scores TEXT, evidence TEXT,
            uptime INTEGER, fps_min REAL, players INTEGER, gamemode TEXT, hw TEXT, mem TEXT, room TEXT,
            modules TEXT, toggles TEXT, events TEXT, log TEXT)`);
        await dbRun('ALTER TABLE tel_crashes ADD COLUMN platform TEXT').catch(() => {});
        await dbRun('ALTER TABLE tel_crashes ADD COLUMN sigv INTEGER').catch(() => {});
        reanalyze().catch(e => console.error('Crash reanalyze failed:', e.message));
        await dbRun('CREATE INDEX IF NOT EXISTS tel_crashes_day ON tel_crashes (day, signature)');
        await purge();
        setInterval(() => purge().catch(e => console.error('Crash purge failed:', e.message)), 24 * 60 * 60 * 1000).unref();
        setInterval(() => { const now = Date.now(); for (const [k, v] of hits) { const f = v.filter(t => now - t < 3600000); f.length ? hits.set(k, f) : hits.delete(k); } }, 600000).unref();
    }

    // Rows saved before the signature learned managed frames get their title and signature rebuilt from the stored log, once
    async function reanalyze() {
        // Without this index every start reads the whole table, logs included, to find out there is nothing to do
        await dbRun('CREATE INDEX IF NOT EXISTS tel_crashes_sigv ON tel_crashes (sigv) WHERE sigv IS NULL OR sigv < 2');
        for (;;) {
            const rows = await dbAll("SELECT id, kind, log FROM tel_crashes WHERE sigv IS NULL OR sigv < 2 LIMIT 200");
            if (!rows.length) return;
            for (const r of rows) {
                const { sig, title } = signatureFor(r.kind, analyzeLog(r.log || ''));
                await dbRun('UPDATE tel_crashes SET signature = ?, title = ?, sigv = 2 WHERE id = ?', [sig, title, r.id]);
            }
        }
    }

    const purge = () => dbRun('DELETE FROM tel_crashes WHERE day < ?', [daysAgo(RETENTION_DAYS)]);

    // The client key comes from a header anyone can set, so a per-client limit alone is not enough: the whole endpoint is capped too,
    // and so is the number of clients remembered.
    const GLOBAL_PER_MINUTE = 60;
    const MAX_CLIENTS = 20000;

    function allow(clientKey) {
        const now = Date.now();
        while (globalHits.length && now - globalHits[0] > 60000) globalHits.shift();
        if (globalHits.length >= GLOBAL_PER_MINUTE) return false;
        if (!hits.has(clientKey) && hits.size >= MAX_CLIENTS) return false;
        globalHits.push(now);

        const list = (hits.get(clientKey) || []).filter(t => now - t < 3600000);
        if (list.length >= 6) { hits.set(clientKey, list); return false; }
        list.push(now);
        hits.set(clientKey, list);
        return true;
    }

    // Untrusted body -> clean report (or null)
    function validate(body) {
        if (!body || typeof body !== 'object' || body.v !== 1 || !KINDS.has(body.kind)) return null;
        if (typeof body.install !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(body.install)) return null;
        const version = safeText(body.version, 24), gameVersion = safeText(body.gameVersion, 24);
        if (!version || !gameVersion) return null;

        const hw = body.hw && typeof body.hw === 'object' ? body.hw : {};
        const mem = body.mem && typeof body.mem === 'object' ? body.mem : {};
        const room = body.room && typeof body.room === 'object' ? body.room : {};

        const events = (Array.isArray(body.events) ? body.events : []).slice(-MAX_EVENTS).map(e => ({
            t: safeNum(e && e.t, 0, 1e7), kind: safeText(e && e.kind, 12), name: safeText(e && e.name, 64),
            actor: safeText(e && e.actor, 8), local: !!(e && e.local), master: !!(e && e.master),
            argc: safeInt(e && e.argc, 0, 100000), maxStr: safeInt(e && e.maxStr, 0, 10000000), args: safeText(e && e.args, 120)
        })).filter(e => e.kind);

        const report = {
            install: crypto.createHmac('sha256', hashKey || 'telemetry').update('tel:' + body.install).digest('hex').slice(0, 32),
            kind: body.kind, version, gameVersion,
            store: ['steam', 'quest'].includes(body.store) ? body.store : 'unknown',
            platform: ['PC', 'Quest'].includes(body.platform) ? body.platform : 'unknown',
            mode: ['pc', 'vr'].includes(body.mode) ? body.mode : 'unknown',
            uptime: safeInt(body.uptime, 0, 86400 * 7),
            fpsMin: safeNum(body.fpsMin, 0, 10000),
            patchErrors: safeInt(body.patchErrors, 0, 100000),
            errorRate: safeNum(body.errorRate, 0, 100000),
            hw: { os: safeText(hw.os, 60), cpu: safeText(hw.cpu, 60), gpu: safeText(hw.gpu, 60), gpuDriver: safeText(hw.gpuDriver, 80), headset: safeText(hw.headset, 40), ramMb: safeInt(hw.ramMb, 0, 1e6), vramMb: safeInt(hw.vramMb, 0, 1e6) },
            mem: { workingSetMb: safeInt(mem.workingSetMb, 0, 1e6), monoMb: safeInt(mem.monoMb, 0, 1e6), gpuMb: safeInt(mem.gpuMb, 0, 1e6), gcMb: safeInt(mem.gcMb, 0, 1e6) },
            room: { inRoom: !!room.inRoom, players: safeInt(room.players, 0, 100), gamemode: safeText(room.gamemode, 40), region: safeText(room.region, 12), ping: safeInt(room.ping, 0, 100000), master: !!room.master },
            modules: nameList(body.modules, 200),
            toggles: (Array.isArray(body.toggles) ? body.toggles : []).slice(-60).map(t => ({ t: safeNum(t && t.t, 0, 1e7), name: knownModules.resolve(t && t.name) })).filter(t => t.name),
            events,
            log: scrub(typeof body.log === 'string' ? body.log : '')
        };
        return report;
    }

    async function record(report) {
        const analysis = analyzeLog(report.log);
        const { sig, title } = signatureFor(report.kind, analysis);
        const verdict = classify(report, analysis);
        const log = report.kind === 'lowfps' ? '' : analysis.text.slice(0, MAX_LOG);
        const now = new Date();
        const [saved] = await dbAll(`INSERT INTO tel_crashes
            (ts, day, install, kind, version, game_version, store, mode, platform, signature, title, cause, confidence, scores, evidence,
             uptime, fps_min, players, gamemode, hw, mem, room, modules, toggles, events, log, sigv)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)
            RETURNING id`,
            [now.toISOString(), now.toISOString().slice(0, 10), report.install, report.kind, report.version, report.gameVersion, report.store, report.mode, report.platform,
                sig, title, verdict.cause, verdict.confidence, JSON.stringify(verdict.scores), JSON.stringify(verdict.evidence),
                report.uptime, report.fpsMin, report.room.players, report.room.gamemode, JSON.stringify(report.hw), JSON.stringify(report.mem), JSON.stringify(report.room),
                JSON.stringify(report.modules), JSON.stringify(report.toggles), JSON.stringify(report.events), log]);
        if (livelog) {
            await livelog.add({
                type: report.kind, key: title, n: 1, version: report.version, gameVersion: report.gameVersion, store: report.store,
                platform: report.platform, mode: report.mode, who: report.install.slice(0, 6), cause: verdict.cause, ref: saved ? saved.id : null
            });
        }
        return { signature: sig, cause: verdict.cause };
    }

    const parse = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };

    async function detail(id) {
        const row = await dbGet('SELECT * FROM tel_crashes WHERE id = ?', [parseInt(id, 10) || 0]);
        if (!row) return null;
        for (const k of ['scores', 'evidence', 'hw', 'mem', 'room', 'modules', 'toggles', 'events']) row[k] = parse(row[k], k === 'scores' || k === 'hw' || k === 'mem' || k === 'room' ? {} : []);
        return row;
    }

    // Overview: counts, causes over time, and a pattern breakdown per crash signature
    async function overview(days, version, gameVersion) {
        days = Math.min(Math.max(parseInt(days, 10) || 30, 1), RETENTION_DAYS);
        const validVersion = v => typeof v === 'string' && /^[A-Za-z0-9_ .:+()/\-]{1,24}$/.test(v) ? v : null;
        version = validVersion(version);
        gameVersion = validVersion(gameVersion);
        const since = daysAgo(days);
        // tel_crashes and tel_counts both keep version and game_version, so the same filter narrows the reports and the baseline they are compared with
        const vf = (version ? ' AND version = ?' : '') + (gameVersion ? ' AND game_version = ?' : '');
        const args = [since, ...(version ? [version] : []), ...(gameVersion ? [gameVersion] : [])];
        const gameList = await dbAll('SELECT game_version AS k, COUNT(*) AS c FROM tel_crashes WHERE day >= ? GROUP BY game_version ORDER BY MAX(id) DESC LIMIT 30', [since]);

        const rows = await dbAll(`SELECT id, ts, day, install, kind, version, game_version, store, mode, signature, title, cause, confidence,
            uptime, fps_min, players, gamemode, modules, toggles, events, hw, mem FROM tel_crashes WHERE day >= ?${vf} ORDER BY id DESC LIMIT 3000`, args);

        const baseline = await dbAll(`SELECT key AS k, SUM(n) AS c FROM tel_counts WHERE kind = 'active' AND day >= ?${vf} GROUP BY key`, args);
        const reportsRow = await dbGet(`SELECT SUM(n) AS c FROM tel_counts WHERE kind = 'meta' AND key = 'reports' AND day >= ?${vf}`, args);
        const baselineMap = new Map(baseline.map(b => [b.k, b.c]));
        const baselineReports = Math.max((reportsRow && reportsRow.c) || 0, 1);

        const daily = {};
        const byKind = { crash: 0, unclean: 0, lowfps: 0 };
        const causes = { menu: 0, others: 0, external: 0, unknown: 0 };
        const groups = new Map();
        const uptimeBuckets = { '<2m': 0, '2-10m': 0, '10-30m': 0, '30-60m': 0, '>1h': 0 };
        const conditions = { game: {}, store: {}, mode: {} };
        const bump = (o, k) => { o[k || 'unknown'] = (o[k || 'unknown'] || 0) + 1; };

        for (const r of rows) {
            byKind[r.kind]++;
            causes[r.cause] = (causes[r.cause] || 0) + 1;
            const d = daily[r.day] || (daily[r.day] = { day: r.day, menu: 0, others: 0, external: 0, unknown: 0 });
            d[r.cause]++;

            if (r.kind !== 'lowfps') {
                const m = r.uptime / 60;
                uptimeBuckets[m < 2 ? '<2m' : m < 10 ? '2-10m' : m < 30 ? '10-30m' : m < 60 ? '30-60m' : '>1h']++;
            }
            bump(conditions.game, r.game_version); bump(conditions.store, r.store); bump(conditions.mode, r.mode);

            let g = groups.get(r.signature);
            if (!g) groups.set(r.signature, g = {
                signature: r.signature, title: r.title, kind: r.kind, count: 0, installs: new Set(), versions: {}, gameVersions: {}, causes: {},
                first: r.ts, last: r.ts, uptimes: [], players: [], modules: {}, toggled: {}, events: {}, samples: []
            });
            g.count++; g.installs.add(r.install);
            bump(g.versions, r.version); bump(g.gameVersions, r.game_version); bump(g.causes, r.cause);
            if (r.ts < g.first) g.first = r.ts; if (r.ts > g.last) g.last = r.ts;
            g.uptimes.push(r.uptime); g.players.push(r.players);
            if (g.samples.length < 5) g.samples.push(r.id);

            for (const name of new Set(parse(r.modules, []))) g.modules[name] = (g.modules[name] || 0) + 1;
            const toggled = new Set(parse(r.toggles, []).filter(t => r.uptime - t.t <= 30).map(t => t.name));
            for (const name of toggled) g.toggled[name] = (g.toggled[name] || 0) + 1;

            // Remote events seen in the final 10 seconds
            const events = parse(r.events, []);
            const end = events.length ? Math.max(...events.map(e => e.t)) : 0;
            const seen = new Set(events.filter(e => !e.local && end - e.t <= 10 && e.kind !== 'module').map(e => e.name));
            for (const name of seen) g.events[name] = (g.events[name] || 0) + 1;
        }

        const median = list => { const s = [...list].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
        const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);

        const patterns = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 25).map(g => {
            // Lift: how much more often a module was on in these crashes than across all telemetry reports
            const suspects = Object.entries(g.modules).map(([name, n]) => {
                const inGroup = n / g.count;
                const inBaseline = ((baselineMap.get(name) || 0) + 1) / (baselineReports + 2);
                return { name, rate: Math.round(inGroup * 100), lift: +(inGroup / inBaseline).toFixed(1), n };
            }).filter(s => s.n >= 2 && s.lift >= 1.5 && s.rate >= 30).sort((a, b) => b.lift - a.lift).slice(0, 6);

            const recentToggles = Object.entries(g.toggled).filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, n]) => ({ name, n }));
            const eventSuspects = Object.entries(g.events).map(([name, n]) => ({ name, rate: Math.round(n / g.count * 100), n })).filter(e => e.n >= 2 && e.rate >= 40).sort((a, b) => b.rate - a.rate).slice(0, 5);

            const dominant = top(g.causes, 1)[0] || ['unknown', 0];
            return {
                signature: g.signature, title: g.title, kind: g.kind, count: g.count, installs: g.installs.size, first: g.first, last: g.last,
                cause: dominant[0], causeShare: Math.round(dominant[1] / g.count * 100), causes: g.causes,
                versions: top(g.versions, 4), gameVersions: top(g.gameVersions, 4),
                medianUptime: median(g.uptimes), avgPlayers: +(g.players.reduce((s, v) => s + v, 0) / g.count).toFixed(1),
                suspectModules: suspects, recentToggles, suspectEvents: eventSuspects, samples: g.samples
            };
        });

        const toRecent = r => ({
            id: r.id, ts: r.ts, kind: r.kind, version: r.version, gameVersion: r.game_version, store: r.store, mode: r.mode,
            title: r.title, signature: r.signature, cause: r.cause, confidence: r.confidence, uptime: r.uptime, fpsMin: r.fps_min, players: r.players, gamemode: r.gamemode
        });
        const recent = rows.slice(0, 60).map(toRecent);
        const recentCrashes = rows.filter(r => r.kind === 'crash').slice(0, 60).map(toRecent);

        return {
            days, version, gameVersion, gameVersionList: gameList.map(g => g.k), total: rows.length, byKind, causes, daily: Object.values(daily).sort((a, b) => a.day.localeCompare(b.day)),
            uptimeBuckets, conditions: { game: top(conditions.game, 8), store: top(conditions.store, 4), mode: top(conditions.mode, 4) },
            patterns, recent, recentCrashes
        };
    }

    return { init, allow, validate, record, overview, detail, MAX_BODY_BYTES };
}

module.exports = { createCrashes, scrub };
