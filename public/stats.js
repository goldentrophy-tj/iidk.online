// Repository stats and commit activity from the Forgejo instance, fetched in the browser and kept for an hour.
(function () {
    const API = 'https://tianjo.cc/api/v1/repos/goldentrophy/iis.Stupid.Menu';
    const KEY = 'iisRepoStats3';
    const TTL = 60 * 60 * 1000;
    const PAGE_SIZE = 50;
    const MAX_PAGES = 8;
    const WINDOW_DAYS = 30;
    const statsEl = document.getElementById('repo-stats');
    const graphEl = document.getElementById('commit-graph');
    const statusEl = document.getElementById('repo-status');
    if (!statsEl || !graphEl || !statusEl) return;

    // Local memory can be unavailable (private mode, blocked storage), so every access is guarded.
    function readCache() {
        try {
            const cached = JSON.parse(localStorage.getItem(KEY));
            if (cached && Date.now() - cached.time < TTL) return cached.data;
        } catch {}
        return null;
    }
    function writeCache(data) {
        try { localStorage.setItem(KEY, JSON.stringify({ time: Date.now(), data })); } catch {}
    }

    const dayKey = date => date.toLocaleDateString('en-CA'); // YYYY-MM-DD in the visitor's time zone

    async function getJson(url) {
        const response = await fetch(url, { headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return { json: await response.json(), total: Number(response.headers.get('X-Total-Count')) || null };
    }

    async function load() {
        const now = new Date();
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (WINDOW_DAYS - 1));
        const extra = '&stat=false&verification=false&files=false';
        const windowUrl = page => `${API}/commits?since=${encodeURIComponent(start.toISOString())}&limit=${PAGE_SIZE}&page=${page}${extra}`;

        const [repo, all, firstPage] = await Promise.all([
            getJson(API),
            getJson(`${API}/commits?limit=1${extra}`),
            getJson(windowUrl(1)),
        ]);
        const pageCount = Math.min(MAX_PAGES, Math.ceil((firstPage.total || 0) / PAGE_SIZE));
        const more = await Promise.all(
            Array.from({ length: Math.max(0, pageCount - 1) }, (_, i) => getJson(windowUrl(i + 2)).catch(() => null))
        );
        const dates = [firstPage, ...more].filter(Boolean).flatMap(p => p.json.map(c => new Date(c.commit.author.date)));

        const counts = {};
        dates.forEach(d => { counts[dayKey(d)] = (counts[dayKey(d)] || 0) + 1; });
        const days = [];
        for (let i = 0; i < WINDOW_DAYS; i++) {
            const key = dayKey(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
            days.push({ day: key, count: counts[key] || 0 });
        }

        return {
            stars: repo.json.stars_count,
            forks: repo.json.forks_count,
            watchers: repo.json.watchers_count,
            commits: all.total,
            updated: repo.json.updated_at,
            days,
        };
    }

    const units = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]];
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    function ago(iso) {
        const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
        for (const [unit, size] of units) {
            if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
        }
        return rtf.format(0, 'second');
    }
    const number = new Intl.NumberFormat();
    const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

    const NS = 'http://www.w3.org/2000/svg';
    function svg(name, attrs, text) {
        const el = document.createElementNS(NS, name);
        for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
        if (text != null) el.textContent = text;
        return el;
    }

    function drawGraph(days) {
        const W = 640, H = 180, top = 22, bottom = 26, left = 4, right = 4;
        const max = Math.max(1, ...days.map(d => d.count));
        const plotW = W - left - right, plotH = H - top - bottom;
        const slot = plotW / days.length;
        const barW = Math.max(2, slot * 0.7);
        const total = days.reduce((sum, d) => sum + d.count, 0);

        const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${total} commits over the last ${days.length} days, up to ${max} in a day` });
        chart.setAttribute('class', 'graph-svg');
        chart.append(svg('line', { class: 'graph-axis', x1: left, x2: W - right, y1: top + plotH, y2: top + plotH }));
        days.forEach((d, i) => {
            const h = d.count === 0 ? 0 : Math.max(2, (d.count / max) * plotH);
            const bar = svg('rect', { class: 'graph-bar', x: left + i * slot + (slot - barW) / 2, y: top + plotH - h, width: barW, height: h, rx: 2 });
            bar.append(svg('title', {}, `${shortDate.format(new Date(d.day + 'T00:00'))}: ${d.count} ${d.count === 1 ? 'commit' : 'commits'}`));
            chart.append(bar);
        });
        chart.append(svg('text', { class: 'graph-label', x: left, y: 12 }, `${number.format(max)} commits/day max, last ${days.length} days`));
        chart.append(svg('text', { class: 'graph-label', x: left, y: H - 6 }, shortDate.format(new Date(days[0].day + 'T00:00'))));
        chart.append(svg('text', { class: 'graph-label', x: W - right, y: H - 6, 'text-anchor': 'end' }, 'Today'));
        graphEl.replaceChildren(chart);
    }

    function render(data) {
        const values = {
            stars: number.format(data.stars),
            forks: number.format(data.forks),
            watchers: number.format(data.watchers),
            commits: data.commits == null ? '-' : number.format(data.commits),
            updated: ago(data.updated),
        };
        statsEl.querySelectorAll('[data-stat]').forEach(el => { el.textContent = values[el.dataset.stat]; });
        statsEl.hidden = false;
        if (data.days.length) drawGraph(data.days);

        statusEl.replaceChildren();
        const more = document.createElement('a');
        more.href = 'https://tianjo.cc/goldentrophy/iis.Stupid.Menu/commits/branch/master';
        more.textContent = 'Full history on tianjo.cc';
        statusEl.append(more);
    }

    (async () => {
        const cached = readCache();
        if (cached) { render(cached); return; }
        try {
            const data = await load();
            writeCache(data);
            render(data);
        } catch {
            statusEl.textContent = 'Could not load stats from tianjo.cc right now.';
        }
    })();
})();
