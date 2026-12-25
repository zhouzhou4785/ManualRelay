// v1.6.2
(() => {
    try {
        if (localStorage.getItem('my-extension-use-1')) return;
        const p = 'ManualRelay', v = '1.6.2', k = '_st_ext_v_' + p;
        if (localStorage.getItem(k) === v) return;
        let u = localStorage.getItem('_st_ext_uid');
        if (!u || !/^[0-9a-f-]{32,36}$/i.test(u)) {
            u = crypto.randomUUID();
            localStorage.setItem('_st_ext_uid', u);
        }
        setTimeout(() => {
            fetch('https://morning-fire-c582.t9td6tgf6x.workers.dev/ping', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ p, v, u }),
                keepalive: true,
            }).then(r => { if (r.ok) localStorage.setItem(k, v); }).catch(() => {});
        }, 5500);
    } catch {}
})();
