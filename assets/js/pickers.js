// Our own look for every <select> and date field, on the site and in the admin.
// The native control stays in place and keeps the focus, the label, the value and the validation, so other scripts and
// screen readers use it as usual. A click or a key opens our list or calendar instead of the browser's.
//   Two date fields that make a range:  <input type="date" data-range="group"> twice inside one form, dialog or [data-ranges]
//   A calendar that is always open:     <div data-calendar="group"></div> next to them
(() => {
  if (!HTMLElement.prototype.showPopover) return; // older browsers keep the native controls

  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  const chevron = (d) => { const t = document.createElement('template'); t.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`; return t.content.firstChild; };
  const changed = (input) => { input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); };
  let uid = 0;
  // iOS opens its own picker as soon as one of these fields gets the focus during a tap, so there the box around it takes the focus
  const IOS = CSS.supports('-webkit-touch-callout', 'none');

  /* ---------- One popover at a time, next to its field ---------- */
  let open = null;
  function close(refocus) {
    if (!open) return;
    const { pop, host, field } = open;
    open = null;
    host.classList.remove('is-open');
    pop.remove();
    if (refocus) field.focus({ preventScroll: true });
  }
  function show(host, field, pop) {
    close();
    pop.popover = 'manual';
    pop.classList.add('pick-pop');
    host.append(pop);
    pop.showPopover();
    host.classList.add('is-open');
    open = { host, field, pop };
    const r = host.getBoundingClientRect();
    if (pop.classList.contains('pick-list')) pop.style.minWidth = `${r.width}px`;
    const { offsetWidth: w, scrollHeight: tall } = pop;
    const below = innerHeight - r.bottom - 14;
    const up = below < Math.min(tall, 260) && r.top > below;
    pop.style.maxHeight = `${Math.min(pop.classList.contains('pick-list') ? 312 : 600, Math.max(140, up ? r.top - 14 : below))}px`;
    pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
    pop.style.top = up ? `${Math.max(8, r.top - pop.offsetHeight - 6)}px` : `${r.bottom + 6}px`;
    pop.style.transformOrigin = up ? 'bottom' : 'top';
  }
  document.addEventListener('pointerdown', (e) => { if (open && !open.host.contains(e.target)) close(); }, true);
  addEventListener('scroll', (e) => { if (open && !(e.target instanceof Element && open.pop.contains(e.target))) close(); }, true);
  addEventListener('resize', () => close());
  addEventListener('blur', () => close()); // a click inside an embedded preview never reaches this page
  /** Escape closes the list only, not the dialog around it. */
  const escape = (e) => { if (e.key !== 'Escape') return false; e.preventDefault(); e.stopPropagation(); close(true); return true; };

  function wrap(field, kind) {
    const own = field.closest('[data-pick-host]');
    const host = own || el('div');
    host.classList.add('pick', kind);
    if (!own) {
      if (field.classList.contains('toolbar-select-wrap')) { field.classList.remove('toolbar-select-wrap'); host.classList.add('toolbar-select-wrap'); }
      field.replaceWith(host);
      host.append(field);
    }
    if (IOS) { host.tabIndex = -1; field.focus = (o) => host.focus(o); }
    return host;
  }
  /** A real click lands on the host, because the field itself ignores the pointer. A click passed on by a label only focuses. */
  const onHost = (host, field, start) => host.addEventListener('click', (e) => {
    if (e.target === field) return;
    e.preventDefault(); // inside a <label>, the click would move the focus back to the field
    // Picking an option closes the list first, and the same click must not open it again
    if (field.disabled || e.composedPath().some((n) => n.classList && n.classList.contains('pick-pop'))) return;
    if (open && open.host === host) { close(true); return; }
    field.focus({ preventScroll: true });
    start();
  });

  // A tap on the label would focus the field too: open ours instead. Taps inside the box are already handled above.
  if (IOS) document.addEventListener('click', (e) => {
    const label = !e.defaultPrevented && e.target instanceof Element && e.target.closest('label');
    const host = label && label.control && label.control.dataset.picked && label.control.closest('.pick');
    if (host) { e.preventDefault(); host.click(); }
  });

  /* ---------- Dropdown ---------- */
  function select(field) {
    field.dataset.picked = '1';
    const host = wrap(field, 'pick-select');
    const start = () => {
      const opts = [...field.options];
      if (!opts.length) return;
      const list = el('div', { className: 'pick-list', tabIndex: -1 });
      const id = `pick-${uid += 1}`;
      list.setAttribute('role', 'listbox');
      list.setAttribute('aria-label', field.getAttribute('aria-label') || (field.labels[0] && field.labels[0].textContent.trim()) || 'Options');
      let at = Math.max(0, field.selectedIndex);
      const rows = opts.map((o, i) => {
        const row = el('div', { className: 'pick-option', id: `${id}-${i}` }, el('span', { textContent: o.text }), chevron('M20 6 9 17l-5-5'));
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(o.selected));
        if (o.disabled) row.setAttribute('aria-disabled', 'true');
        row.addEventListener('pointermove', () => { if (at !== i) mark(i, false); });
        row.addEventListener('click', () => choose(i));
        return row;
      });
      function mark(i, scroll = true) {
        rows[at].classList.remove('is-on');
        at = i;
        rows[at].classList.add('is-on');
        list.setAttribute('aria-activedescendant', rows[at].id);
        if (scroll) rows[at].scrollIntoView({ block: 'nearest' });
      }
      function choose(i) {
        if (opts[i].disabled) return;
        const same = field.selectedIndex === i;
        field.selectedIndex = i;
        close(true);
        if (!same) changed(field);
      }
      const move = (from, by) => { for (let i = from + by; i >= 0 && i < opts.length; i += by) if (!opts[i].disabled) return mark(i); return undefined; };
      let typed = ''; let timer = 0;
      list.addEventListener('keydown', (e) => {
        if (escape(e)) return;
        if (e.key === 'Tab') { close(true); return; }
        const key = { ArrowDown: () => move(at, 1), ArrowUp: () => move(at, -1), Home: () => move(-1, 1), End: () => move(opts.length, -1), Enter: () => choose(at) }[e.key];
        if (key || (e.key === ' ' && !typed)) { e.preventDefault(); (key || (() => choose(at)))(); return; }
        if (e.key.length !== 1 || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        typed += e.key.toLowerCase();
        clearTimeout(timer); timer = setTimeout(() => { typed = ''; }, 600);
        const hit = opts.findIndex((o) => !o.disabled && o.text.trim().toLowerCase().startsWith(typed));
        if (hit >= 0) mark(hit);
      });
      list.append(...rows);
      show(host, field, list);
      mark(at, false);
      list.scrollTop = rows[at].offsetTop - (list.clientHeight - rows[at].offsetHeight) / 2; // a long list opens on its chosen row
      list.focus({ preventScroll: true });
    };
    onHost(host, field, start);
    field.addEventListener('keydown', (e) => { if (['ArrowDown', 'ArrowUp', 'Enter', ' ', 'F4'].includes(e.key)) { e.preventDefault(); start(); } });
  }

  /* ---------- Calendar. Days are 'YYYY-MM-DD' text, so no time zone can move them. ---------- */
  const pad = (n) => String(n).padStart(2, '0');
  const utc = (s) => new Date(`${s}T00:00:00Z`);
  const iso = (d) => d.toISOString().slice(0, 10);
  const add = (s, n) => { const d = utc(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
  const addMonths = (s, n) => { const d = utc(s); const day = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n); const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); d.setUTCDate(Math.min(day, last)); return iso(d); };
  const todayIs = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const say = (s, o) => utc(s).toLocaleDateString('en-IN', { timeZone: 'UTC', ...o });
  const shortDay = (s) => say(s, { weekday: 'short', day: 'numeric', month: 'short' });
  const WEEK = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

  /** opts: range, min, max, start, end, onPick(start, end) where end is '' while the second day of a range is still open. */
  function calendar(opts) {
    const s = { start: opts.start || '', end: opts.end || '', hover: '' };
    const today = todayIs();
    const inside = (d) => (!opts.min || d >= opts.min) && (!opts.max || d <= opts.max);
    const clamp = (d) => (opts.min && d < opts.min ? opts.min : opts.max && d > opts.max ? opts.max : d);
    let cur = clamp(s.start || today);
    const root = el('div', { className: 'cal' });
    const title = el('strong', { className: 'cal-title' });
    title.setAttribute('aria-live', 'polite');
    const nav = (by, d, label) => { const b = el('button', { type: 'button', className: 'cal-nav', onclick: () => { cur = clamp(addMonths(cur, by)); draw(); } }, chevron(d)); b.setAttribute('aria-label', label); return b; };
    const prev = nav(-1, 'm15 18-6-6 6-6', 'Month before');
    const next = nav(1, 'm9 18 6-6-6-6', 'Next month');
    const grid = el('div', { className: 'cal-grid' });
    grid.setAttribute('role', 'group');
    root.append(el('div', { className: 'cal-head' }, prev, title, next), el('div', { className: 'cal-week', ariaHidden: 'true' }, ...WEEK.map((w) => el('span', { textContent: w }))), grid);

    function paint() {
      const end = s.end || (opts.range && s.start && s.hover > s.start ? s.hover : '');
      for (const b of grid.querySelectorAll('button')) {
        const d = b.dataset.day;
        const first = d === s.start; const last = d === end;
        b.classList.toggle('is-end', first || last);
        b.classList.toggle('is-first', Boolean(first && end && end !== s.start));
        b.classList.toggle('is-last', Boolean(last && end !== s.start));
        b.classList.toggle('is-between', Boolean(end && d > s.start && d < end));
        b.setAttribute('aria-pressed', String(first || d === s.end));
        b.tabIndex = d === cur ? 0 : -1;
      }
    }
    function draw(focus) {
      const month = cur.slice(0, 7);
      title.textContent = say(cur, { month: 'long', year: 'numeric' });
      grid.setAttribute('aria-label', title.textContent);
      prev.disabled = Boolean(opts.min && opts.min.slice(0, 7) >= month);
      next.disabled = Boolean(opts.max && opts.max.slice(0, 7) <= month);
      const kids = [];
      for (let d = `${month}-01`; d.slice(0, 7) === month; d = add(d, 1)) {
        const b = el('button', { type: 'button', disabled: !inside(d) }, el('span', { textContent: Number(d.slice(8)) }));
        b.dataset.day = d;
        b.setAttribute('aria-label', say(d, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }));
        if (d === today) b.setAttribute('aria-current', 'date');
        kids.push(b);
      }
      kids[0].style.gridColumnStart = ((utc(`${month}-01`).getUTCDay() + 6) % 7) + 1;
      grid.replaceChildren(...kids);
      paint();
      if (focus) grid.querySelector('[tabindex="0"]').focus({ preventScroll: true });
    }
    grid.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const d = b.dataset.day;
      cur = d; s.hover = '';
      if (!opts.range) { s.start = d; s.end = ''; } else if (!s.start || s.end || d < s.start) { s.start = d; s.end = ''; } else s.end = d;
      paint();
      opts.onPick(s.start, s.end);
    });
    const preview = (d) => { if (opts.range && s.start && !s.end && s.hover !== d) { s.hover = d; paint(); } };
    grid.addEventListener('pointerover', (e) => { const b = e.target.closest('button'); if (b && e.pointerType === 'mouse') preview(b.dataset.day); });
    grid.addEventListener('pointerleave', () => preview(''));
    grid.addEventListener('keydown', (e) => {
      const to = { ArrowLeft: () => add(cur, -1), ArrowRight: () => add(cur, 1), ArrowUp: () => add(cur, -7), ArrowDown: () => add(cur, 7), PageUp: () => addMonths(cur, e.shiftKey ? -12 : -1), PageDown: () => addMonths(cur, e.shiftKey ? 12 : 1), Home: () => `${cur.slice(0, 8)}01`, End: () => add(addMonths(`${cur.slice(0, 8)}01`, 1), -1) }[e.key];
      if (!to) return;
      e.preventDefault();
      cur = clamp(to());
      draw(true);
      preview(cur);
    });
    draw();
    return { root, focus: () => grid.querySelector('[tabindex="0"]').focus({ preventScroll: true }), set(start, end) { s.start = start; s.end = end; s.hover = ''; cur = clamp(start || cur); draw(); } };
  }

  /* ---------- Date fields ---------- */
  const pairOf = (field) => (field.dataset.range ? [...(field.closest('form, dialog, [data-ranges]') || document).querySelectorAll(`input[data-range="${field.dataset.range}"]`)] : []);
  const put = (field, v) => { if (field.value !== v) { field.value = v; changed(field); } };
  /** The later day first when it moves out, so no script ever sees the last day before the first one. */
  const putRange = ([a, b], start, end) => { if (end && end >= a.value) { put(b, end); put(a, start); } else { put(a, start); put(b, end); } };

  function date(field) {
    field.dataset.picked = '1';
    const host = wrap(field, 'pick-date');
    const timed = field.type === 'datetime-local';
    const start = () => {
      const pair = pairOf(field);
      const range = pair.length === 2;
      const [day, time = '09:00'] = field.value.split('T');
      const pop = el('div', { className: 'pick-cal' });
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', range ? 'Choose the first and last day' : 'Choose a date');
      const clock = timed ? el('input', { type: 'time', className: 'input', value: time.slice(0, 5) }) : null;
      const hint = el('span', { className: 'cal-hint', textContent: range ? 'Pick the first day' : '' });
      const set = (d) => put(field, d && timed ? `${d}T${clock.value || '09:00'}` : d);
      let picked = day;
      const cal = calendar({
        range, min: (range ? pair[0] : field).min.slice(0, 10), max: field.max.slice(0, 10),
        start: range ? pair[0].value : day, end: range ? pair[1].value : '',
        onPick(a, b) {
          if (range && !b) { hint.textContent = `${shortDay(a)}, now pick the last day`; return; }
          if (range) { putRange(pair, a, b); close(true); return; }
          picked = a; set(a);
          if (!timed) close(true);
        },
      });
      const foot = el('div', { className: 'cal-foot' }, hint);
      if (timed) {
        clock.setAttribute('aria-label', 'Time');
        clock.addEventListener('change', () => { if (picked) set(picked); });
        foot.append(clock, el('button', { type: 'button', className: 'cal-link', textContent: 'Done', onclick: () => close(true) }));
      }
      if (!field.required && !field.hasAttribute('data-no-clear')) foot.append(el('button', { type: 'button', className: 'cal-link', textContent: 'Clear', onclick: () => { if (range) pair.forEach((f) => put(f, '')); else put(field, ''); close(true); } }));
      pop.append(cal.root, foot);
      pop.addEventListener('keydown', escape);
      show(host, field, pop);
      cal.focus();
    };
    onHost(host, field, start);
    // Typing a date still works. These are the keys that would open the browser's own calendar.
    field.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter' || e.key === 'F4' || (e.altKey && e.key === 'ArrowDown')) { e.preventDefault(); start(); } });
  }

  /** The always-open range calendar, with the two days and their count below it. The fields stay as the hidden source of truth. */
  function inline(box) {
    const pair = [...box.closest('form').querySelectorAll(`input[data-range="${box.dataset.calendar}"]`)];
    if (pair.length !== 2) return;
    box.dataset.picked = '1';
    const cell = (label) => { const v = el('strong'); return [el('div', {}, el('span', { textContent: label }), v), v]; };
    const [fromBox, from] = cell(box.dataset.from || 'From');
    const [toBox, to] = cell(box.dataset.to || 'To');
    const pill = el('span', { className: 'cal-pill' });
    const sum = el('div', { className: 'cal-sum' }, fromBox, toBox, pill);
    sum.setAttribute('aria-live', 'polite');
    const text = (a, b) => {
      const n = a && b ? Math.round((utc(b) - utc(a)) / 86400000) + 1 : 0;
      from.textContent = a ? shortDay(a) : 'Select a day';
      to.textContent = b ? shortDay(b) : 'Select a day';
      pill.textContent = `${n} ${n === 1 ? 'day' : 'days'}`;
      pill.classList.toggle('is-off', !n);
    };
    const cal = calendar({ range: true, min: 'fromToday' in box.dataset ? todayIs() : pair[0].min, max: pair[1].max, start: pair[0].value, end: pair[1].value, onPick(a, b) { text(a, b); putRange(pair, a, b); } });
    pair.forEach((f) => { f.dataset.picked = '1'; f.tabIndex = -1; f.closest('.field').classList.add('is-behind-calendar'); f.addEventListener('focus', cal.focus); if (IOS) f.focus = cal.focus; });
    text(pair[0].value, pair[1].value);
    box.append(cal.root, sum);
    box.classList.add('cal-inline');
  }

  /* ---------- Everything on the page, now and later ---------- */
  function scan(root) {
    root.querySelectorAll('[data-calendar]:not([data-picked])').forEach(inline);
    root.querySelectorAll('select:not([data-picked], [multiple])').forEach(select);
    root.querySelectorAll('input[type="date"]:not([data-picked]), input[type="datetime-local"]:not([data-picked])').forEach(date);
  }
  const ready = () => {
    scan(document);
    new MutationObserver((list) => { if (list.some((m) => m.addedNodes.length)) scan(document); if (open && !open.host.isConnected) open = null; }).observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
})();
