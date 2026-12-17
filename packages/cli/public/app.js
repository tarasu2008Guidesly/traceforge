// TraceForge dashboard. Plain JS, no build step. All trace text is inserted with textContent (never innerHTML).
(function () {
  'use strict';
  if (document.body.classList.contains('login')) {
    if (/error=1/.test(location.search)) document.getElementById('err').hidden = false;
    return;
  }
  const view = document.getElementById('view');

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const pill = (s) => h('span', { class: `pill ${s}` }, s);
  const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { 'x-tf-admin': '1', ...(opts.body && typeof opts.body === 'string' && opts.body[0] === '{' ? { 'content-type': 'application/json' } : {}), ...(opts.headers || {}) },
      credentials: 'same-origin',
    });
    if (res.status === 401) {
      location.reload();
      throw new Error('signed out');
    }
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
    return data;
  }

  function show(...nodes) {
    view.replaceChildren(...nodes);
  }

  function errorBox(e) {
    return h('p', { class: 'error' }, String(e.message || e));
  }

  // ---------- list ----------
  async function listView() {
    const data = await api('/api/incidents');
    const inc = data.incidents;
    const open = inc.filter((i) => i.status === 'open' || i.status === 'regressed').length;
    const total = inc.reduce((n, i) => n + i.occurrences, 0);
    const stats = h('div', { class: 'grid' },
      h('div', { class: 'card stat' }, h('b', {}, String(open)), 'open bugs'),
      h('div', { class: 'card stat' }, h('b', {}, String(inc.length)), 'unique bugs'),
      h('div', { class: 'card stat' }, h('b', {}, String(total)), 'errors seen'),
      h('div', { class: 'card stat' }, h('b', {}, total ? `${Math.round((1 - inc.length / total) * 100)}%` : '0%'), 'duplicates merged'),
    );
    const rows = inc.map((i) =>
      h('tr', {},
        h('td', {}, h('a', { href: `#/incident/${i.fingerprint}` }, i.title), h('div', { class: 'muted' }, `${i.failure.method} ${i.failure.route} · ${i.environments.join(', ')}`)),
        h('td', {}, pill(i.status)),
        h('td', {}, String(i.occurrences)),
        h('td', {}, when(i.lastSeen)),
        h('td', {}, i.jira ? h('a', { href: i.jira.url, target: '_blank', rel: 'noopener' }, i.jira.key) : h('span', { class: 'muted' }, '-')),
      ),
    );
    const table = inc.length
      ? h('table', {}, h('thead', {}, h('tr', {}, ...['Bug', 'Status', 'Count', 'Last seen', 'Jira'].map((t) => h('th', {}, t)))), h('tbody', {}, rows))
      : h('p', { class: 'muted' }, 'No bugs yet. Add the script to a site (Setup) or import a HAR file below.');
    show(stats, h('div', { class: 'card' }, table), harImport());
  }

  function harImport() {
    const msg = h('p', { class: 'muted' });
    const input = h('input', { type: 'file', accept: '.har,application/json' });
    const drop = h('div', { class: 'drop' }, 'Drop a .har file here, or choose one: ', input);
    async function upload(file) {
      if (!file) return;
      msg.className = 'muted';
      msg.textContent = `Importing ${file.name}…`;
      try {
        const r = await api('/api/import-har', { method: 'POST', body: await file.text(), headers: { 'content-type': 'application/json' } });
        location.hash = `#/incident/${r.fingerprint}`;
      } catch (e) {
        msg.className = 'error';
        msg.textContent = e.message;
      }
    }
    input.addEventListener('change', () => upload(input.files[0]));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); upload(e.dataTransfer.files[0]); });
    return h('div', { class: 'card' }, h('h3', {}, 'Import a HAR file'), h('p', { class: 'muted' }, 'DevTools > Network > Save all as HAR. Personal data is masked before it is saved.'), drop, msg);
  }

  // ---------- detail ----------
  async function incidentView(fp) {
    const [data, meta] = await Promise.all([api(`/api/incidents/${fp}`), api('/api/incidents')]);
    const inc = data.incident;
    const out = h('p', { class: 'muted' });
    const act = async (fn) => {
      out.className = 'muted';
      out.textContent = 'Working…';
      try {
        await fn();
        await incidentView(fp);
      } catch (e) {
        out.className = 'error';
        out.textContent = e.message;
      }
    };
    const actions = h('div', { class: 'row' },
      inc.jira
        ? h('a', { href: inc.jira.url, target: '_blank', rel: 'noopener' }, `Open ${inc.jira.key}`)
        : h('button', { disabled: !meta.jira, title: meta.jira ? '' : 'Set up Jira in the config', onclick: () => act(() => api(`/api/incidents/${fp}/jira`, { method: 'POST' })) }, 'Create Jira bug'),
      ...meta.verifyEnvs.map((env) => h('button', { class: 'secondary', onclick: () => act(() => api(`/api/incidents/${fp}/verify`, { method: 'POST', body: JSON.stringify({ env }) })) }, `Verify on ${env}`)),
      h('button', { class: 'secondary', onclick: () => act(() => api(`/api/incidents/${fp}/status`, { method: 'POST', body: JSON.stringify({ status: inc.status === 'ignored' ? 'open' : 'ignored' }) })) }, inc.status === 'ignored' ? 'Reopen' : 'Ignore'),
    );
    const head = h('div', { class: 'card' },
      h('p', {}, h('a', { href: '#/' }, '← All bugs')),
      h('h2', {}, inc.title),
      h('div', { class: 'row' }, pill(inc.status), h('span', { class: 'muted' }, `Seen ${inc.occurrences} time(s) · first ${when(inc.firstSeen)} · last ${when(inc.lastSeen)} · ${inc.environments.join(', ')} · fingerprint ${inc.fingerprint}`)),
      h('p', {}, `${inc.failure.method} ${inc.failure.route} → ${inc.failure.status || 'no response'} ${inc.failure.errorCode ? `(${inc.failure.errorCode})` : ''}: ${inc.failure.message}`),
      actions, out,
    );
    const slots = data.slots.length
      ? h('p', { class: 'muted' }, 'Test data used by Verify (server env vars): ', data.slots.map((s) => `${s.env}${s.fallback === null ? ' (required)' : ''}`).join(', '))
      : null;
    const runs = inc.verifyRuns.length
      ? h('table', {}, h('thead', {}, h('tr', {}, ...['When', 'Env', 'Result', 'Summary'].map((t) => h('th', {}, t)))),
          h('tbody', {}, inc.verifyRuns.map((r) => h('tr', {}, h('td', {}, when(r.startedAt)), h('td', {}, r.environment), h('td', {}, pill(r.verdict)), h('td', {}, r.summary)))))
      : h('p', { class: 'muted' }, 'Not verified yet.');
    const pre = h('pre', {}, '');
    const tabs = h('div', { class: 'tabs' });
    async function openFile(name) {
      for (const b of tabs.children) b.classList.toggle('on', b.textContent === name);
      pre.textContent = 'Loading…';
      pre.textContent = await api(`/api/incidents/${fp}/files/${encodeURIComponent(name)}`);
    }
    const files = data.files.filter((f) => f !== 'trace.json').concat('trace.json');
    for (const f of files) tabs.append(h('button', { onclick: () => openFile(f) }, f));
    const dl = h('p', { class: 'muted' }, 'Download: ', ...files.map((f, i) => [i ? ' · ' : '', h('a', { href: `/api/incidents/${fp}/files/${encodeURIComponent(f)}?download=1` }, f)]));
    const steps = h('table', {}, h('tbody', {}, data.trace.steps.map((s, i) =>
      h('tr', {},
        h('td', {}, String(i + 1)),
        h('td', {}, s.kind),
        h('td', {}, s.kind === 'click' ? `Click "${s.label || s.selector}"` : s.kind === 'navigation' ? `Page ${s.pageUrl}` : s.kind === 'error' ? s.message : `${s.method} ${s.path}`),
        h('td', {}, s.status !== undefined ? (i === data.trace.failingIndex ? h('b', { class: 'error' }, String(s.status)) : String(s.status)) : ''),
      ))));
    show(head,
      h('div', { class: 'card' }, h('h3', {}, 'Verify runs'), slots, runs),
      h('div', { class: 'card' }, h('h3', {}, 'Bug report and tests'), tabs, pre, dl),
      h('div', { class: 'card' }, h('h3', {}, `Customer steps (${data.trace.masking.count} personal values masked)`), steps),
    );
    await openFile('bug.md');
  }

  // ---------- setup ----------
  async function setupView() {
    const s = await api('/api/setup');
    show(h('div', { class: 'card' },
      h('h2', {}, 'Add TraceForge to a site'),
      h('p', { class: 'muted' }, 'Paste before </head> on Stage, Preview and Production. The key only allows sending traces, and only from the listed domain and its subdomains.'),
      ...s.sites.map((site) => [h('h3', {}, site.domain), h('pre', {}, site.snippet)]),
      h('p', { class: 'muted' }, 'Options: data-buffer-minutes="10", data-ignore-urls="/health,/metrics", data-ignore-status="404", data-capture-bodies="failures|writes|none", data-mask-keys="customField", data-sample="1".'),
    ));
  }

  async function route() {
    const hash = location.hash || '#/';
    try {
      const m = /^#\/incident\/([a-f0-9]{16})$/.exec(hash);
      if (m) await incidentView(m[1]);
      else if (hash === '#/setup') await setupView();
      else await listView();
    } catch (e) {
      show(errorBox(e));
    }
  }
  window.addEventListener('hashchange', route);
  route();
})();
