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

    // Point the Manual button straight at the latest DLL
    const dll = document.getElementById('dll-link');
    if (dll) dll.href = 'https://tianjo.cc/goldentrophy/iis.Stupid.Menu/releases/download/latest/iis_Stupid_Menu.dll';
})();
