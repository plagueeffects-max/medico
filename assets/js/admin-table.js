// Medico admin: the one table every list uses (orders, rentals, enquiries, products, inventory, offers, articles).
// A column gives its cell as `text` (escaped here) or as `html` (the column escapes it itself).
//   AdminTable.html(columns, rows, options)  the table as a string, no browser needed
//   AdminTable.mount(host, config)           the table with search, filters, sorting, pages, row spacing and bulk actions
(() => {
  const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const CHEVRON = '<svg class="dt-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>';
  const cls = (...names) => names.filter(Boolean).join(' ');

  const head = (c, sort) => {
    const dir = sort && sort.key === c.key ? sort.dir : '';
    const name = c.label ? h(c.label) : `<span class="visually-hidden">${h(c.name || 'Actions')}</span>`;
    return `<th scope="col" class="${cls(c.num && 'num', c.cls)}"${c.sort ? ` aria-sort="${dir ? `${dir}ending` : 'none'}"` : ''}>${c.sort ? `<button type="button" class="dt-sort" data-sort="${h(c.key)}">${name}${CHEVRON}</button>` : name}</th>`;
  };
  const row = (cols, r, o) => {
    const id = String(o.id(r));
    const on = o.selected && o.selected.has(id);
    return `<tr data-id="${h(id)}" class="${cls(o.link && 'is-link', on && 'is-selected', o.rowClass && h(o.rowClass(r)))}">${o.selected ? `<td class="dt-check"><input type="checkbox" data-pick-row ${on ? 'checked' : ''} aria-label="Select ${h(o.name ? o.name(r) : id)}"></td>` : ''}${cols.map((c) => `<td data-col="${h(c.key)}" class="${cls(c.num && 'num', c.cls)}"${c.label && !c.title ? ` data-label="${h(c.label)}"` : ''}>${c.html ? c.html(r) : h(c.text(r))}</td>`).join('')}</tr>`;
  };
  function html(cols, rows, o = {}) {
    const all = { id: (r) => r.id, ...o };
    const every = all.selected && rows.length && rows.every((r) => all.selected.has(String(all.id(r))));
    return `<div class="dt-scroll"><table class="table stack dt-table"><thead><tr>${all.selected ? `<th class="dt-check"><input type="checkbox" data-pick-all ${every ? 'checked' : ''} aria-label="Select every row on this page"></th>` : ''}${cols.map((c) => head(c, all.sort)).join('')}</tr></thead><tbody>${rows.map((r) => row(cols, r, all)).join('')}</tbody></table></div>`;
  }

  /** Numbers by size, words by the alphabet, and empty cells last in both directions. */
  function sorted(rows, col, dir) {
    const sign = dir === 'asc' ? 1 : -1;
    const blank = (v) => v === null || v === undefined || v === '';
    return rows.map((r) => [col.sort(r), r]).sort(([a], [b]) => (blank(a) || blank(b) ? blank(a) - blank(b) : sign * (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' })))).map(([, r]) => r);
  }
  /** 1 2 3 … 9: the ends, the page you are on and its neighbours. 0 is a gap. */
  function pageList(page, pages) {
    const keep = [...new Set([1, page - 1, page, page + 1, pages])].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
    return keep.flatMap((n, i) => (i && n - keep[i - 1] > 1 ? [0, n] : [n]));
  }

  /* ---------- Row menu and button names, one of each at a time ---------- */
  let menu = null; let tip = null; let tipTimer = 0; let ready = false; let closed = { btn: null, at: 0 };
  function place(pop, btn, gap = 6) {
    const r = btn.getBoundingClientRect(); const { offsetWidth: w, offsetHeight: t } = pop;
    const up = r.bottom + gap + t > innerHeight - 8 && r.top - gap - t > 8;
    pop.style.top = `${up ? r.top - gap - t : r.bottom + gap}px`;
    return { r, w, up };
  }
  const dropTip = () => { clearTimeout(tipTimer); if (tip) { tip.remove(); tip = null; } };
  function showTip(btn) {
    dropTip();
    if (!btn.isConnected) return;
    tip = Object.assign(document.createElement('div'), { className: 'dt-tip', textContent: btn.dataset.tip, popover: 'manual' });
    tip.setAttribute('aria-hidden', 'true'); // the button already carries the same words for a screen reader
    document.body.append(tip); tip.showPopover();
    const { r, w } = place(tip, btn);
    tip.style.left = `${Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8))}px`;
  }
  const dropMenu = () => { if (menu) menu.hidePopover(); };
  function openMenu(btn, items, run) {
    once(); dropTip();
    if (closed.btn === btn && performance.now() - closed.at < 250) return; // the press on the button has just closed it
    const icon = window.Admin.icon;
    menu = Object.assign(document.createElement('div'), { className: 'dt-menu', popover: 'auto' });
    const mine = menu;
    menu.setAttribute('role', 'menu');
    menu.innerHTML = items.map((i) => `<button type="button" role="menuitem" class="${i.danger ? 'is-danger' : ''}"${i.on ? ' aria-current="true"' : ''} data-item="${h(i.act)}">${i.icon ? icon(i.icon) : ''}<span>${h(i.label)}</span>${i.on ? icon('check') : ''}</button>`).join('');
    (btn.closest('dialog') || document.body).append(menu); menu.showPopover(); // outside an open dialog nothing can be pressed
    const { r, w, up } = place(menu, btn); const left = btn.classList.contains('dt-status');
    menu.style.left = `${Math.max(8, Math.min(left ? r.left : r.right - w, innerWidth - w - 8))}px`;
    menu.style.transformOrigin = `${up ? 'bottom' : 'top'} ${left ? 'left' : 'right'}`;
    btn.setAttribute('aria-expanded', 'true');
    // beforetoggle runs during the press itself; toggle comes later, sometimes after the click
    menu.addEventListener('beforetoggle', (e) => { if (e.newState !== 'closed') return; btn.setAttribute('aria-expanded', 'false'); closed = { btn, at: performance.now() }; if (menu === mine) menu = null; });
    menu.addEventListener('toggle', (e) => { if (e.newState === 'closed') mine.remove(); });
    const list = [...menu.children];
    menu.addEventListener('keydown', (e) => {
      const at = list.indexOf(document.activeElement);
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1 }[e.key];
      if (to !== undefined) { e.preventDefault(); list[(to + list.length) % list.length].focus(); }
      if (e.key === 'Tab') dropMenu();
    });
    menu.addEventListener('click', (e) => { const b = e.target.closest('[data-item]'); if (!b) return; dropMenu(); btn.focus({ preventScroll: true }); if (!b.hasAttribute('aria-current')) run(b.dataset.item); });
    list[0].focus({ preventScroll: true });
  }
  function once() {
    if (ready) return;
    ready = true;
    addEventListener('scroll', () => { dropMenu(); dropTip(); }, true);
    addEventListener('hashchange', () => { dropMenu(); dropTip(); });
    if (!HTMLElement.prototype.showPopover) return;
    const at = (e) => (e.target instanceof Element ? e.target.closest('[data-tip]') : null);
    document.addEventListener('pointerover', (e) => { const b = at(e); if (e.pointerType !== 'mouse') return; if (!b) dropTip(); else if (!b.contains(e.relatedTarget)) { clearTimeout(tipTimer); tipTimer = setTimeout(() => showTip(b), tip ? 0 : 250); } });
    document.addEventListener('focusin', (e) => { const b = at(e); if (b && b.matches(':focus-visible')) showTip(b); else dropTip(); });
    document.addEventListener('pointerdown', dropTip);
  }

  /** A status that is also a button: press it and the statuses it can change to open. Nothing to change to: a plain badge. */
  const status = (label, tone, name, can = true, kind = 'badge') => (can
    ? `<button type="button" class="${kind} ${tone} dt-status" data-act="status" aria-haspopup="menu" aria-expanded="false" aria-label="Status of ${h(name)}: ${h(label)}. Change it">${h(label)}${CHEVRON}</button>`
    : `<span class="${kind} ${tone}">${h(label)}</span>`);

  const DENSITY = 'medico_table_rows';
  const compact = () => { try { return localStorage.getItem(DENSITY) === 'compact'; } catch { return false; } };

  /**
   * config: columns, noun [one, many], load() -> rows. With `server: true`, load({ q, filters, sort, dir, page }) -> { rows, total, pageSize }.
   * Optional: id, name(row), rowClass(row), open(row), actions { name: fn(row, button) }, menu(row) -> [{ act, label, icon, danger }],
   * search { placeholder, label, text(row) }, filters [{ key, label, value, options, test(row, value) }], pageSize (0 = all),
   * fresh: true (never show the last rows while loading: numbers are typed into them, or load() also fills other values),
   * empty({ filtered }), bulk [{ act, label }] with onBulk(act, rows), note(rows) -> words after the count.
   */
  const kept = new Map(); // the last rows of each list, shown at once while fresh ones load
  function mount(host, o) {
    const spot = `${location.hash}|${o.noun[1]}`;
    const { icon, $, $$, debounce, toastError } = window.Admin;
    const id = o.id || ((r) => r.id);
    const size = o.pageSize === undefined ? 20 : o.pageSize;
    const st = { q: '', page: 1, sort: null, filters: Object.fromEntries((o.filters || []).map((f) => [f.key, f.value || ''])) };
    const selected = o.bulk ? new Set() : null;
    let all = []; let shown = []; let total = 0; let per = size; let seq = 0;
    const sortable = o.columns.filter((c) => c.sort);
    once();

    host.innerHTML = `<section class="dt${compact() ? ' is-compact' : ''}" aria-busy="true">
      <div class="dt-bar"><div class="dt-total" data-total aria-live="polite"><span>Total</span><strong>&nbsp;</strong></div><div class="dt-bulk" data-bulk hidden></div>
        <div class="dt-tools">${(o.filters || []).map((f) => `<select class="select toolbar-select-wrap" data-filter="${h(f.key)}" aria-label="${h(f.label)}"></select>`).join('')}
          ${sortable.length ? `<div class="mobile-only dt-sortby"><select class="select toolbar-select-wrap" data-sortby aria-label="Sort by"><option value="">Sort by</option>${sortable.map((c) => `<option value="${h(c.key)}">${h(c.label)}</option>`).join('')}</select></div>` : ''}
          ${o.search ? `<div class="search-box-wrap">${icon('search')}<input class="input" type="search" data-search placeholder="${h(o.search.placeholder || 'Search')}" aria-label="${h(o.search.label)}"></div>` : ''}</div></div>
      <div data-body>${html(o.columns.map((c, n) => ({ ...c, html: () => `<span class="skel" style="width:${n ? 72 : 180}px"></span>` })), [1, 2, 3, 4, 5], { id: (r) => `loading-${r}` })}</div>
      <div class="dt-foot" data-foot hidden></div></section>`;
    const box = host.firstElementChild;
    const body = $('[data-body]', box);

    const filterOptions = () => (o.filters || []).forEach((f) => {
      const list = typeof f.options === 'function' ? f.options(all) : f.options;
      const field = $(`[data-filter="${f.key}"]`, box);
      const next = list.map(([v, l]) => `<option value="${h(v)}">${h(l)}</option>`).join('');
      if (field.dataset.list !== next) { field.innerHTML = next; field.dataset.list = next; }
      field.value = st.filters[f.key];
      if (field.selectedIndex < 0) { field.selectedIndex = 0; st.filters[f.key] = field.value; }
    });
    const isFiltered = () => Boolean(st.q.trim() || Object.values(st.filters).some(Boolean));
    const words = (n) => `${n.toLocaleString('en-IN')} ${o.noun[n === 1 ? 0 : 1]}`;

    function bar() {
      const picked = selected ? shown.filter((r) => selected.has(String(id(r)))) : [];
      const counts = $('[data-total]', box); const bulk = $('[data-bulk]', box);
      const text = !o.server && isFiltered() ? `${total.toLocaleString('en-IN')} of ${words(all.length)}` : words(total);
      if (counts.lastElementChild.textContent !== text) counts.lastElementChild.textContent = text;
      counts.hidden = picked.length > 0; bulk.hidden = !picked.length;
      if (picked.length) bulk.innerHTML = `<strong>${picked.length} selected</strong>${o.bulk.map((b) => `<button type="button" class="btn btn-sm" data-do="${h(b.act)}">${h(b.label)}</button>`).join('')}<button type="button" class="btn btn-sm btn-ghost" data-do="">Clear</button>`;
      const every = $('[data-pick-all]', body); if (every) { every.checked = picked.length === shown.length; every.indeterminate = picked.length > 0 && picked.length < shown.length; }
    }
    function foot() {
      const pages = per ? Math.max(1, Math.ceil(total / per)) : 1;
      const el = $('[data-foot]', box);
      el.hidden = !shown.length;
      const from = (st.page - 1) * per + 1;
      const small = box.classList.contains('is-compact');
      el.innerHTML = `<span class="dt-range">${pages > 1 ? `${from} to ${from + shown.length - 1} of ${total.toLocaleString('en-IN')}` : ''}</span>
        ${pages > 1 ? `<nav class="dt-pages" aria-label="Pages"><button type="button" class="btn btn-sm btn-icon btn-ghost" data-page="${st.page - 1}" aria-label="Page before"${st.page <= 1 ? ' disabled' : ''}>${icon('chevronLeft')}</button>${pageList(st.page, pages).map((n) => (n ? `<button type="button" class="btn btn-sm btn-ghost" data-page="${n}" aria-label="Page ${n}"${n === st.page ? ' aria-current="page"' : ''}>${n}</button>` : '<span aria-hidden="true">…</span>')).join('')}<button type="button" class="btn btn-sm btn-icon btn-ghost" data-page="${st.page + 1}" aria-label="Next page"${st.page >= pages ? ' disabled' : ''}>${icon('chevronRight')}</button></nav>` : ''}
        <div class="dt-density desktop-only" role="group" aria-label="Row height"><button type="button" data-density="" aria-pressed="${!small}">Normal</button><button type="button" data-density="compact" aria-pressed="${small}">Compact</button></div>`;
    }
    function draw() {
      if (!o.server) {
        const terms = st.q.toLowerCase().split(/\s+/).filter(Boolean);
        let rows = all.filter((r) => (o.filters || []).every((f) => !st.filters[f.key] || f.test(r, st.filters[f.key])) && (!terms.length || terms.every((w) => o.search.text(r).toLowerCase().includes(w))));
        if (st.sort) rows = sorted(rows, o.columns.find((c) => c.key === st.sort.key), st.sort.dir);
        total = rows.length;
        st.page = Math.min(st.page, size ? Math.max(1, Math.ceil(total / size)) : 1);
        shown = size ? rows.slice((st.page - 1) * size, st.page * size) : rows;
      } else shown = all;
      // A redraw replaces the button that was pressed, so the focus goes back to its new copy
      const on = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset : {};
      const back = on.sort ? `[data-sort="${on.sort}"]` : on.page ? '[data-page][aria-current]' : '';
      body.innerHTML = shown.length ? html(o.columns, shown, { id, sort: st.sort, selected, link: Boolean(o.open), rowClass: o.rowClass, name: o.name }) : (o.empty && o.empty({ filtered: isFiltered(), filters: st.filters })) || `<div class="empty"><h3>No ${h(o.noun[1])} ${isFiltered() ? 'match' : 'yet'}</h3></div>`;
      const by = $('[data-sortby]', box); if (by) by.value = st.sort ? st.sort.key : '';
      bar(); foot();
      const to = back && $(back, box); if (to) to.focus({ preventScroll: true });
    }
    async function load() {
      const mine = ++seq;
      box.setAttribute('aria-busy', 'true');
      const plain = !st.q && !st.sort && st.page === 1 && (o.filters || []).every((f) => st.filters[f.key] === (f.value || ''));
      if (mine === 1 && plain && !o.fresh && kept.has(spot)) { ({ all, total, per } = kept.get(spot)); filterOptions(); draw(); }
      try {
        const got = await o.load({ q: st.q, filters: st.filters, page: st.page, sort: st.sort ? st.sort.key : '', dir: st.sort ? st.sort.dir : '' });
        if (mine !== seq || !box.isConnected) return;
        if (o.server) {
          ({ rows: all, total } = got); per = got.pageSize;
          if (!all.length && st.page > 1) { st.page = 1; await load(); return; } // the last row of the last page has gone
        } else all = got;
        if (selected) selected.clear();
        if (plain) kept.set(spot, { all, total, per });
        filterOptions(); draw();
      } finally { if (mine === seq) box.removeAttribute('aria-busy'); }
    }
    const again = () => { if (selected) selected.clear(); if (o.server) load().catch(toastError); else draw(); };
    const setSort = (key) => {
      const c = o.columns.find((x) => x.key === key); const first = c && c.first ? c.first : 'asc';
      // First click, the other way round, then back to the normal order
      if (!c) st.sort = null; else if (!st.sort || st.sort.key !== key) st.sort = { key, dir: first }; else st.sort = st.sort.dir === first ? { key, dir: first === 'asc' ? 'desc' : 'asc' } : null;
      st.page = 1; again();
    };
    const byId = (x) => all.find((r) => String(id(r)) === x);

    if (o.search) $('[data-search]', box).addEventListener('input', debounce((e) => { st.q = e.target.value; st.page = 1; again(); }, o.server ? 250 : 120));
    box.addEventListener('change', (e) => {
      const t = e.target;
      if (t.matches('[data-filter]')) { st.filters[t.dataset.filter] = t.value; st.page = 1; again(); }
      if (t.matches('[data-sortby]')) { st.sort = null; setSort(t.value); }
      if (t.matches('[data-pick-row]')) { const tr = t.closest('tr'); selected[t.checked ? 'add' : 'delete'](tr.dataset.id); tr.classList.toggle('is-selected', t.checked); bar(); }
      if (t.matches('[data-pick-all]')) { shown.forEach((r) => selected[t.checked ? 'add' : 'delete'](String(id(r)))); $$('[data-pick-row]', body).forEach((x) => { x.checked = t.checked; x.closest('tr').classList.toggle('is-selected', t.checked); }); bar(); }
    });
    box.addEventListener('click', (e) => {
      const hit = (s) => e.target.closest(s);
      const s = hit('[data-sort]'); if (s) { setSort(s.dataset.sort); return; }
      const p = hit('[data-page]'); if (p) { st.page = Number(p.dataset.page); if (selected) selected.clear(); if (o.server) load().then(() => box.scrollIntoView({ block: 'nearest' })).catch(toastError); else { draw(); box.scrollIntoView({ block: 'nearest' }); } return; }
      const d = hit('[data-density]'); if (d) { const { density } = d.dataset; try { localStorage.setItem(DENSITY, density); } catch { /* private mode: it lasts until the page is left */ } box.classList.toggle('is-compact', density === 'compact'); foot(); $(`[data-density="${density}"]`, box).focus({ preventScroll: true }); return; }
      const b = hit('[data-do]'); if (b) { const rows = shown.filter((r) => selected.has(String(id(r)))); if (b.dataset.do) o.onBulk(b.dataset.do, rows, b); else { selected.clear(); draw(); } return; }
      const tr = hit('tr[data-id]'); const r = tr && byId(tr.dataset.id); if (!r) return;
      const m = hit('[data-more]');
      if (m) { if (m.showPopover) openMenu(m, o.menu(r), (act) => o.actions[act](r, m)); else o.open(r); return; }
      const a = hit('[data-act]'); if (a) { o.actions[a.dataset.act](r, a); return; }
      if (o.open && (hit('[data-open]') || !hit('a, button, input, label, select, .dt-check'))) o.open(r);
    });

    return {
      load, draw, rows: () => all, el: box,
      /** Put a fresh copy of one row in place and redraw only its `live` cells: nothing moves and the field being typed in keeps the focus. */
      patch(r) {
        all = all.map((x) => (id(x) === id(r) ? r : x));
        const tr = $$('tr[data-id]', body).find((x) => x.dataset.id === String(id(r))); if (!tr) return;
        if (o.rowClass) tr.className = o.rowClass(r);
        o.columns.filter((c) => c.live).forEach((c) => { $(`[data-col="${c.key}"]`, tr).innerHTML = c.html(r); });
      },
    };
  }

  window.AdminTable = { menu: openMenu, status, html, mount, sorted, pageList };
})();
