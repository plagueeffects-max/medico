// The numbers panel: tiles, a line per day, the steps from visit to order, and ranked lists.
// It draws whatever /api/admin/insights sends (api/_lib/insights.js decides what each tab shows).
(() => {
  const { api, h, $, $$, icon, setHeader, friendly, chart } = window.Admin;
  const { smooth, niceMax, rupees, rupeesShort, dateText } = chart;
  const TABS = ['orders', 'rentals', 'inquiries', 'products', 'stock', 'offers', 'articles'];
  const DAYS = [[7, '7 days'], [30, '30 days'], [90, '90 days']];
  const kept = new Map(); // the last answer of each tab, shown at once on the next visit
  const pref = {
    get: (k, or) => { try { return localStorage.getItem(k) || or; } catch { return or; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  };
  const number = (n) => Number(n).toLocaleString('en-IN');
  const say = (v, kind, unit) => (v === null || v === undefined ? '-' : kind === 'money' ? `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 1 })}` : kind === 'pct' ? `${number(v)}%` : kind === 'text' ? v : `${number(v)}${unit ? ` ${unit[v === 1 ? 0 : 1]}` : ''}`);

  /** Against the same number of days before. Percentages move in points. */
  function delta(t) {
    if (!t.was || t.value === null) return '';
    const n = t.kind === 'pct' ? Math.round((t.value - t.was) * 10) / 10 : Math.round(((t.value - t.was) / t.was) * 100);
    return `<span class="badge ${n > 0 ? 'badge-emerald' : n < 0 ? 'badge-accent' : 'badge-soft'}" title="Against the same number of days before">${n > 0 ? '+' : ''}${number(n)}${t.kind === 'pct' ? ' pts' : '%'}</span>`;
  }
  const tile = (t) => `<${t.href ? `a href="${h(t.href)}"` : 'div'} class="act-cell${t.late ? ' is-late' : ''}"><span class="act-label"><span>${h(t.label)}</span></span><span class="act-value"><strong>${h(say(t.value, t.kind))}</strong>${delta(t)}</span><small class="muted">${h(t.note || '')}</small></${t.href ? 'a' : 'div'}>`;

  function bars(list) {
    if (!list.rows.length) return `<p class="muted ins-none">${h(list.empty || 'Nothing in these days yet.')}</p>`;
    const max = Math.max(...list.rows.map((r) => r.n), 1);
    return `<ol class="ins-bars">${list.rows.map((r, i) => `<li style="--w:${Math.max(1, (r.n / max) * 100).toFixed(1)}%;--i:${i}"><span class="ins-name">${r.href ? `<a href="${h(r.href)}">${h(r.label)}</a>` : h(r.label)}</span><span class="ins-n"><strong>${h(say(r.n, list.kind, list.unit))}</strong>${r.note ? `<small>${h(r.note)}</small>` : ''}</span><i aria-hidden="true"></i></li>`).join('')}</ol>`;
  }

  /** Each step as a share of the first, so a wide drop shows where people leave. */
  function funnel(steps) {
    const all = steps[0].n;
    if (!all) return '<p class="muted ins-none">Starts filling once people visit the website.</p>';
    return `<ol class="ins-bars is-steps">${steps.map((s, i) => `<li style="--w:${Math.max(s.n ? 1 : 0, Math.min(100, (s.n / all) * 100)).toFixed(1)}%;--i:${i}"><span class="ins-name">${h(s.label)}</span><span class="ins-n"><strong>${number(s.n)}</strong><small>${Math.round((s.n / all) * 1000) / 10}%</small></span><i aria-hidden="true"></i></li>`).join('')}</ol>`;
  }

  function trendHtml(t, days) {
    if (!t.total && !t.was) return `<p class="muted ins-none">Nothing in these ${days} days yet.</p>`;
    const top = niceMax(Math.max(...t.points.map((p) => p.n), ...t.before)); const last = t.points.length - 1;
    const at = (n, i) => ({ x: (i / last) * 100, y: 100 - (Math.max(0, n) / top) * 100 });
    const now = t.points.map((p, i) => at(p.n, i)); const mark = (n) => (t.money ? rupeesShort(n) : n);
    const show = (n) => (t.money ? rupees(n) : `${number(n)} ${n === 1 ? t.one : t.many}`);
    const ticks = [0, Math.round(last / 2), last];
    return `<div class="act-plot" data-plot tabindex="0" role="group" aria-label="${h(t.title)}. Use the left and right arrow keys to read each day.">
        <div class="chart-grid" aria-hidden="true"><span style="bottom:100%">${mark(top)}</span><span style="bottom:50%">${mark(top / 2)}</span><span style="bottom:0">0</span></div>
        <div class="act-lines" data-lines aria-hidden="true"><div class="ins-draw"><svg viewBox="0 0 100 100" preserveAspectRatio="none"><path class="act-before" d="${smooth(t.before.map(at))}"/><path d="${smooth(now)} L100 100 L0 100 Z" fill="currentColor" opacity=".08"/><path class="act-line" d="${smooth(now)}"/></svg></div><i class="act-cursor" data-cursor hidden></i><i class="act-dot" data-dot style="left:100%;top:${now[last].y}%"></i></div>
        <div class="act-axis" aria-hidden="true">${ticks.map((i, k) => `<span class="${['is-start', '', 'is-end'][k]}" style="left:${(i / last) * 100}%">${h(dateText(t.points[i].at, { day: 'numeric', month: 'short' }))}</span>`).join('')}</div>
        <div class="visually-hidden"><table><caption>${h(t.title)}</caption><tbody>${t.points.map((p) => `<tr><th scope="row">${h(dateText(p.at, { day: 'numeric', month: 'short' }))}</th><td>${h(show(p.n))}</td></tr>`).join('')}</tbody></table></div>
      </div>`;
  }
  /** Reading one day: pointer, finger or arrow keys. */
  function wireTrend(host, t) {
    const plot = $('[data-plot]', host); if (!plot) return;
    const box = $('[data-lines]', plot); const read = $('[data-read]', host); const last = t.points.length - 1; let cur = -1;
    const top = niceMax(Math.max(...t.points.map((p) => p.n), ...t.before));
    const show = (n) => (t.money ? rupees(n) : `${number(n)} ${n === 1 ? t.one : t.many}`);
    const point = (i) => {
      cur = i; const k = i < 0 ? last : i; const x = `${(k / last) * 100}%`;
      read.textContent = i < 0 ? `${show(t.total)}, ${t.money ? rupees(t.was) : number(t.was)} in the days before` : `${dateText(t.points[k].at, { weekday: 'short', day: 'numeric', month: 'short' })}: ${show(t.points[k].n)}`;
      const dot = $('[data-dot]', box); dot.style.left = x; dot.style.top = `${100 - (Math.max(0, t.points[k].n) / top) * 100}%`;
      const line = $('[data-cursor]', box); line.hidden = i < 0; line.style.left = x;
    };
    point(-1);
    box.onpointermove = box.onpointerdown = (e) => { const r = box.getBoundingClientRect(); point(Math.min(last, Math.max(0, Math.round(((e.clientX - r.left) / r.width) * last)))); };
    box.onpointerleave = () => point(-1);
    plot.onblur = () => point(-1);
    plot.onkeydown = (e) => { if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return; e.preventDefault(); point(e.key === 'ArrowRight' ? Math.min(last, cur + 1) : cur < 0 ? last : Math.max(0, cur - 1)); };
  }

  function mount(host, tab, { fold = true } = {}) {
    const OPEN = 'medico_numbers'; const LIST = `medico_numbers_${tab}`;
    let days = Number(pref.get('medico_numbers_days', '30')); if (!DAYS.some(([d]) => d === days)) days = 30;
    let seq = 0;
    // Closed on phones until someone opens it: there the list below matters more
    const open = !fold || pref.get(OPEN, matchMedia('(max-width: 860px)').matches ? 'no' : 'yes') === 'yes';
    host.className = 'card activity ins';
    host.innerHTML = `<div class="act-head">${fold ? `<button type="button" class="ins-toggle" data-toggle aria-expanded="${open}" aria-controls="ins-body">${icon('chevronRight')}<span>Numbers</span></button>` : '<h3>Numbers</h3>'}
        <div class="act-when" data-when${open ? '' : ' hidden'}><select class="select" data-days aria-label="How many days">${DAYS.map(([d, l]) => `<option value="${d}"${d === days ? ' selected' : ''}>Last ${l}</option>`).join('')}</select></div></div>
      <div id="ins-body" data-body${open ? '' : ' hidden'}><div class="ins-wait"></div></div>`;
    const body = $('[data-body]', host);

    function draw(d, first) {
      const at = Math.max(0, d.lists.findIndex((l) => l.label === pref.get(LIST, '')));
      const side = [d.trend && `<section class="ins-part"><div class="ins-title"><h4>${h(d.trend.title)}</h4><span class="muted" data-read></span></div>${trendHtml(d.trend, d.days)}</section>`,
        d.funnel && `<section class="ins-part"><div class="ins-title"><h4>From visit to order</h4></div>${funnel(d.funnel)}</section>`].filter(Boolean);
      body.innerHTML = `<div class="act-strip ins-tiles" style="--n:${d.tiles.length}">${d.tiles.map(tile).join('')}</div>
        <div class="ins-grid${side.length ? '' : ' is-one'}">${side.length ? `<div>${side.join('')}</div>` : ''}<section class="ins-part"><div class="ins-title"><select class="select" data-list aria-label="Choose a list">${d.lists.map((l, i) => `<option value="${i}"${i === at ? ' selected' : ''}>${h(l.label)}</option>`).join('')}</select></div><div data-bars>${bars(d.lists[at])}</div></section></div>`;
      body.classList.toggle('is-first', first); // the lines and bars draw in once, not on every refresh
      if (d.trend) wireTrend(body, d.trend);
      $('[data-list]', body).onchange = (e) => { const l = d.lists[e.target.value]; pref.set(LIST, l.label); body.classList.add('is-first'); $('[data-bars]', body).innerHTML = bars(l); };
    }
    async function load() {
      const mine = ++seq; const key = `${tab} ${days}`; const had = kept.get(key);
      if (had) draw(had, false);
      host.setAttribute('aria-busy', 'true');
      try {
        const d = (await api('GET', `insights?tab=${tab}&days=${days}`)).data;
        if (mine !== seq || !host.isConnected) return;
        kept.set(key, d);
        if (!had || JSON.stringify(had) !== JSON.stringify(d)) draw(d, !had);
      } catch (err) {
        if (mine !== seq || !host.isConnected) return;
        body.innerHTML = `<div class="chart-fail"><span>${h(friendly(err.message))}</span><button class="btn btn-sm" data-again>Try again</button></div>`;
        $('[data-again]', body).onclick = load;
      }
      host.removeAttribute('aria-busy');
    }
    $('[data-days]', host).onchange = (e) => { days = Number(e.target.value); pref.set('medico_numbers_days', days); load(); };
    if (fold) $('[data-toggle]', host).onclick = (e) => {
      const on = body.hidden; body.hidden = !on; $('[data-when]', host).hidden = !on;
      e.currentTarget.setAttribute('aria-expanded', String(on)); pref.set(OPEN, on ? 'yes' : 'no');
      if (on) load();
    };
    if (open) load();
  }

  /** Puts the panel above a tab's list. Called as soon as the tab has drawn its frame, so nothing jumps when the list arrives. */
  function attach(el, view, rest) {
    if (!TABS.includes(view) || (view === 'rentals' && ['equipment', 'calendar'].includes(rest[0])) || rest[0] === 'partial') return;
    const before = $(':scope > .tabs', el) || $(':scope > [data-list]', el) || $(':scope > [data-body]', el);
    if (!before) return;
    const host = document.createElement('section');
    before.before(host);
    mount(host, view);
  }

  window.Admin.views.visitors = async (el) => {
    setHeader('Visitors');
    el.innerHTML = '<p class="page-lead">What people do on your website, as daily totals. Nobody is identified and no cookies are used. Phones and computers that have opened this admin are not counted. A visit is one browser tab, from opening the website to closing it.</p><section></section>';
    mount($(':scope > section', el), 'visitors', { fold: false });
  };
  window.AdminInsights = { attach, bars, funnel };
})();
