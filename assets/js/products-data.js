// Product data for the Medico catalogue.
// Products come from the server (inline on the page, or /api/products).

// The old localStorage copy of the catalogue is no longer used; free the space.
try { localStorage.removeItem('medico_products_v5'); } catch (e) { /* private mode */ }

const ProductsDB = {
    _promise: null,
    /** True when the catalogue could not be loaded, so pages can say so instead of looking empty. */
    failed: false,

    /** All visible products. Resolves to an empty list, with `failed` set, if the API fails. */
    load: function() {
        if (this._promise) return this._promise;
        const root = (u) => (!u || /^(https?:|data:|\/)/i.test(u) ? u : '/' + u);
        const norm = (p) => ({ ...p, mainImage: root(p.mainImage), galleryImages: (p.galleryImages || []).map(root) });
        this._promise = (async () => {
            try {
                // Server-rendered pages carry the catalogue inline (crawlers cannot fetch /api/)
                const ssr = document.getElementById('ssr-products');
                if (ssr) {
                    const data = JSON.parse(ssr.textContent);
                    if (Array.isArray(data.products) && data.products.length) return data.products.map(norm);
                }
            } catch (e) { /* fall through to the API */ }
            try {
                const res = await fetch('/api/products', { headers: { Accept: 'application/json' } });
                const json = await res.json();
                if (json.success && Array.isArray(json.products)) return json.products.map(norm);
            } catch (e) { /* offline or API down */ }
            this.failed = true;
            return [];
        })();
        return this._promise;
    },

    /** Canonical product URL. */
    url: function(p) {
        return '/product/' + encodeURIComponent(p.id);
    },

    /** /shop/sleep-niv. Same rule as catSlug in api/_lib/text.js. */
    categorySlug: (c) => String(c || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),

    getCategories: function() {
        return [
            'Oxygen Therapy',
            'Anaesthesia',
            'Diagnostics & Monitoring',
            'Emergency & Resuscitation',
            'Critical Care',
            'Sleep & NIV',
            'Surgical Equipment'
        ];
    }
};
