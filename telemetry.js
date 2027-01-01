/*

Copyright (C) 2027  Goldentrophy Software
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

// Anonymous menu usage telemetry: validated ingest, daily aggregate storage and the queries behind the admin dashboard.
// Nothing here stores IP addresses, user IDs, display names or room codes. Installs are a random ID that is HMAC'd before storage.
const crypto = require('crypto');

const RETENTION_DAYS = 180;
const ERROR_EXPIRY_DAYS = 3;
const MAX_BODY_BYTES = 32 * 1024;
const RATE_LIMIT = { windowMs: 60 * 60 * 1000, max: 12 }; // per client, per hour (the menu sends about 6 per hour)

const STORES = new Set(['steam', 'quest', 'unknown']);
const MODES = new Set(['pc', 'vr', 'unknown']);
const PLATFORMS = new Set(['PC', 'Quest']);
const UPDATE_EVENTS = new Set(['prompted', 'started', 'completed', 'failed']);
// Yes/no flags a menu install can report (the menu never sends anything but these names)
const FEATURES = new Set(['poll_shown', 'poll_answered', 'tutorial_watched', 'new_install', 'menu_networking',
    'friends_opened', 'friends_has_friend', 'friends_interacted', 'achievements_opened',
    'legacy_opened', 'legacy_used', 'detected_opened', 'detected_used',
    'settings_opened', 'settings_gear_used', 'prev_qubit', 'prev_poison', 'prev_seralyth', 'migrated_prefs',
    'mirror_used']);
// The current theme arrives as theme:<name>, in a restricted alphabet, one per report
const THEME_FEATURE = /^theme:[A-Za-z0-9 .'&+_-]{1,32}$/;
const PERF_BUCKETS = ['lt30', 'mid', 'gt60'];
const knownModules = require('./knownModules');
const MAX_MODULE_TOGGLES = 200; // per module per report: a person cannot toggle one mod more than this in ten minutes

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = days => new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);

// Free text is restricted to a safe alphabet so nothing odd ends up in the database or the dashboard
function clean(value, max) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length >= 1 && trimmed.length <= max && /^[A-Za-z0-9_ .:+()/\-]+$/.test(trimmed) ? trimmed : null;
}

function count(value, max) {
    return Number.isInteger(value) && value >= 1 && value <= max ? value : null;
}

function createTelemetry({ dbRun, dbAll, dbGet, statsAll, hashKey, livelog }) {
    const hits = new Map(); // ip -> timestamps

    async function init() {
        await dbRun(`CREATE TABLE IF NOT EXISTS tel_installs (
            day TEXT NOT NULL, install TEXT NOT NULL, version TEXT, game_version TEXT, store TEXT, mode TEXT,
            PRIMARY KEY (day, install))`);
        await dbRun('ALTER TABLE tel_installs ADD COLUMN platform TEXT').catch(() => {});
        await dbRun(`CREATE TABLE IF NOT EXISTS tel_counts (
            day TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, version TEXT NOT NULL, game_version TEXT NOT NULL, n INTEGER NOT NULL,
            PRIMARY KEY (day, kind, key, version, game_version))`);
        await dbRun(`CREATE TABLE IF NOT EXISTS tel_features (
            day TEXT NOT NULL, install TEXT NOT NULL, feature TEXT NOT NULL, version TEXT NOT NULL,
            PRIMARY KEY (day, install, feature))`);
        await dbRun('CREATE INDEX IF NOT EXISTS tel_counts_kind_day ON tel_counts (kind, day)');
        const purge = () => purgeOld().catch(e => console.error('Telemetry purge failed:', e.message));
        setTimeout(purge, 60000).unref();
        setInterval(purge, 24 * 60 * 60 * 1000).unref();
        setInterval(pruneHits, 10 * 60 * 1000).unref();
    }

    async function purgeOld() {
        const cutoff = daysAgo(RETENTION_DAYS);
        await dbRun('DELETE FROM tel_installs WHERE day < ?', [cutoff]);
        await dbRun('DELETE FROM tel_counts WHERE day < ?', [cutoff]);
        await dbRun('DELETE FROM tel_features WHERE day < ?', [cutoff]);
        // Finding the expired errors can take a minute on a busy disk, so it runs on the read connection and only the deletes touch the main one
        const expired = await statsAll(`SELECT rowid AS id FROM tel_counts WHERE kind = 'error' AND key IN (
            SELECT key FROM tel_counts WHERE kind = 'error' GROUP BY key HAVING MAX(day) < ?)`, [daysAgo(ERROR_EXPIRY_DAYS)]);
        for (let i = 0; i < expired.length; i += 200) {
            const ids = expired.slice(i, i + 200).map(row => row.id);
            await dbRun(`DELETE FROM tel_counts WHERE rowid IN (${ids.map(() => '?').join(',')})`, ids);
        }
    }

    function pruneHits() {
        const now = Date.now();
        for (const [ip, list] of hits) {
            const fresh = list.filter(t => now - t < RATE_LIMIT.windowMs);
            if (fresh.length) hits.set(ip, fresh); else hits.delete(ip);
        }
    }

    // Returns true if this client may send another report
    // The client key comes from a header anyone can set, so the whole endpoint is capped too, and so is the number of clients remembered
    const globalHits = [];
    const GLOBAL_PER_MINUTE = 600;
    const MAX_CLIENTS = 50000;

    function allow(clientKey) {
        const now = Date.now();
        while (globalHits.length && now - globalHits[0] > 60000) globalHits.shift();
        if (globalHits.length >= GLOBAL_PER_MINUTE) return false;
        if (!hits.has(clientKey) && hits.size >= MAX_CLIENTS) return false;
        globalHits.push(now);

        const list = (hits.get(clientKey) || []).filter(t => now - t < RATE_LIMIT.windowMs);
        if (list.length >= RATE_LIMIT.max) { hits.set(clientKey, list); return false; }
        list.push(now);
        hits.set(clientKey, list);
        return true;
    }

    // Turns an untrusted request body into a clean report, or null if it does not match the schema
    function validate(body) {
        if (!body || typeof body !== 'object' || body.v !== 1) return null;
        if (typeof body.install !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(body.install)) return null;

        const version = clean(body.version, 24);
        const gameVersion = clean(body.gameVersion, 24);
        if (!version || !gameVersion) return null;

        const report = {
            install: crypto.createHmac('sha256', hashKey || 'telemetry').update('tel:' + body.install).digest('hex').slice(0, 32),
            version,
            gameVersion,
            store: STORES.has(body.store) ? body.store : 'unknown',
            platform: PLATFORMS.has(body.platform) ? body.platform : 'unknown',
            mode: MODES.has(body.mode) ? body.mode : 'unknown',
            counts: [], // { kind, key, n }
            features: [...new Set((Array.isArray(body.features) ? body.features.slice(0, 40) : []).filter(f => typeof f === 'string' && (FEATURES.has(f) || THEME_FEATURE.test(f))))]
                .filter((f, i, all) => !f.startsWith('theme:') || all.findIndex(x => x.startsWith('theme:')) === i)
        };

        const list = (value, max) => Array.isArray(value) ? value.slice(0, max) : [];

        for (const e of list(body.errors, 50)) {
            const key = clean(e && e.key, 80), n = count(e && e.n, 100000);
            if (key && n) report.counts.push({ kind: 'error', key, n });
        }
        // Only modules that exist in the menu count, under their official name, and one name only once per report
        const seenModules = new Set();
        for (const m of list(body.modules, 400)) {
            const key = knownModules.resolve(m && m.name), n = count(m && m.n, MAX_MODULE_TOGGLES);
            if (key && n && !seenModules.has(key)) { seenModules.add(key); report.counts.push({ kind: 'module', key, n }); }
        }
        for (const p of list(body.patches, 50)) {
            const key = clean(p && p.name, 80), n = count(p && p.n, 1000);
            if (key && n) report.counts.push({ kind: 'patch', key, n });
        }
        // Baselines the crash analysis compares against: which modules were on, and which remote events were seen
        for (const name of new Set(list(body.active, 200).map(a => knownModules.resolve(a)).filter(Boolean)))
            report.counts.push({ kind: 'active', key: name, n: 1 });
        for (const e of list(body.events, 40)) {
            const key = clean(e && e.name, 64), n = count(e && e.n, 10000000);
            if (key && n) report.counts.push({ kind: 'event', key, n });
        }
        report.counts.push({ kind: 'meta', key: 'reports', n: 1 });
        for (const u of list(body.updates, 10)) {
            if (!u || !UPDATE_EVENTS.has(u.event)) continue;
            report.counts.push({ kind: 'update', key: u.event, n: 1 });
            const step = clean(u.step, 40);
            if (u.event === 'failed' && step) report.counts.push({ kind: 'update_fail', key: step, n: 1 });
        }
        if (body.perf && typeof body.perf === 'object') {
            for (const state of ['open', 'closed']) {
                const buckets = body.perf[state];
                if (!Array.isArray(buckets) || buckets.length !== PERF_BUCKETS.length) continue;
                buckets.forEach((seconds, i) => {
                    const n = count(seconds, 86400);
                    if (n) report.counts.push({ kind: 'perf', key: `${state}:${PERF_BUCKETS[i]}`, n });
                });
            }
        }
        return report;
    }

    async function record(report) {
        const day = today();
        await dbRun(`INSERT OR REPLACE INTO tel_installs (day, install, version, game_version, store, mode, platform) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [day, report.install, report.version, report.gameVersion, report.store, report.mode, report.platform]);
        for (const feature of report.features)
            await dbRun('INSERT OR IGNORE INTO tel_features (day, install, feature, version) VALUES (?, ?, ?, ?)', [day, report.install, feature, report.version]);
        for (const c of report.counts) {
            await dbRun(`INSERT INTO tel_counts (day, kind, key, version, game_version, n) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (day, kind, key, version, game_version) DO UPDATE SET n = n + excluded.n`,
                [day, c.kind, c.key, report.version, report.gameVersion, c.n]);
        }

        if (livelog)
            for (const c of report.counts)
                if (c.kind === 'error' || c.kind === 'patch' || c.kind === 'update_fail')
                    await livelog.add({
                        type: c.kind, key: c.key, n: c.n, version: report.version, gameVersion: report.gameVersion,
                        store: report.store, platform: report.platform, mode: report.mode, who: report.install.slice(0, 6)
                    });
    }

    let popularCache = null, popularAt = 0, popularRefresh = null;

    async function refreshPopular() {
        try {
            const rows = await statsAll(`SELECT key AS k, SUM(n) AS c FROM tel_counts WHERE kind = 'active' AND day >= ? GROUP BY key ORDER BY c DESC, k LIMIT 100`, [daysAgo(30)]);
            popularCache = rows.map(r => r.k);
            popularAt = Date.now();
        } finally {
            popularRefresh = null;
        }
    }

    // Rebuilt once an hour. Visitors get the previous list while that runs, and only the first request after a start waits
    async function popular() {
        if (!popularCache || Date.now() - popularAt > 60 * 60 * 1000) {
            if (!popularRefresh) {
                popularRefresh = refreshPopular();
                popularRefresh.catch(e => console.error('Popular mods refresh failed:', e.message));
            }
            if (!popularCache) await popularRefresh;
        }
        return popularCache;
    }

    // Everything the admin dashboard shows, for the last `days` days, optionally for one menu version
    async function summary(days, version) {
        days = Math.min(Math.max(parseInt(days, 10) || 30, 1), RETENTION_DAYS);
        version = clean(version, 24);
        const since = daysAgo(days);

        const vf = version ? ' AND version = ?' : '';
        const p = extra => version ? [since, ...(extra || []), version] : [since, ...(extra || [])];
        const counts = (kind, select, group, order, limit) => dbAll(
            `SELECT ${select} FROM tel_counts WHERE kind = ? AND day >= ?${vf} ${group} ${order || ''} ${limit ? 'LIMIT ' + limit : ''}`,
            version ? [kind, since, version] : [kind, since]);
        const distribution = column => dbAll(
            `SELECT COALESCE(${column}, 'unknown') AS k, COUNT(DISTINCT install) AS c FROM tel_installs WHERE day >= ? GROUP BY k ORDER BY c DESC LIMIT 20`, [since]);

        const [dau, unique, versions, gameVersions, stores, modes, platforms, versionList,
            errors, errorsDaily, modules, modulesLeast, features, newUsers, perf, perfDaily, updates, updateFails, patches, moduleTotal] = await Promise.all([
            dbAll(`SELECT day, COUNT(*) AS c FROM tel_installs WHERE day >= ?${vf} GROUP BY day ORDER BY day`, p()),
            dbGet(`SELECT COUNT(DISTINCT install) AS c FROM tel_installs WHERE day >= ?${vf}`, p()),
            distribution('version'),
            distribution('game_version'),
            distribution('store'),
            distribution('mode'),
            distribution('platform'),
            dbAll(`SELECT version AS k, MAX(day) AS last FROM tel_installs WHERE day >= ? GROUP BY version ORDER BY last DESC, version DESC LIMIT 30`, [daysAgo(RETENTION_DAYS)]),
            counts('error', "key AS k, SUM(n) AS c, COUNT(DISTINCT version) AS v, MAX(day) AS last", `GROUP BY key HAVING MAX(day) >= '${daysAgo(ERROR_EXPIRY_DAYS)}'`, 'ORDER BY c DESC', 40),
            counts('error', 'day, SUM(n) AS c', 'GROUP BY day', 'ORDER BY day'),
            counts('module', 'key AS k, SUM(n) AS c', 'GROUP BY key', 'ORDER BY c DESC', 200),
            counts('module', 'key AS k, SUM(n) AS c', 'GROUP BY key HAVING SUM(n) >= 100', 'ORDER BY c ASC, k ASC', 200),
            dbAll(`SELECT feature AS k, COUNT(DISTINCT install) AS c FROM tel_features WHERE day >= ?${vf} GROUP BY feature`, p()),
            // New users (a week old or less) and how many of them watched the tutorial
            dbGet(`SELECT COUNT(DISTINCT n.install) AS total, COUNT(DISTINCT t.install) AS tutorial FROM tel_features n
                LEFT JOIN tel_features t ON t.install = n.install AND t.feature = 'tutorial_watched' AND t.day >= ?
                WHERE n.feature = 'new_install' AND n.day >= ?${version ? ' AND n.version = ?' : ''}`, version ? [since, since, version] : [since, since]),
            counts('perf', 'key AS k, SUM(n) AS c', 'GROUP BY key'),
            counts('perf', 'day, key AS k, SUM(n) AS c', 'GROUP BY day, key', 'ORDER BY day'),
            counts('update', 'key AS k, SUM(n) AS c', 'GROUP BY key'),
            counts('update_fail', 'key AS k, SUM(n) AS c', 'GROUP BY key', 'ORDER BY c DESC', 20),
            counts('patch', "key AS k, SUM(n) AS c, GROUP_CONCAT(DISTINCT game_version) AS gv, MAX(day) AS last", 'GROUP BY key', 'ORDER BY c DESC', 40),
            counts('module', 'SUM(n) AS c', '')
        ]);

        const today_ = await dbGet(`SELECT COUNT(*) AS c FROM tel_installs WHERE day = ?${vf}`, version ? [today(), version] : [today()]);

        return {
            days, version: version || null, generated: new Date().toISOString(),
            installs: { unique: unique ? unique.c : 0, today: today_ ? today_.c : 0, daily: dau },
            versions, gameVersions, stores, modes, platforms, versionList: versionList.map(v => v.k),
            errors: { top: errors, daily: errorsDaily },
            modules: { top: modules, least: modulesLeast, total: moduleTotal[0] ? moduleTotal[0].c || 0 : 0 },
            features: Object.fromEntries(features.map(f => [f.k, f.c])),
            newUsers: { total: newUsers ? newUsers.total : 0, tutorial: newUsers ? newUsers.tutorial : 0 },
            perf: { totals: perf, daily: perfDaily },
            updates: { funnel: updates, failures: updateFails },
            patches
        };
    }

    return { init, allow, validate, record, summary, popular, MAX_BODY_BYTES };
}

module.exports = { createTelemetry };
