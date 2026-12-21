'use strict';
// Dashboard script. Everything is built with DOM calls and textContent, never innerHTML, so report data can't inject markup.
(() => {
  const $ = id => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  const COLORS = { menu: '#ff8000', others: '#b07cff', external: '#4cc3ff', unknown: '#6b7080' };
  const PALETTE = ['#ff8000', '#4cc3ff', '#b07cff', '#4cd964', '#ffc247', '#ff5a5f', '#6b7080'];
  let tab = 'overview';
  let loadToken = 0;

  // ---- tiny DOM helpers ----
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') el.className = v; else if (k === 'style') el.style.cssText = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  }
  function s(tag, attrs, ...kids) {
    const el = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
    for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n * 10) / 10);
  const pct = (a, b) => b ? Math.round((a / b) * 1000) / 10 : 0;
  const dur = sec => sec >= 3600 ? (sec / 3600).toFixed(1) + 'h' : sec >= 60 ? Math.round(sec / 60) + 'm' : sec + 's';
  const card = (title, body, cls = '') => h('div', { class: 'card ' + cls }, h('h2', {}, title), body);
  const empty = text => h('div', { class: 'empty' }, text || 'No data yet');
  const kpi = (value, label) => h('div', { class: 'kpi' }, h('b', {}, value), h('span', {}, label));

  // ---- charts ----
  function lineChart(series, { height = 200, yFmt = fmt } = {}) {
    const W = 640, H = height, L = 38, R = 10, T = 10, B = 24;
    const days = [...new Set(series.flatMap(x => x.points.map(p => p.x)))].sort();
    if (!days.length) return empty();
    const max = Math.max(1, ...series.flatMap(x => x.points.map(p => p.y)));
    const X = i => L + (days.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (days.length - 1));
    const Y = v => T + (H - T - B) * (1 - v / max);
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img' });
    for (let i = 0; i <= 4; i++) {
      const v = (max * i) / 4, y = Y(v);
      svg.append(s('line', { x1: L, x2: W - R, y1: y, y2: y, stroke: '#2a2e3a' }), s('text', { x: L - 6, y: y + 4, 'text-anchor': 'end' }, yFmt(v)));
    }
    const step = Math.ceil(days.length / 8);
    days.forEach((d, i) => { if (i % step === 0) svg.append(s('text', { x: X(i), y: H - 6, 'text-anchor': 'middle' }, d.slice(5))); });
    series.forEach((line, n) => {
      const color = line.color || PALETTE[n % PALETTE.length];
      const pts = days.map((d, i) => { const p = line.points.find(q => q.x === d); return p ? [X(i), Y(p.y), p] : null; }).filter(Boolean);
      if (!pts.length) return;
      svg.append(s('path', { d: pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' '), fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'miter' }));
      for (const [x, y, p] of pts) svg.append(s('rect', { x: x - 2.5, y: y - 2.5, width: 5, height: 5, fill: color }, s('title', {}, `${line.label} ${p.x}: ${yFmt(p.y)}`)));
    });
    const wrap = h('div', {}, svg);
    if (series.length > 1) wrap.append(legend(series.map((x, n) => [x.label, x.color || PALETTE[n % PALETTE.length]])));
    return wrap;
  }

  function stackedBars(rows, keys, colors, { height = 200 } = {}) {
    if (!rows.length) return empty();
    const W = 640, H = height, L = 34, R = 8, T = 10, B = 24;
    const max = Math.max(1, ...rows.map(r => keys.reduce((t, k) => t + (r[k] || 0), 0)));
    const bw = Math.min(40, (W - L - R) / rows.length - 4);
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img' });
    for (let i = 0; i <= 4; i++) {
      const y = T + (H - T - B) * (1 - i / 4);
      svg.append(s('line', { x1: L, x2: W - R, y1: y, y2: y, stroke: '#2a2e3a' }), s('text', { x: L - 6, y: y + 4, 'text-anchor': 'end' }, fmt((max * i) / 4)));
    }
    const step = Math.ceil(rows.length / 8);
    rows.forEach((r, i) => {
      const x = L + (i + 0.5) * ((W - L - R) / rows.length) - bw / 2;
      let y = H - B;
      for (const k of keys) {
        const v = r[k] || 0; if (!v) continue;
        const hh = (v / max) * (H - T - B);
        y -= hh;
        svg.append(s('rect', { x, y, width: bw, height: hh, fill: colors[k] }, s('title', {}, `${r.day || r.label} ${k}: ${v}`)));
      }
      if (i % step === 0) svg.append(s('text', { x: x + bw / 2, y: H - 6, 'text-anchor': 'middle' }, (r.day || r.label).slice(r.day ? 5 : 0)));
    });
    return h('div', {}, svg, legend(keys.map(k => [k, colors[k]])));
  }

  // Flat proportion bar plus a list with counts, used where a pie would otherwise go
  function donut(items) {
    const total = items.reduce((t, x) => t + x.c, 0);
    if (!total) return empty();
    const color = (it, i) => it.color || PALETTE[i % PALETTE.length];
    return h('div', {},
      h('div', { class: 'share' }, items.map((it, i) => h('div', { style: `width:${(it.c / total) * 100}%;background:${color(it, i)}`, title: `${it.k}: ${it.c}` }))),
      h('div', { class: 'shares' }, items.map((it, i) => h('div', {}, h('i', { style: 'background:' + color(it, i) }), it.k, h('b', {}, `${fmt(it.c)}  ${pct(it.c, total)}%`)))));
  }

  function barRows(rows, { color, valueFmt = fmt, max } = {}) {
    const top = max || Math.max(...rows.map(r => r.c), 1);
    return rows.map(r => h('div', { class: 'bar' },
      h('div', { class: 'name', title: r.k }, r.k),
      h('div', { class: 'track' }, h('div', { class: 'fill', style: `width:${Math.max(2, (r.c / top) * 100)}%;${color ? 'background:' + color : ''}` })),
      h('div', { class: 'val' }, valueFmt(r.c))));
  }

  function barList(rows, opts = {}) {
    if (!rows.length) return empty();
    return h('div', { class: 'bars' }, barRows(rows, opts));
  }

  function barListMore(rows, { step = 20, ...opts } = {}) {
    if (!rows.length) return empty();
    const max = opts.max || Math.max(...rows.map(r => r.c), 1);
    const list = h('div', { class: 'bars' });
    const button = h('button', { class: 'ghost', style: 'margin-top:8px' });
    let shown = Math.min(step, rows.length);
    const draw = () => {
      list.replaceChildren(...barRows(rows.slice(0, shown), { ...opts, max }));
      button.style.display = shown < rows.length ? '' : 'none';
      button.textContent = `Show ${Math.min(step, rows.length - shown)} more (${shown} of ${rows.length})`;
    };
    button.onclick = () => { shown = Math.min(rows.length, shown + step); draw(); };
    draw();
    return h('div', {}, list, button);
  }

  const legend = items => h('div', { class: 'legend' }, items.map(([name, color]) => h('span', {}, h('i', { style: 'background:' + color }), name)));

  function table(cols, rows, { onClick } = {}) {
    if (!rows.length) return empty();
    return h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, cols.map(c => h('th', { class: c.num ? 'num' : '' }, c.title)))),
      h('tbody', {}, rows.map(r => h('tr', onClick ? { class: 'click', onclick: () => onClick(r) } : {},
        cols.map(c => h('td', { class: c.num ? 'num' : '' }, c.render ? c.render(r) : r[c.key])))))));
  }

  const causePill = c => h('span', { class: 'pill ' + c }, c);

  // ---- API ----
  async function api(path, options = {}) {
    const response = await fetch(path, { credentials: 'same-origin', headers: { 'X-Requested-With': 'admin', ...(options.body ? { 'Content-Type': 'application/json' } : {}) }, ...options });
    if (response.status === 401 && path !== '/api/login') { showLogin(); throw new Error('Signed out'); }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ')');
    return data;
  }

  // ---- views ----
  function renderOverview(d) {
    const perf = Object.fromEntries(d.perf.totals.map(p => [p.k, p.c]));
    const bucket = state => ['lt30', 'mid', 'gt60'].map(b => perf[`${state}:${b}`] || 0);
    const [oLow, oMid, oHigh] = bucket('open'), [cLow, cMid, cHigh] = bucket('closed');
    const lowShare = pct(oLow + cLow, oLow + oMid + oHigh + cLow + cMid + cHigh);
    const funnel = Object.fromEntries(d.updates.funnel.map(u => [u.k, u.c]));
    const errorTotal = d.errors.daily.reduce((t, x) => t + x.c, 0);

    const perfDaily = {};
    for (const p of d.perf.daily) { const e = perfDaily[p.day] || (perfDaily[p.day] = { low: 0, all: 0 }); e.all += p.c; if (p.k.endsWith(':lt30')) e.low += p.c; }
    const lowTrend = Object.entries(perfDaily).map(([x, e]) => ({ x, y: pct(e.low, e.all) }));

    const perfRows = [['Menu open', oLow, oMid, oHigh], ['Menu closed', cLow, cMid, cHigh]].map(([label, a, b, c]) => ({ label, low: a, mid: b, high: c }));
    const dist = (rows, key) => rows.map(r => ({ k: r[key], c: r.c }));

    // Feature adoption: share of active installs in the range that touched each feature
    const all = d.installs.unique, f = d.features || {};
    const share = (label, n, of = all) => ({ k: `${label} (${fmt(n)} of ${fmt(of)})`, c: pct(n, of) });
    const adoption = [
      share('Answered the poll', f.poll_answered || 0),
      share('Answered the poll, of those shown it', f.poll_answered || 0, f.poll_shown || 0),
      share('New users who watched the tutorial', d.newUsers.tutorial, d.newUsers.total),
      share('Menu Networking on', f.menu_networking || 0),
      share('Opened Friends', f.friends_opened || 0),
      share('Has a friend', f.friends_has_friend || 0),
      share('Used a friend feature', f.friends_interacted || 0),
      share('Opened Achievements', f.achievements_opened || 0),
      share('Opened Legacy Mods', f.legacy_opened || 0),
      share('Used a legacy mod', f.legacy_used || 0),
      share('Opened Detected Mods', f.detected_opened || 0),
      share('Used a detected mod', f.detected_used || 0),
      share('Opened the Settings category', f.settings_opened || 0),
      share('Used a settings button on a mod', f.settings_gear_used || 0),
      share('Used Qubit before', f.prev_qubit || 0),
      share('Used Poison before', f.prev_poison || 0),
      share('Used Seralyth before', f.prev_seralyth || 0),
      share('Migrated preferences from another menu', f.migrated_prefs || 0),
      share('Had to switch to a mirror (iidk.space or iidk.gay)', f.mirror_used || 0)
    ];

    // Most popular themes: share of installs on each theme
    const themeRows = Object.entries(f).filter(([k]) => k.startsWith('theme:'))
      .map(([k, n]) => ({ k: `${k.slice(6)} (${fmt(n)})`, c: pct(n, all) })).sort((a, b) => b.c - a.c);

    return h('div', {},
      h('div', { class: 'kpis' },
        kpi(fmt(d.installs.unique), 'Unique installs'), kpi(fmt(d.installs.today), 'Active today'),
        kpi(fmt(d.modules.total), 'Module toggles'), kpi(fmt(errorTotal), 'Errors reported'),
        kpi(lowShare + '%', 'Time under 30 FPS'),
        kpi(funnel.started ? pct(funnel.completed || 0, funnel.started) + '%' : 'n/a', 'Update success')),
      h('div', { class: 'grid' },
        card('Daily active installs', lineChart([{ label: 'Installs', points: d.installs.daily.map(x => ({ x: x.day, y: x.c })) }]), 'two'),
        card('Platform', h('div', {}, donut(dist(d.stores, 'k')), h('div', { class: 'label' }, 'Mode'), donut(dist(d.modes, 'k')), h('div', { class: 'label' }, 'Build'), donut(dist(d.platforms, 'k'))), 'third'),
        card('Menu versions', barList(dist(d.versions, 'k'), { valueFmt: v => v + ' installs' })),
        card('Game versions', barList(dist(d.gameVersions, 'k'), { color: '#4cc3ff', valueFmt: v => v + ' installs' })),
        card('Most used modules', barListMore(d.modules.top, { valueFmt: v => fmt(v) + ' toggles' }), 'wide'),
        card('Feature adoption (share of users)', barList(adoption, { color: '#4cd964', valueFmt: v => v + '%', max: 100 }), 'wide'),
        card('Most popular themes (share of users)', themeRows.length ? barListMore(themeRows, { color: '#b07cff', valueFmt: v => v + '%', max: 100 }) : empty(), 'wide'),
        card('Least used modules (100+ toggles)', barListMore(d.modules.least, { color: '#8a8f9c', valueFmt: v => fmt(v) + ' toggles' }), 'wide'),
        card('FPS by menu state (share of time)', perfRows.every(r => !r.low && !r.mid && !r.high) ? empty() :
          stackedBars(perfRows.map(r => { const t = r.low + r.mid + r.high || 1; return { label: r.label, '<30': pct(r.low, t), '30-60': pct(r.mid, t), '>60': pct(r.high, t) }; }),
            ['<30', '30-60', '>60'], { '<30': '#ff5a5f', '30-60': '#ffc247', '>60': '#4cd964' })),
        card('Share of time under 30 FPS, per day', lineChart([{ label: '% under 30', color: '#ff5a5f', points: lowTrend }], { yFmt: v => Math.round(v) + '%' })),
        card('Errors per day', lineChart([{ label: 'Errors', color: '#ff5a5f', points: d.errors.daily.map(x => ({ x: x.day, y: x.c })) }])),
        card('Update funnel', h('div', {}, barList([{ k: 'Prompted', c: funnel.prompted || 0 }, { k: 'Accepted', c: funnel.started || 0 }, { k: 'Completed', c: funnel.completed || 0 }, { k: 'Failed', c: funnel.failed || 0 }], { max: Math.max(funnel.prompted || 0, funnel.started || 0, 1) }),
          h('div', { class: 'label' }, 'Failure steps'), table([{ title: 'Step', key: 'k' }, { title: 'Count', key: 'c', num: true }], d.updates.failures))),
        card('Patch failures (game updates break these)', table(
          [{ title: 'Patch', render: r => h('code', {}, r.k) }, { title: 'Count', key: 'c', num: true }, { title: 'Game versions', render: r => r.gv || '' }, { title: 'Last seen', key: 'last' }], d.patches)),
        card('Top errors', table(
          [{ title: 'Error', render: r => h('code', {}, r.k) }, { title: 'Count', key: 'c', num: true }, { title: 'Versions', key: 'v', num: true }, { title: 'Last seen', key: 'last' }], d.errors.top), 'wide')));
  }

  let crashesOnly = false;

  function recentReports(d) {
    const cols = [
          { title: '#', key: 'id' }, { title: 'When', render: r => r.ts.replace('T', ' ').slice(0, 16) }, { title: 'Type', render: r => kindTag(r.kind) },
          { title: 'Cause', render: r => h('span', {}, causePill(r.cause), ' ', r.confidence + '%') }, { title: 'Signature', render: r => h('span', {}, r.title || r.signature) },
          { title: 'Uptime', render: r => dur(r.uptime), num: true }, { title: 'Players', key: 'players', num: true }, { title: 'Mode', key: 'gamemode' },
          { title: 'Menu', key: 'version' }, { title: 'Game', key: 'gameVersion' }];
    const holder = h('div', {});
    const button = h('button', { class: 'ghost', style: 'margin-bottom:8px' });
    const draw = () => {
      button.textContent = crashesOnly ? 'Showing: Crash!!! only' : 'Showing: all reports';
      holder.replaceChildren(table(cols, crashesOnly ? d.recentCrashes : d.recent, { onClick: r => openDetail(r.id) }));
    };
    button.onclick = () => { crashesOnly = !crashesOnly; draw(); };
    draw();
    return h('div', {}, button, holder);
  }

  function renderCrashes(d) {
    const causeItems = ['menu', 'others', 'external', 'unknown'].map(k => ({ k, c: d.causes[k] || 0, color: COLORS[k] })).filter(x => x.c);
    const total = d.total;

    const patternCard = p => h('div', { class: 'pattern' },
      h('h3', {}, causePill(p.cause), p.kind === 'crash' ? kindTag(p.kind) : null, p.title || p.signature, h('span', { class: 'mono', style: 'color:var(--dim)' }, p.signature)),
      h('div', { class: 'meta' }, `${p.count} reports from ${p.installs} installs - ${p.causeShare}% point to ${p.cause} - median uptime ${dur(p.medianUptime)} - avg ${p.avgPlayers} players - ${p.first.slice(0, 10)} to ${p.last.slice(0, 10)}`),
      h('div', { class: 'split' }, ['menu', 'others', 'external', 'unknown'].map(k => p.causes[k] ? h('div', { style: `width:${pct(p.causes[k], p.count)}%;background:${COLORS[k]}`, title: `${k}: ${p.causes[k]}` }) : null)),
      p.suspectModules.length ? h('div', {}, h('div', { class: 'label' }, 'Modules on far more often than normal (rate in these crashes, lift vs everyone)'),
        h('div', { class: 'chips' }, p.suspectModules.map(m => h('span', { class: 'chip' }, `${m.name}  ${m.rate}%  x${m.lift}`)))) : null,
      p.recentToggles.length ? h('div', {}, h('div', { class: 'label' }, 'Toggled in the 30s before the end'),
        h('div', { class: 'chips' }, p.recentToggles.map(m => h('span', { class: 'chip' }, `${m.name}  (${m.n})`)))) : null,
      p.suspectEvents.length ? h('div', {}, h('div', { class: 'label' }, 'Remote events seen in the final 10s'),
        h('div', { class: 'chips' }, p.suspectEvents.map(e => h('span', { class: 'chip' }, `${e.name}  ${e.rate}%`)))) : null,
      h('div', { class: 'label' }, 'Menu versions: ' + p.versions.map(([k, n]) => `${k} (${n})`).join(', ') + '   Game versions: ' + p.gameVersions.map(([k, n]) => `${k} (${n})`).join(', ')),
      h('div', { style: 'margin-top:8px' }, p.samples.map(id => h('button', { class: 'ghost', style: 'margin-right:6px;padding:3px 10px', onclick: () => openDetail(id) }, 'Report #' + id))));

    return h('div', {},
      h('div', { class: 'kpis' },
        kpi(fmt(total), 'Reports'), kpi(fmt(d.byKind.crash), 'Crashes (marker found)'), kpi(fmt(d.byKind.unclean), 'Unclean exits'), kpi(fmt(d.byKind.lowfps), 'Low FPS reports'),
        kpi(pct(d.causes.menu || 0, total) + '%', 'Pointing at the menu'), kpi(pct(d.causes.others || 0, total) + '%', 'Pointing at other players'), kpi(pct(d.causes.external || 0, total) + '%', 'Pointing at external causes')),
      h('div', { class: 'grid' },
        card('Reports per day by likely cause', stackedBars(d.daily, ['menu', 'others', 'external', 'unknown'], COLORS), 'two'),
        card('Likely cause', donut(causeItems), 'third'),
        card('Session length before the report', barList(Object.entries(d.uptimeBuckets).map(([k, c]) => ({ k, c })), { color: '#ffc247' })),
        card('Game versions', barList(d.conditions.game.map(([k, c]) => ({ k, c })), { color: '#4cc3ff' })),
        card('Patterns across crashes', d.patterns.length ? h('div', {}, d.patterns.map(patternCard)) : empty('No crashes reported'), 'wide'),
        card('Recent reports', recentReports(d), 'wide')));
  }

  const kindTag = k => k === 'crash' ? h('span', { class: 'pill crash' }, 'Crash!!!') : k;

  async function openDetail(id) {
    const body = $('detailBody');
    body.replaceChildren(h('p', {}, 'Loading...'));
    $('detail').showModal();
    try {
      const r = await api('/api/crash?id=' + encodeURIComponent(id));
      const end = r.events.length ? Math.max(...r.events.map(e => e.t)) : 0;
      body.replaceChildren(
        h('h3', {}, causePill(r.cause), ' ', r.kind === 'crash' ? kindTag(r.kind) : null, ' ', `Report #${r.id} - ${r.title || r.signature}`),
        h('div', { class: 'meta', style: 'color:var(--dim)' }, `${r.ts.replace('T', ' ').slice(0, 19)} UTC - ${r.kind} - menu ${r.version} / game ${r.game_version} - ${r.store} ${r.platform || ''} ${r.mode} - uptime ${dur(r.uptime)} - lowest FPS ${r.fps_min}`),
        h('div', { class: 'label' }, `Why it was classified ${r.cause} (${r.confidence}% confidence)`),
        h('ul', {}, (r.evidence.length ? r.evidence : ['no strong signals']).map(e => h('li', {}, e))),
        h('div', { class: 'label' }, 'Hardware and memory'),
        h('pre', {}, `OS: ${r.hw.os}\nCPU: ${r.hw.cpu}\nGPU: ${r.hw.gpu} ${r.hw.gpuDriver || ''}\nHeadset: ${r.hw.headset || 'none'}\nRAM: ${r.hw.ramMb} MB  VRAM: ${r.hw.vramMb} MB\nProcess memory: ${r.mem.workingSetMb} MB  Mono: ${r.mem.monoMb} MB  GC: ${r.mem.gcMb} MB  GPU: ${r.mem.gpuMb} MB\nRoom: ${r.room.gamemode || 'n/a'}, ${r.room.players} players, region ${r.room.region || 'n/a'}, ping ${r.room.ping}, ${r.room.master ? 'master client' : 'not master'}`),
        h('div', { class: 'label' }, `Last events (seconds before the end, ${r.events.length} captured)`),
        h('div', { class: 'ev' }, r.events.length ? r.events.slice().reverse().map(e =>
          h('div', { class: e.local ? 'local' : e.kind === 'module' ? 'module' : '' }, `-${(end - e.t).toFixed(2)}s  ${e.local ? 'YOU' : e.actor || '?'}${e.master ? '*' : ''}  ${e.kind}  ${e.name}${e.argc ? '  args=' + e.argc : ''}${e.args ? '  ' + e.args : ''}`)) : h('div', {}, 'none')),
        h('div', { class: 'label' }, 'Modules toggled in the last minute'),
        h('pre', {}, r.toggles.length ? r.toggles.map(t => `${dur(Math.max(0, r.uptime - t.t))} before end  ${t.name}`).join('\n') : 'none'),
        h('div', { class: 'label' }, `Active modules (${r.modules.length})`),
        h('div', { class: 'chips' }, r.modules.map(m => h('span', { class: 'chip' }, m))),
        r.log ? h('div', { class: 'label' }, 'Unity log from the crash marker (scrubbed)') : null,
        r.log ? h('pre', {}, r.log) : null);
    } catch (e) { body.replaceChildren(h('p', {}, e.message)); }
  }

  // ---- live log ----
  const LOG_TYPES = [['error', 'Errors'], ['patch', 'Patch failures'], ['update_fail', 'Update failures'], ['crash', 'Crashes'], ['unclean', 'Unclean exits'], ['lowfps', 'Low FPS']];
  const LOG_MAX_ROWS = 1000;
  const log = { lastId: 0, paused: false, follow: true, search: '', types: new Set(LOG_TYPES.map(t => t[0])), box: null, count: null, built: false, polling: false, token: 0 };

  function logParams(extra) {
    const p = new URLSearchParams(extra);
    p.set('type', [...log.types].join(','));
    if ($('version').value) p.set('version', $('version').value);
    if ($('game').value) p.set('game', $('game').value);
    if (log.search) p.set('q', log.search);
    return p;
  }

  function logRow(r) {
    const time = r.ts.slice(11, 19);
    const where = [r.version && 'menu ' + r.version, r.gameVersion && 'game ' + r.gameVersion, [r.store, r.platform, r.mode].filter(x => x && x !== 'unknown').join(' ')].filter(Boolean).join(' - ');
    const opens = r.ref && (r.type === 'crash' || r.type === 'unclean' || r.type === 'lowfps');
    return h('div', { class: 'logrow ' + r.type + (opens ? ' click' : ''), ...(opens ? { onclick: () => openDetail(r.ref) } : {}) },
      h('span', { class: 'lt' }, time), h('span', { class: 'ltype ' + r.type }, r.type.replace('_', ' ')),
      h('span', { class: 'lmsg' }, r.key, r.n > 1 ? h('b', {}, '  x' + r.n) : null, r.cause ? h('span', { class: 'pill ' + r.cause, style: 'margin-left:8px' }, r.cause) : null),
      h('span', { class: 'lwho' }, (r.who ? '#' + r.who + '  ' : '') + where));
  }

  function appendLog(rows, replace) {
    if (!log.box) return;
    const stick = log.follow;
    if (replace) log.box.replaceChildren();
    for (const r of rows) log.box.append(logRow(r));
    while (log.box.childElementCount > LOG_MAX_ROWS) log.box.firstElementChild.remove();
    if (!log.box.childElementCount) log.box.append(empty('No log entries yet. Menus report errors in batches, so this fills as installs check in.'));
    else log.box.querySelectorAll('.empty').forEach(e => e.remove());
    log.count.textContent = log.box.childElementCount + ' lines';
    if (stick) log.box.scrollTop = log.box.scrollHeight;
  }

  function buildLog() {
    const typeChips = LOG_TYPES.map(([k, label]) => {
      const chip = h('button', { class: 'chipbtn on ' + k, onclick: () => { log.types.has(k) ? log.types.delete(k) : log.types.add(k); chip.classList.toggle('on', log.types.has(k)); reloadLog(); } }, label);
      return chip;
    });
    const search = h('input', { type: 'search', placeholder: 'Filter text', maxlength: '80', spellcheck: 'false', class: 'logsearch' });
    let timer = 0;
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { log.search = search.value; reloadLog(); }, 300); });
    const pause = h('button', { class: 'ghost' }, 'Pause');
    pause.onclick = () => { log.paused = !log.paused; pause.textContent = log.paused ? 'Resume' : 'Pause'; setLogStatus(); };
    const follow = h('label', { class: 'followlabel' }, h('input', { type: 'checkbox', checked: '' }), ' Follow newest');
    follow.firstChild.addEventListener('change', e => { log.follow = e.target.checked; if (log.follow && log.box) log.box.scrollTop = log.box.scrollHeight; });
    const clear = h('button', { class: 'ghost' }, 'Clear screen');
    clear.onclick = () => appendLog([], true);
    log.count = h('span', { class: 'logcount' }, '');
    log.box = h('div', { class: 'logbox', role: 'log', 'aria-live': 'off' });
    log.box.addEventListener('scroll', () => {
      const atEnd = log.box.scrollHeight - log.box.scrollTop - log.box.clientHeight < 24;
      if (!atEnd && log.follow) { log.follow = false; follow.firstChild.checked = false; }
    });
    $('log').replaceChildren(h('div', { class: 'logbar' }, typeChips, search, pause, follow, clear, log.count), log.box);
    log.built = true;
  }

  function setLogStatus() {
    setStatus(log.paused ? 'Paused' : 'Live - checking every 2s. Menus send error batches about every 10 minutes, so lines arrive in bursts');
  }

  async function reloadLog() {
    if (!log.built) buildLog();
    const token = ++log.token;
    try {
      const d = await api('/api/log?' + logParams({ limit: '300' }));
      if (token !== log.token) return;
      log.lastId = d.lastId;
      fillGames(d.games);
      if ($('version').options.length <= 1) fillVersions(d.versions);
      appendLog(d.rows, true);
      setLogStatus();
    } catch (e) { if (token === log.token) setStatus(e.message); }
  }

  async function pollLog() {
    if (tab !== 'log' || log.paused || log.polling || $('app').hidden || document.hidden || !log.built) return;
    log.polling = true;
    const token = log.token;
    try {
      // Rows that match the filters after the last id we have. lastId only moves to the newest id the server has, matched or not.
      const d = await api('/api/log?' + logParams({ after: String(log.lastId), limit: '500' }));
      if (token !== log.token) return;
      if (d.rows.length) appendLog(d.rows, false);
      log.lastId = Math.max(log.lastId, d.rows.length ? d.rows[d.rows.length - 1].id : 0, d.lastId);
    } catch { /* the next poll tries again */ }
    finally { log.polling = false; }
  }

  // ---- loading ----
  function setStatus(text) { $('status').textContent = text; }

  function fillGames(list) {
    const select = $('game'), current = select.value;
    if (select.options.length - 1 === list.length && list.every((v, i) => select.options[i + 1].value === v)) return;
    select.replaceChildren(h('option', { value: '' }, 'All game versions'), ...list.map(v => h('option', { value: v }, v)));
    select.value = list.includes(current) ? current : '';
  }

  async function load() {
    const token = ++loadToken;
    const params = new URLSearchParams({ days: $('range').value });
    if ($('version').value) params.set('version', $('version').value);
    if (tab === 'crashes' && $('game').value) params.set('game', $('game').value);
    setStatus('Loading...');
    try {
      if (tab === 'log') { await reloadLog(); return; }
      if (tab === 'overview') {
        const d = await api('/api/summary?' + params);
        if (token !== loadToken) return;
        fillVersions(d.versionList);
        $('overview').replaceChildren(renderOverview(d));
        setStatus('Updated ' + new Date(d.generated).toLocaleTimeString() + ' - UTC days');
      } else {
        const d = await api('/api/crashes?' + params);
        if (token !== loadToken) return;
        fillGames(d.gameVersionList);
        $('crashes').replaceChildren(renderCrashes(d));
        setStatus('Updated ' + new Date().toLocaleTimeString() + ' - crash reports are kept for 60 days');
      }
    } catch (e) { if (token === loadToken) setStatus(e.message); }
  }

  function fillVersions(list) {
    const select = $('version'), current = select.value;
    if (select.options.length > 1 && select.options.length - 1 === list.length) return;
    select.replaceChildren(h('option', { value: '' }, 'All versions'), ...list.map(v => h('option', { value: v }, v)));
    select.value = list.includes(current) ? current : '';
  }

  function showLogin() { $('app').hidden = true; $('login').hidden = false; $('pass').value = ''; $('user').focus(); }
  function showApp() { $('login').hidden = true; $('app').hidden = false; load(); }

  $('loginForm').addEventListener('submit', async event => {
    event.preventDefault();
    $('loginError').textContent = '';
    try {
      await api('/api/login', { method: 'POST', body: JSON.stringify({ username: $('user').value, password: $('pass').value, code: $('code').value }) });
      $('pass').value = ''; $('code').value = '';
      showApp();
    } catch (e) { $('loginError').textContent = e.message; }
  });
  $('logout').addEventListener('click', async () => { try { await api('/api/logout', { method: 'POST', body: '{}' }); } catch { /* already signed out */ } showLogin(); });
  $('refresh').addEventListener('click', load);
  $('range').addEventListener('change', load);
  $('version').addEventListener('change', load);
  $('game').addEventListener('change', load);
  $('detailClose').addEventListener('click', () => $('detail').close());
  document.querySelectorAll('.tab').forEach(btn => btn.addEventListener('click', () => {
    tab = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === btn));
    $('overview').hidden = tab !== 'overview'; $('crashes').hidden = tab !== 'crashes'; $('log').hidden = tab !== 'log';
    $('game').hidden = tab === 'overview'; $('range').hidden = tab === 'log';
    load();
  }));
  setInterval(() => { if (tab !== 'log' && !$('app').hidden && !document.hidden && !$('detail').open) load(); }, 60000);
  setInterval(pollLog, 2000);

  api('/api/session').then(r => r.authenticated ? showApp() : showLogin()).catch(showLogin);
})();
