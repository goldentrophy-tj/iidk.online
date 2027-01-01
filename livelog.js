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

// Live feed behind the admin Log tab: every error, patch failure, update failure and crash report as it arrives, newest last.
// Rows carry no personal data. "who" is the first six characters of the already hashed install id, enough to tell whether
// several lines come from the same install without being able to identify it.
const RETENTION_DAYS = 3;
const MAX_ROWS = 20000;
const MAX_QUERY = 500;
const TYPES = new Set(['error', 'patch', 'update_fail', 'crash', 'unclean', 'lowfps']);

const safeText = (v, max) => typeof v === 'string' ? v.replace(/[^\x20-\x7E]/g, '').slice(0, max) : '';

function createLiveLog({ dbRun, dbAll }) {
    async function init() {
        await dbRun(`CREATE TABLE IF NOT EXISTS tel_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, type TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL,
            version TEXT, game_version TEXT, store TEXT, platform TEXT, mode TEXT, who TEXT, cause TEXT, ref INTEGER)`);
        await dbRun('CREATE INDEX IF NOT EXISTS tel_log_type ON tel_log (type, id)');
        setTimeout(() => purge().catch(e => console.error('Log purge failed:', e.message)), 60000).unref();
        setInterval(() => purge().catch(e => console.error('Log purge failed:', e.message)), 60 * 60 * 1000).unref();
    }

    async function purge() {
        await dbRun('DELETE FROM tel_log WHERE ts < ?', [new Date(Date.now() - RETENTION_DAYS * 86400000).toISOString()]);
        await dbRun('DELETE FROM tel_log WHERE id <= (SELECT MAX(id) FROM tel_log) - ?', [MAX_ROWS]);
    }

    // Never throws: a logging problem must not lose the report it describes
    async function add(entry) {
        try {
            if (!entry || !TYPES.has(entry.type)) return;
            await dbRun(`INSERT INTO tel_log (ts, type, key, n, version, game_version, store, platform, mode, who, cause, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [new Date().toISOString(), entry.type, safeText(entry.key, 160) || 'unknown', Math.max(1, Math.min(1e7, entry.n | 0 || 1)),
                    safeText(entry.version, 24), safeText(entry.gameVersion, 24), safeText(entry.store, 12), safeText(entry.platform, 12), safeText(entry.mode, 12),
                    safeText(entry.who, 8), safeText(entry.cause, 12), Number.isInteger(entry.ref) ? entry.ref : null]);
        } catch (e) { console.error('Log write failed:', e.message); }
    }

    // The filter lists need a full read of the table and hardly ever change, so the live poll does not repeat it every time
    let filters = null, filtersAt = 0;
    async function filterLists() {
        if (!filters || Date.now() - filtersAt > 5 * 60 * 1000) {
            filtersAt = Date.now();
            filters = Promise.all([
                dbAll('SELECT DISTINCT version AS k FROM tel_log WHERE version != \'\' ORDER BY version DESC LIMIT 30'),
                dbAll('SELECT DISTINCT game_version AS k FROM tel_log WHERE game_version != \'\' ORDER BY game_version DESC LIMIT 30')
            ]).catch(e => { filters = null; throw e; });
        }
        return filters;
    }

    // after > 0: everything newer than that id, oldest first (the live poll). Otherwise the latest `limit` rows, also oldest first.
    async function query({ after, limit, type, version, game, search }) {
        after = Math.max(parseInt(after, 10) || 0, 0);
        limit = Math.min(Math.max(parseInt(limit, 10) || 200, 1), MAX_QUERY);

        const where = [], args = [];
        if (after) { where.push('id > ?'); args.push(after); }
        if (typeof type === 'string' && type) {
            const types = type.split(',').filter(t => TYPES.has(t));
            if (types.length) { where.push(`type IN (${types.map(() => '?').join(',')})`); args.push(...types); }
        }
        if (typeof version === 'string' && /^[A-Za-z0-9_ .:+()/\-]{1,24}$/.test(version)) { where.push('version = ?'); args.push(version); }
        if (typeof game === 'string' && /^[A-Za-z0-9_ .:+()/\-]{1,24}$/.test(game)) { where.push('game_version = ?'); args.push(game); }
        if (typeof search === 'string' && search.trim()) { where.push('instr(lower(key), ?) > 0'); args.push(search.trim().toLowerCase().slice(0, 80)); }

        const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
        const rows = after
            ? await dbAll(`SELECT * FROM tel_log ${clause} ORDER BY id ASC LIMIT ?`, [...args, limit])
            : (await dbAll(`SELECT * FROM tel_log ${clause} ORDER BY id DESC LIMIT ?`, [...args, limit])).reverse();

        const [[versions, games], last] = await Promise.all([
            filterLists(),
            dbAll('SELECT MAX(id) AS id FROM tel_log')
        ]);

        return {
            rows: rows.map(r => ({
                id: r.id, ts: r.ts, type: r.type, key: r.key, n: r.n, version: r.version, gameVersion: r.game_version,
                store: r.store, platform: r.platform, mode: r.mode, who: r.who, cause: r.cause, ref: r.ref
            })),
            lastId: (last[0] && last[0].id) || 0,
            versions: versions.map(v => v.k), games: games.map(g => g.k)
        };
    }

    return { init, add, query };
}

module.exports = { createLiveLog };
