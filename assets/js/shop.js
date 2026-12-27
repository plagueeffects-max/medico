// Medico products page: filters, search, sort, layout toggle, saved items.
// Counts and filter options come from ProductsDB (server data), so admin edits show up here.
(async () => {
  const products = await ProductsDB.load();
  const params = new URLSearchParams(window.location.search);
  const state = {
    category: ProductsDB.getCategories().find((c) => c === params.get('category') || `/shop/${ProductsDB.categorySlug(c)}` === window.location.pathname) || 'All',
    search: (params.get('q') || '').trim().toLowerCase(),
    availability: [],
    brands: [],
    sort: 'featured',
  };
  // The address says the category and nothing else; a search stays in the search box
  const cleanAddress = () => window.history.replaceState(null, '', state.category === 'All' ? '/shop' : `/shop/${ProductsDB.categorySlug(state.category)}`);
  cleanAddress();
  let saved = new Set();
  try { saved = new Set(JSON.parse(localStorage.getItem('medico_favs') || '[]')); } catch { /* private mode */ }

  const $ = (id) => document.getElementById(id);
  const grid = $('product-grid');
  const searchInput = $('equipment-search');
  const categoryList = $('category-list');
  const resultCount = $('result-count');
  const filters = $('filters');
  const filtersToggle = $('filters-toggle');

  const esc = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (id) => `<svg class="icon"><use href="/assets/icons.svg#${id}"/></svg>`;
  const countBy = (key) => products.reduce((m, p) => (p[key] ? m.set(p[key], (m.get(p[key]) || 0) + 1) : m), new Map());

  /* ---------- Sidebar ---------- */
  function renderCategories() {
    const counts = countBy('category');
    const cats = ['All', ...ProductsDB.getCategories().filter((c) => counts.has(c))];
    categoryList.innerHTML = cats.map((c) => `
      <li><button type="button" class="category-btn${state.category === c ? ' is-active' : ''}" data-cat="${esc(c)}" aria-pressed="${state.category === c}">
        <span>${c === 'All' ? 'All products' : esc(c)}</span><span class="count">${c === 'All' ? products.length : counts.get(c)}</span>
      </button></li>`).join('');
  }
  function renderChecks(listId, name, key) {
    const counts = countBy(key);
    $(listId).closest('.filter-block').hidden = counts.size < 2; // one choice filters nothing
    $(listId).innerHTML = [...counts.keys()].sort().map((v) => `
      <li><label class="check-row"><input type="checkbox" name="${name}" value="${esc(v)}"><span>${esc(v)}</span><span class="count">${counts.get(v)}</span></label></li>`).join('');
  }

  categoryList.addEventListener('click', (e) => {
    const btn = e.target.closest('.category-btn');
    if (!btn) return;
    state.category = btn.dataset.cat;
    cleanAddress();
    renderCategories();
    apply();
  });
  document.addEventListener('change', (e) => {
    if (e.target.name === 'availability' || e.target.name === 'brand') {
      const picked = (name) => [...document.querySelectorAll(`input[name="${name}"]:checked`)].map((el) => el.value);
      state.availability = picked('availability');
      state.brands = picked('brand');
      apply();
    }
  });
  searchInput.value = params.get('q') || '';
  searchInput.addEventListener('input', () => { state.search = searchInput.value.trim().toLowerCase(); apply(); });
  $('sort-select').addEventListener('change', (e) => { state.sort = e.target.value; apply(); });
  $('reset-filters').addEventListener('click', () => {
    Object.assign(state, { category: 'All', search: '', availability: [], brands: [], sort: 'featured' });
    cleanAddress();
    searchInput.value = '';
    $('sort-select').value = 'featured';
    document.querySelectorAll('.check-row input').forEach((cb) => { cb.checked = false; });
    renderCategories();
    apply();
  });

  /* ---------- Layout toggle ---------- */
  const setLayout = (list) => {
    grid.classList.toggle('is-list', list);
    $('grid-view').classList.toggle('is-active', !list);
    $('list-view').classList.toggle('is-active', list);
    $('grid-view').setAttribute('aria-pressed', String(!list));
    $('list-view').setAttribute('aria-pressed', String(list));
  };
  $('grid-view').addEventListener('click', () => setLayout(false));
  $('list-view').addEventListener('click', () => setLayout(true));

  /* ---------- Mobile filter sheet ---------- */
  const setSheet = (open) => {
    filters.classList.toggle('is-open', open);
    document.documentElement.classList.toggle('sheet-open', open);
    filtersToggle.setAttribute('aria-expanded', String(open));
  };
  filtersToggle.addEventListener('click', () => setSheet(true));
  $('filters-done').addEventListener('click', () => setSheet(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setSheet(false); });
  document.addEventListener('click', (e) => {
    if (filters.classList.contains('is-open') && !filters.contains(e.target) && !filtersToggle.contains(e.target)) setSheet(false);
  });

  /* ---------- Results ---------- */
  function filtered() {
    let list = products.filter((p) =>
      (state.category === 'All' || p.category === state.category) &&
      (!state.availability.length || state.availability.includes(p.stock)) &&
      (!state.brands.length || state.brands.includes(p.brand)) &&
      (!state.search || [p.title, p.category, p.brand, p.description].some((f) => f && f.toLowerCase().includes(state.search))));
    if (state.sort === 'name-asc') list = [...list].sort((a, b) => a.title.localeCompare(b.title));
    if (state.sort === 'name-desc') list = [...list].sort((a, b) => b.title.localeCompare(a.title));
    return [...list.filter((p) => p.stock !== 'Out of Stock'), ...list.filter((p) => p.stock === 'Out of Stock')]; // sold out goes last in every order
  }

  /** Price and Add to cart. The server decides (p.orderable, p.rentable); everything else just opens the product. */
  function foot(p) {
    if (p.orderable && window.MedicoCart) {
      const price = Number(p.price) > 0 ? `<span class="item-price">₹${Number(p.price).toLocaleString('en-IN')}</span>` : '<span class="item-price is-open">Price on request</span>';
      return `${price}<button type="button" class="btn btn-dark btn-sm card-act" data-add="${esc(p.id)}" aria-label="Add ${esc(p.title)} to cart">Add to cart</button>`;
    }
    if (p.rentable) {
      return `<a class="btn btn-outline btn-sm card-act" href="/rental/${encodeURIComponent(p.id)}" aria-label="Rent ${esc(p.title)}">Rent it</a>`;
    }
    return `<span class="item-link">View details${icon('i-arrow')}</span>`;
  }

  const live = document.createElement('p');
  live.className = 'visually-hidden';
  live.setAttribute('role', 'status');
  document.body.append(live);

  function card(p, i) {
    const onRequest = p.stock && p.stock !== 'In Stock';
    const isSaved = saved.has(p.id);
    const href = ProductsDB.url(p);
    return `
      <article class="item-card" style="--i:${i}">
        <button type="button" class="fav-btn${isSaved ? ' is-saved' : ''}" data-fav="${esc(p.id)}" aria-pressed="${isSaved}" aria-label="Save ${esc(p.title)}">${icon('i-heart')}</button>
        <a href="${href}" class="item-media" tabindex="-1" aria-hidden="true">
          <img src="${esc(p.mainImage || '/images/products/oxygen.webp')}" alt="" loading="lazy">
        </a>
        <div class="item-body">
          <p class="item-meta">${p.brand ? `<span>${esc(p.brand)}</span>` : ''}${p.stock === 'Out of Stock' ? '<span class="item-stock is-out">Out of stock</span>' : onRequest ? '' : `<span class="item-stock">${icon('i-check')}In stock</span>`}</p>
          <h3><a href="${href}">${esc(p.title)}</a></h3>
          <p>${esc(p.description)}</p>
          <div class="item-foot">${foot(p, href)}</div>
        </div>
      </article>`;
  }

  let firstRender = true;
  function apply() {
    const list = filtered();
    resultCount.textContent = `${list.length} ${list.length === 1 ? 'product' : 'products'}`;
    if (ProductsDB.failed) {
      resultCount.textContent = '';
      grid.innerHTML = `
        <div class="empty-state" role="alert">
          ${icon('i-clock')}
          <h3>The products did not load</h3>
          <p>Check your connection and try again. You can also call or WhatsApp us and we will help you directly.</p>
          <button type="button" class="btn btn-dark btn-sm" data-reload>Try again</button>
        </div>`;
      return;
    }
    clearTimeout(apply.t);
    if (!list.length) {
      // Once they stop typing: what they wanted and we do not list at all
      if (state.search && !products.some((p) => [p.title, p.category, p.brand, p.description].some((f) => f && f.toLowerCase().includes(state.search)))) apply.t = setTimeout(() => window.MedicoHit?.('nofind', state.search), 1500);
      grid.innerHTML = `
        <div class="empty-state">
          ${icon('i-search')}
          <h3>No equipment matches</h3>
          <p>Try a different search or clear the filters. Our team can also source equipment not listed here.</p>
          <button type="button" class="btn btn-dark btn-sm" data-reset>Reset filters</button>
        </div>`;
      return;
    }
    grid.innerHTML = list.map(card).join('');
    if (firstRender) {
      firstRender = false; // no entrance motion: 70 products must be there to look at at once
    } else {
      grid.querySelectorAll('.item-card').forEach((el) => el.classList.add('is-entering'));
      window.siteMotion.refresh();
    }
  }

  grid.addEventListener('click', (e) => {
    if (e.target.closest('[data-reload]')) { location.reload(); return; }
    if (e.target.closest('[data-reset]')) { $('reset-filters').click(); return; }
    const add = e.target.closest('[data-add]');
    if (add) {
      const r = window.MedicoCart.add(add.dataset.add, 1);
      const title = (products.find((x) => x.id === add.dataset.add) || {}).title || 'Item';
      live.textContent = r.ok ? `${title} added to your cart.` : 'Your cart is full. Remove something from it first.';
      add.textContent = r.ok ? 'Added' : 'Cart full';
      clearTimeout(add._t);
      add._t = setTimeout(() => { add.textContent = 'Add to cart'; }, 1600);
      return;
    }
    const fav = e.target.closest('[data-fav]');
    if (!fav) return;
    const id = fav.dataset.fav;
    if (saved.has(id)) saved.delete(id); else saved.add(id);
    fav.classList.toggle('is-saved', saved.has(id));
    fav.setAttribute('aria-pressed', String(saved.has(id)));
    try { localStorage.setItem('medico_favs', JSON.stringify([...saved])); } catch { /* private mode */ }
  });

  renderCategories();
  renderChecks('availability-list', 'availability', 'stock');
  renderChecks('brand-list', 'brand', 'brand');
  apply();
})();
