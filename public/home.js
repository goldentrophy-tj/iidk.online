// Installer tabs and click-to-copy commands
(function () {
    const box = document.querySelector('.installer');
    if (!box) return;
    const tabs = Array.from(box.querySelectorAll('[role="tab"]'));
    const panels = Array.from(box.querySelectorAll('[role="tabpanel"]'));

    function select(tab) {
        tabs.forEach(t => {
            const on = t === tab;
            t.setAttribute('aria-selected', String(on));
            t.tabIndex = on ? 0 : -1;
        });
        panels.forEach(p => { p.hidden = p.id !== tab.getAttribute('aria-controls'); });
    }

    tabs.forEach((tab, i) => {
        tab.addEventListener('click', () => select(tab));
        tab.addEventListener('keydown', e => {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
            select(next);
            next.focus();
        });
    });
    select(tabs[0]);

    box.querySelectorAll('[data-copy]').forEach(button => {
        const label = button.querySelector('.copy-label');
        const code = button.querySelector('code');
        button.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(code.textContent);
                label.textContent = 'Copied';
            } catch {
                const range = document.createRange();
                range.selectNodeContents(code);
                const selection = window.getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
                label.textContent = 'Press Ctrl+C to copy';
            }
            clearTimeout(button.timer);
            button.timer = setTimeout(() => { label.textContent = 'Click to copy'; }, 2000);
        });
    });

    // Point the Manual button at the newest release's DLL. The default link opens the releases page.
    const dll = document.getElementById('dll-link');
    const KEY = 'iisDllUrl1';
    const TTL = 60 * 60 * 1000;
    if (dll) {
        try {
            const cached = JSON.parse(localStorage.getItem(KEY));
            if (cached && Date.now() - cached.time < TTL) { dll.href = cached.url; return; }
        } catch {}
        fetch('https://tianjo.cc/api/v1/repos/goldentrophy/iis.Stupid.Menu/releases/latest', { headers: { Accept: 'application/json' } })
            .then(r => (r.ok ? r.json() : Promise.reject()))
            .then(release => {
                const asset = (release.assets || []).find(a => /.dll$/i.test(a.name));
                if (!asset || !asset.browser_download_url.startsWith('https://tianjo.cc/')) return;
                dll.href = asset.browser_download_url;
                try { localStorage.setItem(KEY, JSON.stringify({ time: Date.now(), url: asset.browser_download_url })); } catch {}
            })
            .catch(() => {});
    }
})();
