// app.js — Основная логика витрины «Apple и точка»
// classic script: CONFIG, Store, SmartSearch, Compare, TradeIn берутся из
// глобальной области (соответствующие файлы подключаются раньше в HTML).

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const fmt = (n) => new Intl.NumberFormat("ru-RU").format(n);

// Пустой набор фильтров. Раньше этот объект был выписан в четырёх местах
// (инициализация, разбор адреса, навигация, кнопка «Сбросить») — при добавлении
// нового фильтра одно из мест всегда забывалось, и фильтр «залипал» при
// переходе между разделами.
function blankFilters() {
  return { series: "", storage: "", watchSize: "", color: "", simSlots: [], simEsim: false, condition: "" };
}

const state = {
  all: [],
  categories: [],
  currency: CONFIG.currency,
  // Иерархический каталог: 1 — категории, 2 — серии/модели, 3 — модификации
  level: 1,
  category: "",   // выбранная категория (L2/L3)
  series: "",     // выбранная серия (L3)
  // simSlots — набор выбранных чекбоксов «1 слот»/«2 слота» (может быть несколько
  // сразу, т.к. это независимые чекбоксы, а не один select); simEsim — чекбокс
  // «Есть поддержка eSIM». Оба фильтра ортогональны и сочетаются по И (AND).
  filters: blankFilters(),
  sort: "new",    // new | cheap | expensive
  favOnly: false,
  searchIndex: null,
};

// ------------------------------------------------------------------
// Загрузка каталога: приоритет — Worker/KV (реальное время), fallback — локальный JSON
// ------------------------------------------------------------------
// Снимок каталога между визитами (localStorage, см. CatalogCache в storage.js):
// мгновенный повторный рендер с последними известными ценами.
function readCatalogCache() {
  return window.CatalogCache ? window.CatalogCache.read(window.__CATALOG__) : null;
}
function writeCatalogCache(data) {
  if (window.CatalogCache) window.CatalogCache.write(data);
}

// Универсальный антидребезг
function debounce(fn, ms) {
  let t;
  return function (...a) { clearTimeout(t); t = setTimeout(() => fn.apply(this, a), ms); };
}

// Применяет данные каталога к состоянию (индекс поиска, обложки, чистка избранного).
function applyCatalog(data) {
  // Скрытые позиции (hidden: true) убираем СРАЗУ на входе, а не в каждом месте
  // отдельно: иначе товар неизбежно где-нибудь протечёт — в поиске, в похожих,
  // в конфигураторе цвета или в счётчиках фильтров. Из products.js они при этом
  // не удаляются, цены у них продолжают обновляться, и вернуть товар в продажу
  // можно одним снятием флага в CRM.
  state.all = (data.products || []).filter((p) => !p.hidden);
  // Подпись СЫРЫХ данных — до нормализации SIM ниже (она меняет объекты на
  // месте). По ней фоновое обновление решает, изменилось ли что-то на самом
  // деле. Раньше сравнивались сырые данные с уже нормализованными — они не
  // совпадали никогда, и каталог перерисовывался при каждом открытии: картинки
  // мигали, а страница прыгала.
  state.rawSig = JSON.stringify(state.all);
  // Канонизируем тип SIM в самих данных — чтобы конфигуратор/SKU/заявка использовали
  // единые значения и не появлялись дубли «2 eSIM / 2 eSIM».
  for (const p of state.all) { if (p && "sim" in p) p.sim = normSim(p.sim) || "—"; }
  state.categories = data.categories || [];
  state.covers = (data.meta && data.meta.covers) || {};
  if (data.meta && data.meta.currency) state.currency = data.meta.currency;
  state.searchIndex = SmartSearch.build(state.all);
  buildIndexes(); // Map-индексы для O(1) выборок по категории/серии
  Store.pruneMissing(state.all.map((p) => p.id));
}

// Map-индексы: категория → товары, "категория||серия" → товары. Строим один раз
// при загрузке данных, чтобы не перебирать весь массив на каждый рендер.
function buildIndexes() {
  const byCat = new Map();
  const bySeries = new Map();
  for (const p of state.all) {
    // catOf: б/у и витринные уходят в отдельный раздел каталога, хотя в самом
    // товаре категория остаётся прежней (её ждут фиды и характеристики).
    const cat = window.catOf ? window.catOf(p) : p.category;
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(p);
    const sk = cat + "||" + p.series;
    if (!bySeries.has(sk)) bySeries.set(sk, []);
    bySeries.get(sk).push(p);
  }
  state.byCategory = byCat;
  state.bySeries = bySeries;
}

// Категории для первого уровня каталога: те, что заданы в CRM, плюс
// виртуальный раздел «Б/у и витрина» — но только если такие позиции есть.
function catalogCategories() {
  const list = (state.categories || []).filter((c) => (state.byCategory && state.byCategory.get(c.key) || []).length);
  const uc = window.USED_CATEGORY;
  if (uc && state.byCategory && (state.byCategory.get(uc.key) || []).length) list.push(uc);
  return list;
}

// ------------------------------------------------------------------
// Иерархический каталог: L1 категории → L2 серии → L3 модификации
// ------------------------------------------------------------------
function categoryPool() {
  if (!state.category) return state.all;
  return (state.byCategory && state.byCategory.get(state.category)) || [];
}
function uniq(pool, field) {
  return Array.from(new Set(pool.map((p) => p[field]).filter((v) => v && v !== "—")));
}
function storageRank(s) {
  const m = String(s).match(/([\d.]+)\s*(ТБ|GB|ГБ|TB)/i);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (/Т|T/i.test(m[2])) n *= 1024;
  return n;
}
function uniqStorages(pool) {
  return uniq(pool, "storage").sort((a, b) => storageRank(a) - storageRank(b));
}
function uniqWatchSizes(pool) {
  return Array.from(new Set(pool.map((p) => p.watchSize).filter(Boolean)))
    .sort((a, b) => parseInt(a) - parseInt(b));
}

// Серии категории — строго хронологически (новые сверху)
function seriesOfCategory(cat) {
  const map = new Map();
  const pool = (state.byCategory && state.byCategory.get(cat)) || [];
  pool.forEach((p) => {
    if (!map.has(p.series)) map.set(p.series, { series: p.series, order: p.seriesOrder || 0, items: [] });
    map.get(p.series).items.push(p);
  });
  return [...map.values()].sort((a, b) => b.order - a.order);
}

function applyFilters(list) {
  const f = state.filters;
  if (f.series) list = list.filter((p) => p.series === f.series);
  if (f.storage) list = list.filter((p) => p.storage === f.storage);
  if (f.watchSize) list = list.filter((p) => p.watchSize === f.watchSize);
  if (f.color) list = list.filter((p) => p.color === f.color);
  // SIM: два независимых фильтра, сочетаются по И — можно искать, например,
  // «2 слота» + «Есть поддержка eSIM» (региональные версии Samsung .../DS).
  if (f.simSlots && f.simSlots.length) {
    list = list.filter((p) => f.simSlots.includes(simInfo(p.sim).slots));
  }
  if (f.simEsim) {
    list = list.filter((p) => simInfo(p.sim).esim);
  }
  // Состояние: «new» означает «без поля condition», а не condition === "new".
  if (f.condition === "new") list = list.filter((p) => !p.condition);
  else if (f.condition) list = list.filter((p) => p.condition === f.condition);
  if (state.favOnly) {
    const favs = Store.getFavorites();
    list = list.filter((p) => favs.includes(p.id));
  }
  return list;
}
function sortList(list) {
  const arr = list.slice();
  if (state.sort === "cheap") arr.sort((a, b) => a.priceCash - b.priceCash);
  else if (state.sort === "expensive") arr.sort((a, b) => b.priceCash - a.priceCash);
  else arr.sort((a, b) => (b.seriesOrder || 0) - (a.seriesOrder || 0) || a.priceCash - b.priceCash);
  return arr;
}

// ---------- Роутер каталога (hash) ----------
function parseHash() {
  const h = new URLSearchParams((location.hash || "").replace(/^#/, ""));
  const cat = h.get("cat") || "";
  const series = h.get("series") || "";
  if (!cat) { state.level = 1; state.category = ""; state.series = ""; }
  else if (!series) { state.level = 2; state.category = cat; state.series = ""; }
  else { state.level = 3; state.category = cat; state.series = series; }
  state.filters = blankFilters();
}
function navigate({ level, category, series }) {
  state.level = level;
  state.category = category || "";
  state.series = series || "";
  state.filters = blankFilters();
  const parts = [];
  if (state.category) parts.push("cat=" + encodeURIComponent(state.category));
  if (state.series) parts.push("series=" + encodeURIComponent(state.series));
  const target = parts.length ? "#" + parts.join("&") : "#catalog";
  history.pushState(null, "", target);
  renderCatalog();
  $("#catalog")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---------- Хлебные крошки ----------
function renderBreadcrumb() {
  const el = $("#breadcrumb");
  if (!el) return;
  const c = [`<button class="hover:text-ink transition ${state.level === 1 ? "text-ink font-semibold" : ""}" data-nav-home>Каталог</button>`];
  if (state.level >= 2) c.push(`<span>/</span>`, `<button class="hover:text-ink transition ${state.level === 2 ? "text-ink font-semibold" : ""}" data-nav-cat>${esc(state.category)}</button>`);
  if (state.level >= 3) c.push(`<span>/</span>`, `<span class="text-ink font-semibold">${esc(state.series)}</span>`);
  el.innerHTML = `<nav class="crumbs flex items-center gap-2 text-sm text-ink-mute flex-wrap">${c.join("")}</nav>`;
  $("[data-nav-home]", el)?.addEventListener("click", () => navigate({ level: 1 }));
  $("[data-nav-cat]", el)?.addEventListener("click", () => navigate({ level: 2, category: state.category }));
}

// ---------- Диспетчер ----------
function renderCatalog() {
  renderBreadcrumb();
  const filters = $("#filters");
  if (state.level === 1) {
    filters?.classList.add("hidden");
    renderCategoryTiles();
  } else {
    filters?.classList.remove("hidden");
    renderFilters();
    if (state.level === 2) renderSeriesTiles();
    else renderModifications();
  }
}
// renderProducts — совместимость: перерисовать текущий уровень
function renderProducts() { renderCatalog(); }

// L1 — плашки категорий
function renderCategoryTiles() {
  const grid = $("#grid");
  if (!grid) return;
  $("#grid-empty")?.classList.add("hidden");
  grid.className = "grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 sm:gap-5";
  const cats = catalogCategories();
  const count = (key) => ((state.byCategory && state.byCategory.get(key)) || []).length;
  grid.innerHTML = cats
    .map(
      (c) => `
    <button class="cat-tile" data-cat-tile="${esc(c.key)}" style="--accent:${c.accent || "#0582F6"}">
      <div class="${c.image ? "grid place-items-center aspect-square rounded-2xl media-plate overflow-hidden" : "cat-tile-art"}" data-glyph="${esc(c.glyph || "accessory")}" data-glyph-size="120">${c.image ? `<img src="${esc(c.image)}" data-src="${esc(c.image)}" alt="${esc(c.title)}" width="400" height="400" class="cat-img h-full w-full object-contain p-4 sm:p-6" loading="lazy" decoding="async" onerror="imgRetry(this)">` : deviceGlyph({ category: c.glyph || "accessory", colorHex: "#ffffff" }, 120)}</div>
      <div class="mt-3 flex items-end justify-between gap-2">
        <span class="font-semibold text-base sm:text-lg leading-tight">${c.title}</span>
        <span class="text-xs text-ink-mute whitespace-nowrap">${count(c.key)}</span>
      </div>
    </button>`
    )
    .join("");
  if ($("#result-count")) $("#result-count").textContent = `${cats.length} категорий`;
  $$("[data-cat-tile]", grid).forEach((b) => b.addEventListener("click", () => navigate({ level: 2, category: b.dataset.catTile })));
}

// L2 — серии/модели категории
function renderSeriesTiles() {
  const grid = $("#grid");
  if (!grid) return;
  grid.className = "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5";
  const accent = state.categories.find((c) => c.key === state.category)?.accent || "#0582F6";
  let series = seriesOfCategory(state.category)
    .map((s) => ({ ...s, filtered: applyFilters(s.items), from: Math.min(...applyFilters(s.items).filter(hasPrice).map((p) => p.priceCash)) }))
    .filter((s) => s.filtered.length);
  // Сортировка серий (работает на 2-м уровне)
  if (state.sort === "cheap") series.sort((a, b) => a.from - b.from);
  else if (state.sort === "expensive") series.sort((a, b) => b.from - a.from);
  else series.sort((a, b) => b.order - a.order); // новые
  if (!series.length) {
    grid.innerHTML = "";
    $("#grid-empty")?.classList.remove("hidden");
    if ($("#result-count")) $("#result-count").textContent = "0 моделей";
    return;
  }
  $("#grid-empty")?.classList.add("hidden");
  if ($("#result-count")) $("#result-count").textContent = plural(series.length, "модель", "модели", "моделей");
  grid.innerHTML = series
    .map((s, i) => {
      const inStock = s.filtered.some((p) => p.status === "in_stock");
      const rep = pickRep(s.filtered);
      const from = s.from;
      return `
    <button class="card text-left" data-series-tile="${esc(s.series)}">
      <div class="${(Array.isArray(rep.images) && rep.images.length) ? "media-plate" : "series-art"} h-40 rounded-2xl overflow-hidden grid place-items-center" style="--accent:${accent}">${pmedia(rep, 96, i < 3)}</div>
      <div class="mt-4 flex items-start justify-between gap-2">
        <div>
          <h2 class="font-semibold text-lg leading-tight">${esc(s.series)}</h2>
          <p class="text-sm text-ink-mute mt-0.5">${plural(s.filtered.length, "товар", "товара", "товаров")}</p>
        </div>
        ${inStock
          ? (CONFIG.showStock ? `<span class="chip chip-green shrink-0"><span class="w-1.5 h-1.5 rounded-full bg-apple-green"></span>В наличии</span>` : "")
          : (CONFIG.showStock ? `<span class="chip chip-amber shrink-0">Под заказ</span>` : "")}
      </div>
      <div class="mt-3 text-sm">${Number.isFinite(from) ? `<span class="text-ink-mute">от</span> <span class="font-semibold text-base">${fmt(from)} ${state.currency}</span>` : `<span class="font-semibold text-base">${PRICE_ON_REQUEST}</span>`}</div>
    </button>`;
    })
    .join("");
  $$("[data-series-tile]", grid).forEach((b) => b.addEventListener("click", () => navigate({ level: 3, category: state.category, series: b.dataset.seriesTile })));
}

// L3 — модификации серии (карточка на каждый цвет)
function renderModifications() {
  const grid = $("#grid");
  if (!grid) return;
  grid.className = "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5";
  let list = sortList(applyFilters(state.all.filter((p) => p.series === state.series && (window.catOf ? window.catOf(p) : p.category) === state.category)));
  const byColor = new Map();
  // Группировка по названию цвета, а не по оттенку: у одного «White» в разных
  // позициях может быть записан чуть разный colorHex, и карточка раздваивалась.
  list.forEach((p) => { const k = p.color || p.colorHex; if (!byColor.has(k)) byColor.set(k, []); byColor.get(k).push(p); });
  const cards = [...byColor.values()].map((vs) => ({ rep: pickRep(vs), variants: vs }));
  if (!cards.length) {
    grid.innerHTML = "";
    $("#grid-empty")?.classList.remove("hidden");
    if ($("#result-count")) $("#result-count").textContent = "0 товаров";
    return;
  }
  $("#grid-empty")?.classList.add("hidden");
  if ($("#result-count")) $("#result-count").textContent = plural(list.length, "вариант", "варианта", "вариантов");
  state.modelVariants = {};
  cards.forEach((c) => (state.modelVariants[c.rep.name] = c.variants));
  grid.innerHTML = cards.map((c, i) => productCard(c.rep, c.variants, i < 3)).join("");
  $$("article[data-id]", grid).forEach(wireCard);
}

// ---------- Контекстные фильтры + сортировка ----------
function renderFilters() {
  const wrap = $("#filters");
  if (!wrap) return;
  const pool = categoryPool();
  // Контекст: если выбрана модель (Поколение) — цвет/память/SIM показываем только
  // те, что реально есть у этой модели (иначе список цветов был бы «глобальным»).
  const ctxPool = state.filters.series ? pool.filter((p) => p.series === state.filters.series) : pool;
  const isWatch = state.category === "Смарт-часы";
  const defs = [
    { key: "series", label: "Поколение", values: seriesOfCategory(state.category).map((s) => s.series) },
    !isWatch && { key: "storage", label: "Память", values: uniqStorages(ctxPool) },
    isWatch && { key: "watchSize", label: "Размер корпуса", values: uniqWatchSizes(ctxPool) },
    { key: "color", label: "Цвет", values: uniq(ctxPool, "color") },
  ].filter(Boolean).filter((d) => d.values.length);

  const chev = `<svg class="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-ink-mute" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5.5 7.5l4.5 4.5 4.5-4.5" stroke-linecap="round"/></svg>`;
  const select = (key, label, values) => `<label class="relative">
      <select class="field appearance-none pr-9 text-sm py-2.5" data-filter="${key}" aria-label="${esc(label)}">
        <option value="">${label}: все</option>
        ${values.map((o) => `<option value="${esc(o)}" ${state.filters[key] === o ? "selected" : ""}>${esc(o)}</option>`).join("")}
      </select>${chev}</label>`;

  // ---- SIM: два независимых чекбокс-фильтра вместо одного select ----
  // «Количество физических слотов» (1 слот / 2 слота) и «Есть поддержка eSIM» —
  // ортогональные признаки, сочетаются по И. Так можно найти, например, региональные
  // версии Samsung .../DS: 2 слота + eSIM → «2x Nano-SIM + eSIM».
  const ctxSim = ctxPool.map((p) => simInfo(p.sim));
  const hasSlot1 = ctxSim.some((s) => s.slots === 1);
  const hasSlot2 = ctxSim.some((s) => s.slots === 2);
  const hasEsim = ctxSim.some((s) => s.esim);
  const simToggle = (checked, attr, text) => `
      <label class="btn-pill text-sm inline-flex items-center gap-1.5 cursor-pointer select-none ${checked ? "is-active" : ""}">
        <input type="checkbox" class="w-3.5 h-3.5 accent-brand" ${attr} ${checked ? "checked" : ""} />
        <span>${text}</span>
      </label>`;
  // ---- Состояние: показываем фильтр только когда в разделе реально есть б/у
  // или витринные позиции. В магазине, где всё новое, лишний select только
  // мешает.
  let condBlock = "";
  const condVals = [...new Set(ctxPool.map((p) => p.condition).filter(Boolean))];
  if (condVals.length) {
    const opts = [{ v: "new", t: "Новые" }]
      .concat(condVals.map((v) => ({ v, t: (window.CONDITIONS.find((c) => c.v === v) || {}).t || v })));
    condBlock = `<label class="relative">
      <select class="field appearance-none pr-9 text-sm py-2.5" data-filter="condition" aria-label="Состояние">
        <option value="">Состояние: все</option>
        ${opts.map((o) => `<option value="${esc(o.v)}" ${state.filters.condition === o.v ? "selected" : ""}>${esc(o.t)}</option>`).join("")}
      </select>${chev}</label>`;
  }

  let simBlock = "";
  if (hasSlot1 || hasSlot2 || hasEsim) {
    simBlock = `<div class="flex items-center gap-1.5 flex-wrap" data-sim-group>
      <span class="text-xs text-ink-mute mr-0.5">SIM:</span>
      ${hasSlot1 ? simToggle(state.filters.simSlots.includes(1), 'data-sim-slot="1"', "1 слот") : ""}
      ${hasSlot2 ? simToggle(state.filters.simSlots.includes(2), 'data-sim-slot="2"', "2 слота") : ""}
      ${hasEsim ? simToggle(state.filters.simEsim, "data-sim-esim", "Есть поддержка eSIM") : ""}
    </div>`;
  }

  const sortSel = `<label class="relative ml-auto">
      <select class="field appearance-none pr-9 text-sm py-2.5" data-sort aria-label="Сортировка">
        <option value="new" ${state.sort === "new" ? "selected" : ""}>Сначала новые</option>
        <option value="cheap" ${state.sort === "cheap" ? "selected" : ""}>Сначала дешевле</option>
        <option value="expensive" ${state.sort === "expensive" ? "selected" : ""}>Сначала дороже</option>
      </select>${chev}</label>`;

  wrap.innerHTML = defs.map((d) => select(d.key, d.label, d.values)).join("") + condBlock + simBlock + sortSel;

  const reset = document.createElement("button");
  reset.className = "btn-ghost text-sm";
  reset.textContent = "Сбросить";
  reset.addEventListener("click", () => {
    state.filters = blankFilters();
    state.favOnly = false;
    syncFavToggle();
    renderCatalog();
  });
  wrap.appendChild(reset);

  const rerenderGrid = () => (state.level === 2 ? renderSeriesTiles() : renderModifications());
  $$("[data-filter]", wrap).forEach((sel) =>
    sel.addEventListener("change", () => {
      state.filters[sel.dataset.filter] = sel.value;
      if (sel.dataset.filter === "series") {
        // Смена модели меняет доступные цвета/память/SIM — сбрасываем зависимые
        // фильтры и перерисовываем панель, чтобы не осталось «чужих» значений.
        state.filters.color = "";
        state.filters.storage = "";
        state.filters.watchSize = "";
        state.filters.simSlots = [];
        state.filters.simEsim = false;
        renderFilters();
      }
      rerenderGrid();
    })
  );
  $$("[data-sim-slot]", wrap).forEach((cb) =>
    cb.addEventListener("change", () => {
      const n = parseInt(cb.dataset.simSlot, 10);
      const set = new Set(state.filters.simSlots);
      if (cb.checked) set.add(n); else set.delete(n);
      state.filters.simSlots = [...set];
      cb.closest("label")?.classList.toggle("is-active", cb.checked);
      rerenderGrid();
    })
  );
  $("[data-sim-esim]", wrap)?.addEventListener("change", (e) => {
    state.filters.simEsim = e.target.checked;
    e.target.closest("label")?.classList.toggle("is-active", e.target.checked);
    rerenderGrid();
  });
  $("[data-sort]", wrap)?.addEventListener("change", (e) => { state.sort = e.target.value; rerenderGrid(); });
}


function statusBadge(status) {
  // Наличие на сайте не показываем (CONFIG.showStock, с 0.70.0).
  if (!CONFIG.showStock) return "";
  return status === "in_stock"
    ? `<span class="chip chip-green"><span class="w-1.5 h-1.5 rounded-full bg-apple-green"></span>В наличии</span>`
    : `<span class="chip chip-amber"><span class="w-1.5 h-1.5 rounded-full bg-apple-amber"></span>Под заказ 1 день</span>`;
}

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function productLink(p) {
  // На боевом (http/https) — чистый пререндер-URL /p/<id>/ (SEO + красивый адрес).
  // Локально (file://) чистые URL не резолвятся — используем product.html?id=.
  const id = encodeURIComponent(p.id);
  if (typeof location !== "undefined" && location.protocol === "file:") {
    return `product.html?id=${id}`;
  }
  return `/p/${id}/`;
}

// Канонизация типа SIM: схлопывает пробелы/синонимы, чтобы в конфигураторе не было
// дублей вроде «2 eSIM / 2 eSIM». Итоговые категории: «SIM + eSIM» / «SIM» / «eSIM» /
// «2 eSIM» / «2 SIM» / «2 SIM + eSIM» (см. подробный комментарий в config.js —
// функция здесь держится идентичной, т.к. app.js подключается после config.js и
// переопределяет window.normSim/window.simInfo своей копией).
function normSim(s) {
  if (s == null) return "";
  const v = String(s).replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const low = v.toLowerCase();
  if (low === "" || low === "—" || low === "-" || low === "нет") return "";
  // 2 физических слота (Nano-SIM) + eSIM — проверяем ПЕРВЫМ (иначе совпало бы как
  // «SIM + eSIM» одиночный, или как «2 eSIM» — два eSIM без физических слотов).
  if (/2\s*x?\s*(nano-?sim|physical\s*sim|sim)s?\s*\+\s*e-?sim|dual\s*sim\s*\+\s*e-?sim/.test(low)) return "2 SIM + eSIM";
  // 2 eSIM (без физических слотов вообще)
  if (/2\s*e-?sim|dual\s*e-?sim|двойн\w*\s*e-?sim/.test(low)) return "2 eSIM";
  // 1 физический слот + eSIM
  if (/(physical|nano|sim)\s*\+\s*e-?sim|sim\s*\+\s*e-?sim/.test(low)) return "SIM + eSIM";
  // 2 физических слота без eSIM (обычный Dual-SIM)
  if (/2\s*x?\s*(nano-?sim|physical\s*sim|sim)s?\b|dual\s*sim/.test(low)) return "2 SIM";
  if (/^e-?sim$/.test(low)) return "eSIM";
  if (/physical\s*sim|nano-?sim|^sim$/.test(low)) return "SIM";
  return v;
}
if (typeof window !== "undefined") window.normSim = normSim;

// Разбор канонической метки SIM на два независимых признака — количество физических
// слотов и поддержку eSIM. Используется фильтрами каталога (два чекбокса вместо
// одного select) и конфигуратором товара.
function simInfo(s) {
  const v = normSim(s);
  switch (v) {
    case "SIM": return { slots: 1, esim: false };
    case "eSIM": return { slots: 0, esim: true };
    case "SIM + eSIM": return { slots: 1, esim: true };
    case "2 eSIM": return { slots: 0, esim: true };
    case "2 SIM": return { slots: 2, esim: false };
    case "2 SIM + eSIM": return { slots: 2, esim: true };
    default: return { slots: 0, esim: false };
  }
}
if (typeof window !== "undefined") window.simInfo = simInfo;

// ------------------------------------------------------------------
// Утилиты UX: scroll-lock, маска телефона, скелетоны
// ------------------------------------------------------------------
let _scrollLocks = 0;
function scrollLock(on) {
  if (on) {
    _scrollLocks++;
    document.body.classList.add("overflow-hidden");
  } else {
    _scrollLocks = Math.max(0, _scrollLocks - 1);
    if (_scrollLocks === 0) document.body.classList.remove("overflow-hidden");
  }
}

// Маска телефона +7 (XXX) XXX-XX-XX
function formatPhone(value) {
  let d = String(value).replace(/\D/g, "");
  if (d.startsWith("8")) d = "7" + d.slice(1);
  if (d && !d.startsWith("7")) d = "7" + d;
  d = d.slice(0, 11);
  const p = d.slice(1);
  let out = "+7";
  if (p.length) out += " (" + p.slice(0, 3);
  if (p.length >= 3) out += ") " + p.slice(3, 6);
  if (p.length >= 6) out += "-" + p.slice(6, 8);
  if (p.length >= 8) out += "-" + p.slice(8, 10);
  return out;
}
function phoneComplete(v) {
  return String(v).replace(/\D/g, "").length === 11;
}
function attachPhoneMask(input) {
  if (!input) return;
  input.setAttribute("inputmode", "tel");
  input.placeholder = "+7 (___) ___-__-__";
  input.addEventListener("input", () => { input.value = formatPhone(input.value); });
  input.addEventListener("focus", () => { if (!input.value) input.value = "+7 ("; });
}

// Skeleton-загрузчик карточек каталога
function renderSkeleton(n = 6) {
  const grid = $("#grid");
  if (!grid) return;
  grid.innerHTML = Array.from({ length: n })
    .map(
      () => `
    <div class="card">
      <div class="skeleton h-44 rounded-2xl"></div>
      <div class="skeleton h-5 w-2/3 rounded-lg mt-4"></div>
      <div class="skeleton h-4 w-1/2 rounded-lg mt-2"></div>
      <div class="skeleton h-6 w-1/3 rounded-lg mt-5"></div>
      <div class="skeleton h-11 w-full rounded-full mt-4"></div>
    </div>`
    )
    .join("");
}

function productFrames(p, size = 120, thumb = false, defer = false, eager = false) {
  const arr = (thumb && Array.isArray(p.thumbs) && p.thumbs.length)
    ? p.thumbs
    : (Array.isArray(p.images) && p.images.length ? p.images : null);
  if (arr) {
    return arr.map((src, i) => {
      const full = (thumb && Array.isArray(p.images) && p.images[i]) ? p.images[i] : src;
      const fb = full !== src ? ` onerror="this.onerror=null;this.src='${esc(full)}'"` : "";
      // defer: грузим только первый кадр; остальные — по требованию (скрабер/свайп)
      const srcAttr = (defer && i > 0) ? `data-src="${esc(src)}"` : `src="${esc(src)}"`;
      // LCP: первый кадр верхних карточек грузим приоритетно и синхронно
      const prio = (eager && i === 0)
        ? `loading="eager" fetchpriority="high" decoding="sync"`
        : `loading="lazy" decoding="async"`;
      return `<img ${srcAttr} alt="${esc(p.name)}" width="400" height="400" class="max-h-[86%] max-w-[86%] object-contain" ${prio}${fb}>`;
    });
  }
  const wrap = (t) => `<div class="w-full h-full grid place-items-center" style="transform:${t}">${deviceGlyph(p, size)}</div>`;
  return [
    wrap("none"),
    wrap("rotate(-14deg) scale(.94)"),
    wrap("rotate(14deg) scale(.94)"),
    wrap("scale(1.16)"),
  ];
}

// Медиа для плиток/поиска: лёгкое превью (thumb), иначе полное фото, иначе глиф
function pmedia(p, size = 96, eager = false) {
  const src = (Array.isArray(p.thumbs) && p.thumbs[0]) || (Array.isArray(p.images) && p.images[0]);
  if (src) {
    const full = Array.isArray(p.images) && p.images[0];
    const fb = full && full !== src ? ` onerror="this.onerror=null;this.src='${esc(full)}'"` : "";
    const prio = eager ? `loading="eager" fetchpriority="high" decoding="sync"` : `loading="lazy" decoding="async"`;
    return `<img src="${esc(src)}" alt="${esc(p.name)}" class="max-h-[88%] max-w-[88%] object-contain" ${prio}${fb}>`;
  }
  return deviceGlyph(p, size);
}

function cardMedia(p, eager = false) {
  const frames = productFrames(p, 120, true, true, eager); // превью + отложенная загрузка кадров
  return `
    <div class="card-media relative block h-44 rounded-2xl overflow-hidden media-plate" data-media>
      <div class="relative h-full">
        ${frames
          .map(
            (f, i) =>
              `<div class="absolute inset-0 grid place-items-center transition-opacity duration-150 ${i === 0 ? "opacity-100" : "opacity-0"}" data-frame="${i}">${f}</div>`
          )
          .join("")}
      </div>
      ${
        frames.length > 1
          ? `<div class="absolute bottom-2 left-1/2 -translate-x-1/2 flex gap-1 opacity-0 [.card-media:hover_&]:opacity-100 transition-opacity">
              ${frames.map((_, i) => `<span class="h-1 w-5 rounded-full transition-colors ${i === 0 ? "bg-ink/60" : "bg-black/15"}" data-bar="${i}"></span>`).join("")}
            </div>`
          : ""
      }
    </div>`;
}

function colorSwatches(rep, variants) {
  const seen = new Set();
  const cols = [];
  for (const v of variants) {
    if (v.colorHex && !seen.has(v.color || v.colorHex)) { seen.add(v.color || v.colorHex); cols.push(v); }
  }
  if (cols.length < 2) return "";
  return `<div class="flex items-center gap-1.5 mt-3 relative z-10" data-swatches>
    ${cols
      .map(
        (v) =>
          `<button class="swatch ${v.id === rep.id ? "is-active" : ""}" data-swatch="${v.id}" title="${esc(v.color)}" aria-label="${esc(v.color)}" style="--sw:${v.colorHex}"></button>`
      )
      .join("")}
  </div>`;
}

// Метка состояния рядом со статусом наличия. Для новых позиций ничего не
// рисуем: «Новое» на каждой из 274 карточек — шум.
function condChip(p) {
  const t = window.conditionLabel ? window.conditionLabel(p) : "";
  return t ? `<span class="chip bg-ink/[0.06] text-ink-soft shrink-0">${esc(t)}</span>` : "";
}

function productCard(p, variants = [p], eager = false) {
  const fav = Store.isFavorite(p.id);
  const cmp = Store.inCompare(p.id);
  const badge = p.badge
    ? `<span class="absolute left-4 top-4 z-10 chip bg-ink text-white">${p.badge}</span>`
    : "";
  return `
  <article class="card group animate-fade-up" data-id="${p.id}" data-model="${esc(p.name)}">
    <a href="${productLink(p)}" class="absolute inset-0 z-[1] rounded-3xl" aria-label="${esc(p.name)}" data-cardlink></a>
    ${badge}
    <div class="absolute right-3 top-3 z-10 flex gap-1.5">
      <button class="grid place-items-center w-9 h-9 rounded-full bg-white/80 hover:bg-white shadow-sm transition" data-fav="${p.id}" title="В избранное" aria-pressed="${fav}">
        ${heartIcon(fav)}
      </button>
      <button class="grid place-items-center w-9 h-9 rounded-full bg-white/80 hover:bg-white shadow-sm transition" data-cmp="${p.id}" title="К сравнению" aria-pressed="${cmp}">
        ${scaleIcon(cmp)}
      </button>
    </div>

    ${cardMedia(p, eager)}

    <div class="mt-4 space-y-1">
      <h2 class="font-semibold text-lg leading-tight" data-title>${p.name}</h2>
      <p class="text-sm text-ink-mute" data-sub>${[p.storage, p.color].filter((x) => x && x !== "—").join(" · ")}</p>
    </div>

    ${colorSwatches(p, variants)}

    <div class="mt-3 flex flex-wrap items-center gap-1.5" data-status>${statusBadge(p.status)}${condChip(p)}</div>

    <div class="mt-4">
      <div class="text-xl font-semibold tracking-tight" data-cash>${priceText(p)}</div>
      ${p.priceEstimated ? `<div class="text-[11px] text-ink-mute mt-0.5">цена ориентировочная</div>` : ""}
    </div>

    <button class="btn-primary w-full mt-4 relative z-10" data-buy="${p.id}">Оформить</button>
  </article>`;
}

function pickRep(variants) {
  if (!variants || !variants.length) return variants && variants[0];
  const hasImg = (v) => Array.isArray(v.images) && v.images.length;
  const key = variants[0].category + "||" + variants[0].name;
  // 1) Явно заданная обложка модели (цвет) — из meta.covers, задаётся в админке.
  const coverColor = state.covers && state.covers[key];
  if (coverColor) {
    const byColor = variants.filter((v) => v.color === coverColor);
    const withImg = byColor.filter(hasImg);
    if (withImg.length) return withImg[0];
    if (byColor.length) return byColor[0];
  }
  // 2) Иначе: самый дешёвый В НАЛИЧИИ среди тех, у кого ЕСТЬ фото (чтобы плитка
  //    не показывала цвет без снимка, напр. «Облачный белый» без фото).
  const inStock = variants.filter((v) => v.status === "in_stock");
  const pool = inStock.length ? inStock : variants;
  const withImg = pool.filter(hasImg);
  const finalPool = withImg.length ? withImg : pool;
  return finalPool.slice().sort((a, b) => a.priceCash - b.priceCash)[0];
}

function groupModels(list) {
  const map = new Map();
  for (const p of list) {
    if (!map.has(p.name)) map.set(p.name, []);
    map.get(p.name).push(p);
  }
  return [...map.values()].map((variants) => ({ rep: pickRep(variants), variants }));
}


// Цена к показу. Ноль означает «цены пока нет» — так заводятся комплектации,
// которых нет в прайсе поставщика. Показывать «0 ₽» нельзя: покупатель решит,
// что товар бесплатный, и нажмёт «Оформить». Такие позиции не попадают ни в
// товарные фиды, ни в микроразметку цены.
const PRICE_ON_REQUEST = "Уточняйте у менеджера";
function hasPrice(p) { return Number(p && p.priceCash) > 0; }
function priceText(p) {
  return hasPrice(p) ? `${fmt(p.priceCash)} ${state.currency}` : PRICE_ON_REQUEST;
}

function plural(n, one = "модель", few = "модели", many = "моделей") {
  const a = Math.abs(n) % 100, b = a % 10;
  let w = many;
  if (a < 11 || a > 14) {
    if (b === 1) w = one;
    else if (b >= 2 && b <= 4) w = few;
  }
  return `${n} ${w}`;
}

function wireCard(article) {
  const byId = (id) => state.all.find((x) => x.id === id);
  const variants = state.modelVariants[article.dataset.model] || [];

  article.querySelector("[data-fav]")?.addEventListener("click", (e) => {
    e.stopPropagation();
    Store.toggleFavorite(article.dataset.id);
    refreshCardActions(article);
    updateCounters();
    if (state.favOnly) renderProducts();
  });
  article.querySelector("[data-cmp]")?.addEventListener("click", (e) => {
    e.stopPropagation();
    Store.toggleCompare(article.dataset.id);
    refreshCardActions(article);
    updateCounters();
  });
  article.querySelector("[data-buy]")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openLeadModal(article.dataset.id);
  });
  article.querySelectorAll("[data-swatch]").forEach((sw) =>
    sw.addEventListener("click", (e) => {
      e.stopPropagation();
      const v = byId(sw.dataset.swatch);
      if (v) setCardVariant(article, v, variants);
    })
  );

  setupScrubber(article.querySelector("[data-media]"));
  // Навигация по карточке — через настоящий <a data-cardlink> (нативный контекст-меню,
  // «открыть в новой вкладке», средний клик). Клик по кнопкам/свотчам не должен вести на товар.
}

function setCardVariant(article, v, variants) {
  const wrap = document.createElement("div");
  wrap.innerHTML = productCard(v, variants);
  const next = wrap.firstElementChild;
  article.replaceWith(next);
  wireCard(next);
}

function refreshCardActions(article) {
  const id = article.dataset.id;
  const fav = article.querySelector("[data-fav]");
  const cmp = article.querySelector("[data-cmp]");
  if (fav) { fav.innerHTML = heartIcon(Store.isFavorite(id)); fav.setAttribute("aria-pressed", Store.isFavorite(id)); }
  if (cmp) { cmp.innerHTML = scaleIcon(Store.inCompare(id)); cmp.setAttribute("aria-pressed", Store.inCompare(id)); }
}

// Скраббер на Pointer Events (мышь + тач). touch-action: pan-y — вертикальный скролл сохраняется.
function setupScrubber(media) {
  if (!media) return;
  // вертикальный скролл и приближение двумя пальцами остаются за браузером
  media.style.touchAction = "pan-y pinch-zoom";
  const frames = media.querySelectorAll("[data-frame]");
  const bars = media.querySelectorAll("[data-bar]");
  const n = frames.length;
  if (n <= 1) return;
  let cur = 0;
  const load = (i) => {
    const img = frames[i] && frames[i].querySelector("img[data-src]");
    if (img && !img.getAttribute("src")) img.src = img.getAttribute("data-src");
  };
  const show = (i) => {
    cur = i;
    load(i);
    frames.forEach((f, k) => (f.style.opacity = k === i ? "1" : "0"));
    bars.forEach((b, k) => {
      b.classList.toggle("bg-ink/60", k === i);
      b.classList.toggle("bg-black/15", k !== i);
    });
  };
  const at = (clientX) => {
    const r = media.getBoundingClientRect();
    return Math.max(0, Math.min(n - 1, Math.floor(((clientX - r.left) / r.width) * n)));
  };
  // ДЕСКТОП (мышь) — скраб при наведении; МОБИЛЬНЫЙ (touch) — свайп влево/вправо
  // Свайпом считается только жест одним пальцем: щипок двумя пальцами раньше
  // тоже давал «горизонтальный сдвиг больше 40 px» и перелистывал фото.
  let sx = 0, sy = 0, swiping = false, swiped = 0, multi = false;
  const touches = new Set();
  media.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") show(at(e.clientX)); });
  media.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") return;
    touches.add(e.pointerId);
    if (touches.size > 1) { multi = true; swiping = false; return; }
    swiping = true; sx = e.clientX; sy = e.clientY;
  });
  media.addEventListener("pointerup", (e) => {
    if (e.pointerType === "mouse") return;
    touches.delete(e.pointerId);
    if (multi) { swiped = Date.now(); if (!touches.size) multi = false; return; }
    if (!swiping) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      swiped = Date.now();
      show(Math.max(0, Math.min(n - 1, cur + (dx < 0 ? 1 : -1))));
    }
    swiping = false;
  });
  media.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") show(0); });
  media.addEventListener("pointercancel", (e) => { touches.delete(e.pointerId); if (!touches.size) multi = false; swiping = false; });
  // если только что был горизонтальный свайп — не переходим по карточке.
  // Флаг живёт 250 мс: после свайпа браузер клика обычно не шлёт, и бессрочный
  // флаг съедал следующий настоящий тап по карточке.
  media.addEventListener("click", (e) => { const t = swiped; swiped = 0; if (t && Date.now() - t < 250) { e.stopPropagation(); e.preventDefault(); } }, true);
}

// ------------------------------------------------------------------
// Иконки (inline SVG, без внешних зависимостей)
// ------------------------------------------------------------------
function heartIcon(active) {
  return active
    ? `<svg viewBox="0 0 24 24" class="w-5 h-5 text-apple-red" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round">${window.ICONS.heart}</svg>`
    : lucideSVG("heart", "w-5 h-5 text-ink-mute");
}
function scaleIcon(active) {
  return lucideSVG("git-compare", "w-5 h-5 " + (active ? "text-brand" : "text-ink-mute"));
}
function deviceGlyph(p, size = 96) {
  const c = p.colorHex || "#c9c9cf";
  let cat = p.category;
  // телефоны других брендов рисуем как смартфон
  if (["Samsung", "Xiaomi", "Nothing Phone"].includes(cat)) cat = "iPhone";
  if (cat === "Наушники") cat = "AirPods";
  if (cat === "Смарт-часы") cat = "Watch";
  const common = `width="${size}" height="${size}" viewBox="0 0 96 96" fill="none"`;
  if (cat === "iPhone")
    return `<svg ${common}><rect x="30" y="12" width="36" height="72" rx="9" fill="${c}" stroke="rgba(0,0,0,.12)"/><rect x="41" y="16" width="14" height="4" rx="2" fill="rgba(0,0,0,.18)"/></svg>`;
  if (cat === "Mac")
    return `<svg ${common}><rect x="20" y="22" width="56" height="36" rx="4" fill="${c}" stroke="rgba(0,0,0,.12)"/><rect x="14" y="58" width="68" height="6" rx="3" fill="#c9c9cf"/></svg>`;
  if (cat === "iPad")
    return `<svg ${common}><rect x="26" y="14" width="44" height="68" rx="6" fill="${c}" stroke="rgba(0,0,0,.12)"/></svg>`;
  if (cat === "Watch")
    return `<svg ${common}><rect x="34" y="30" width="28" height="36" rx="8" fill="${c}" stroke="rgba(0,0,0,.12)"/><rect x="40" y="14" width="16" height="18" rx="4" fill="#b7b2a8"/><rect x="40" y="64" width="16" height="18" rx="4" fill="#b7b2a8"/></svg>`;
  if (cat === "AirPods")
    return `<svg ${common}><rect x="36" y="20" width="10" height="40" rx="5" fill="${c}" stroke="rgba(0,0,0,.12)"/><rect x="50" y="20" width="10" height="40" rx="5" fill="${c}" stroke="rgba(0,0,0,.12)"/></svg>`;
  return `<svg ${common}><circle cx="48" cy="48" r="26" fill="${c}" stroke="rgba(0,0,0,.12)"/></svg>`;
}

// ------------------------------------------------------------------
// Умный поиск (FR-2.*): живой дропдаун от 2 символов
// ------------------------------------------------------------------
// Подсказки для пустого поиска (популярные запросы + категории)
function searchSuggestions() {
  const popular = ["iPhone 17 Pro", "MacBook M4", "AirPods Pro 3", "iPhone 17", "iPad Air", "Apple Watch"];
  const cats = (state.categories || []).map((c) => c.title);
  return `
    <div class="p-3">
      <div class="text-[11px] uppercase tracking-wide text-ink-mute px-1 mb-2">Популярное</div>
      <div class="flex flex-wrap gap-2">
        ${popular.map((q) => `<button class="btn-pill text-sm" data-suggest="${esc(q)}">${q}</button>`).join("")}
      </div>
      ${
        cats.length
          ? `<div class="text-[11px] uppercase tracking-wide text-ink-mute px-1 mt-4 mb-2">Категории</div>
             <div class="flex flex-wrap gap-2">
               ${cats.map((c) => `<button class="btn-pill text-sm" data-suggest="${esc(c)}">${c}</button>`).join("")}
             </div>`
          : ""
      }
    </div>`;
}

function setupSearch() {
  const overlay = $("#search-overlay");
  const openBtn = $("#search-open");
  if (!overlay || !openBtn) return;
  const input = $("#search-input", overlay);
  const box = $("#search-results", overlay);
  const closeBtn = $("#search-close", overlay);

  const bindSuggest = () =>
    $$("[data-suggest]", box).forEach((b) =>
      b.addEventListener("click", () => { input.value = b.dataset.suggest; render(); input.focus(); })
    );

  const render = () => {
    const q = input.value.trim();
    if (q.length < 2) { box.innerHTML = searchSuggestions(); bindSuggest(); return; }
    const hits = state.searchIndex ? state.searchIndex.query(q, 8) : [];
    if (!hits.length) {
      box.innerHTML = `<div class="p-8 text-center text-sm text-ink-mute">Ничего не найдено по «${esc(q)}»</div>`;
      return;
    }
    box.innerHTML = hits
      .map(
        ({ product: p }) => `
      <a class="flex w-full items-center gap-3 p-3 rounded-2xl hover:bg-black/[0.04] transition" href="${productLink(p)}">
        <span class="grid place-items-center w-11 h-11 rounded-xl media-plate shrink-0 overflow-hidden">${pmedia(p, 30)}</span>
        <span class="min-w-0 flex-1">
          <span class="block truncate font-medium text-sm">${p.name}</span>
          <span class="block truncate text-xs text-ink-mute">${[p.storage, p.color].filter((x) => x && x !== "—").join(" · ")}</span>
        </span>
        <span class="text-sm font-semibold whitespace-nowrap">${priceText(p)}</span>
      </a>`
      )
      .join("");
  };

  const open = () => {
    overlay.classList.remove("hidden");
    scrollLock(true);
    render();
    setTimeout(() => input.focus(), 30);
    // индекс собирается при первом открытии поиска (около 0,1 с), пока человек тянется к клавиатуре
    setTimeout(() => state.searchIndex && state.searchIndex.warm && state.searchIndex.warm(), 60);
  };
  const close = () => {
    overlay.classList.add("hidden");
    scrollLock(false);
    input.value = "";
    box.innerHTML = "";
  };

  openBtn.addEventListener("click", open);
  closeBtn.addEventListener("click", close);
  $("[data-search-bg]", overlay).addEventListener("click", close);
  input.addEventListener("input", debounce(render, 150)); // антидребезг ввода
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  window.__openSearch = open;
}

// ------------------------------------------------------------------
// Модальные окна
// ------------------------------------------------------------------
function openModal(html, opts = {}) {
  const root = $("#modal-root");
  root.innerHTML = `
    <div class="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4" data-overlay>
      <div class="absolute inset-0 bg-black/40 backdrop-blur-sm" data-overlay-bg></div>
      <div class="glass relative w-full ${opts.wide ? "sm:max-w-4xl" : "sm:max-w-lg"} max-h-[92vh] overflow-y-auto rounded-t-3xl sm:rounded-3xl shadow-pop animate-scale-in">
        <button class="absolute right-3 top-3 z-10 grid place-items-center w-11 h-11 rounded-full bg-black/5 hover:bg-black/10 transition text-ink-soft" data-close aria-label="Закрыть"><svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        <div class="p-6 sm:p-8">${html}</div>
      </div>
    </div>`;
  scrollLock(true);
  const close = () => {
    try { opts.onClose && opts.onClose(); } catch (e) {}
    root.innerHTML = "";
    scrollLock(false);
  };
  $("[data-overlay-bg]", root).addEventListener("click", close);
  $("[data-close]", root).addEventListener("click", close);
  document.addEventListener("keydown", function esc(e) {
    if (e.key === "Escape") { close(); document.removeEventListener("keydown", esc); }
  });
  return { close, root };
}

// ---- Заказ через Telegram (с 0.69.0) ----
// Вместо формы заявки «Оформить» открывает чат продавца в Telegram с готовым
// сообщением: модель, память, цвет, SIM, цена и ссылка на товар (страну
// покупателю не показываем, она видна продавцу по ссылке).
// Покупателю не нужно вводить телефон и проходить капчу, продавец сразу видит,
// о чём речь, и общается с клиентом в привычном месте. Старая форма осталась:
// CONFIG.orderVia = "form" возвращает её.
function tgOrderText(p, presetText) {
  if (!p) return presetText ? `Здравствуйте! ${presetText}` : "Здравствуйте! Хочу проконсультироваться по технике.";
  const bits = [p.storage, p.watchSize, p.color, p.sim && p.sim !== "—" ? (window.simLabel ? window.simLabel(p.sim) : p.sim) : null]
    .filter((x) => x && x !== "—");
  const price = Number(p.priceCash) > 0 ? `\nЦена на сайте: ${new Intl.NumberFormat("ru-RU").format(p.priceCash)} ₽` : "";
  const url = location.protocol.startsWith("http") ? `\n${location.origin}/p/${encodeURIComponent(p.id)}/` : "";
  return `Здравствуйте! Хочу заказать: ${p.name}${bits.length ? ", " + bits.join(", ") : ""}.${price}${url}`;
}
function openTelegramOrder(productId, presetText = "") {
  const all = (state && state.all && state.all.length ? state.all : ((window.__CATALOG__ || {}).products || []));
  const p = productId ? all.find((x) => x.id === productId) : null;
  const base = String((CONFIG.contacts && CONFIG.contacts.telegram) || "https://t.me/aleksandr_tgn").replace(/\/+$/, "");
  const href = `${base}?text=${encodeURIComponent(tgOrderText(p, presetText))}`;
  if (window.ymGoal) window.ymGoal("order_telegram", p ? { product: p.name } : {});
  const w = window.open(href, "_blank", "noopener");
  if (!w) location.href = href; // встроенные браузеры (ВК, Telegram) блокируют новое окно
}

// ---- Лид-форма (FR-4.1 + FR-5.1: согласие 152-ФЗ) ----
function openLeadModal(productId, presetText = "") {
  if ((CONFIG.orderVia || "telegram") !== "form") return openTelegramOrder(productId, presetText);
  const p = state.all.find((x) => x.id === productId);
  const title = p ? `Заявка: ${p.name}` : "Оставить заявку";
  const sub = p
    ? `${[p.storage, p.color].filter((x) => x && x !== "—").join(" · ")} · ${priceText(p)}`
    : "Мы свяжемся с вами и ответим на вопросы";

  const html = `
    <h2 class="text-2xl font-semibold tracking-tight">${title}</h2>
    <p class="text-ink-mute mt-1">${sub}</p>
    <form id="lead-form" class="mt-6 space-y-4" novalidate>
      <input class="field" name="name" placeholder="Как к вам обращаться (необязательно)" autocomplete="name" />
      <input class="field" type="tel" name="phone" placeholder="Телефон" inputmode="tel" autocomplete="tel" required />
      <fieldset>
        <legend class="text-sm text-ink-soft mb-2">Как вам удобнее связаться?</legend>
        <div class="grid grid-cols-3 gap-2">
          ${[["telegram", "Telegram"], ["whatsapp", "WhatsApp"], ["call", "Звонок"]].map(([v, l], i) => `
          <label class="cursor-pointer"><input type="radio" name="contact" value="${v}" class="peer sr-only" ${i === 0 ? "checked" : ""}/>
            <span class="block text-center text-sm rounded-xl border border-black/10 py-2.5 peer-checked:border-brand peer-checked:bg-brand/10 peer-checked:text-brand">${l}</span></label>`).join("")}
        </div>
      </fieldset>
      <input class="field" name="tg" placeholder="Ник в Telegram, например @anna (если есть)" autocomplete="off" data-tg-field />
      <textarea class="field min-h-[80px]" name="comment" placeholder="Комментарий (необязательно)">${presetText}</textarea>
      <label class="flex items-start gap-3 text-sm text-ink-soft">
        <input type="checkbox" name="consent" class="mt-1 w-4 h-4 accent-apple-blue" required />
        <span>Я согласен на обработку персональных данных в соответствии с
          <a href="${CONFIG.legal.privacy}" class="text-apple-blue hover:underline" target="_blank">Политикой конфиденциальности</a> (152-ФЗ).</span>
      </label>
      
      <!-- Контейнер Cloudflare Turnstile -->
      <div id="turnstile-container" class="my-2 flex justify-center"></div>

      <button type="submit" class="btn-primary w-full">Отправить заявку</button>
      <p class="text-xs text-center text-ink-mute">Заявки обрабатываем ежедневно с 10:00 до 22:00.</p>
      <p id="lead-status" class="text-sm text-center"></p>
    </form>
    <div class="hairline mt-6 pt-5 text-center text-sm text-ink-mute">Или напишите нам сами, сообщение о товаре уже готово:</div>
    <div class="mt-3 flex flex-wrap gap-2 justify-center">
      <a href="${CONFIG.contacts.telegram}?text=${encodeURIComponent(tgOrderText(p, presetText))}" target="_blank" rel="noopener" class="btn-soft text-sm" onclick="window.ymGoal&&ymGoal('order_telegram')">Telegram</a>
      <a href="${CONFIG.contacts.whatsapp}?text=${encodeURIComponent(tgOrderText(p, presetText))}" target="_blank" rel="noopener" class="btn-soft text-sm" onclick="window.ymGoal&&ymGoal('order_whatsapp')">WhatsApp</a>
      <a href="tel:${CONFIG.contacts.phoneHref}" class="btn-soft text-sm">${CONFIG.contacts.phone}</a>
    </div>`;

  let turnstileWidgetId = null;
  const { close, root } = openModal(html, {
    onClose: () => { if (window.turnstile && turnstileWidgetId != null) { try { turnstile.remove(turnstileWidgetId); } catch (e) {} } },
  });
  const form = $("#lead-form", root);
  const status = $("#lead-status", root);
  attachPhoneMask(form.querySelector('[name="phone"]'));

  // Рендерим виджет Turnstile в модальном окне
  if (window.turnstile && CONFIG.turnstileSiteKey) {
    setTimeout(() => {
      const container = $("#turnstile-container", root);
      if (container) {
        try {
          turnstileWidgetId = turnstile.render(container, {
            sitekey: CONFIG.turnstileSiteKey,
            // Без этих колбэков провал капчи был невидим: виджет молчал, а
            // заявка отбивалась воркером с captcha_failed уже после нажатия
            // «Отправить». Теперь причина видна сразу.
            "error-callback": (code) => {
              console.warn("Turnstile error:", code);
              container.innerHTML =
                '<p class="text-xs text-center text-apple-red">Проверка не загрузилась. ' +
                'Обновите страницу или напишите нам в Telegram.</p>';
            },
            "expired-callback": () => { try { turnstile.reset(turnstileWidgetId); } catch (e) {} },
          });
        } catch (err) {
          console.warn("Ошибка отрисовки Turnstile:", err);
          container.innerHTML =
            '<p class="text-xs text-center text-apple-red">Проверка не загрузилась. ' +
            'Обновите страницу или напишите нам в Telegram.</p>';
        }
      }
    }, 50);
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    if (!data.consent) {
      status.textContent = "Необходимо согласие на обработку персональных данных.";
      status.className = "text-sm text-center text-apple-red";
      return;
    }
    if (!data.name || !phoneComplete(data.phone)) {
      status.textContent = "Введите имя и полный номер телефона.";
      status.className = "text-sm text-center text-apple-red";
      return;
    }

    // Извлекаем токен капчи
    const cfToken = form.querySelector('[name="cf-turnstile-response"]')?.value 
      || (window.turnstile ? turnstile.getResponse(turnstileWidgetId) : "");

    const submitBtn = form.querySelector('button[type="submit"], .btn-primary');
    const submitLabel = submitBtn ? submitBtn.textContent : "";
    // LOADING: блокируем повторную отправку, показываем прогресс
    if (submitBtn) { submitBtn.disabled = true; submitBtn.classList.add("opacity-70", "pointer-events-none"); submitBtn.textContent = "Отправляем…"; }
    status.innerHTML = "";
    status.textContent = "Отправляем заявку…";
    status.className = "text-sm text-center text-ink-mute";

    const restoreBtn = () => {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.classList.remove("opacity-70", "pointer-events-none"); submitBtn.textContent = submitLabel; }
    };

    const payload = {
      name: data.name,
      phone: data.phone,
      contact: data.contact || "",
      tg: data.tg || "",
      comment: data.comment || "",
      product: p
        ? [p.name, (p.storage && p.storage !== "—") ? p.storage : (p.watchSize || null), p.color, (p.sim && p.sim !== "—") ? (window.simLabel ? window.simLabel(p.sim) : p.sim) : null]
            .filter(Boolean).join(" · ")
        : "—",
      price: p ? `${priceText(p)}` : "—",
      page: location.href,
      turnstileToken: cfToken, // <--- Передаем токен воркеру
    };

    try {
      if (CONFIG.apiBase) {
        const r = await fetch(`${CONFIG.apiBase}/api/lead`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        const resData = await r.json().catch(() => ({}));

        if (!r.ok || resData.success === false) {
          throw new Error(resData.error || "bad status " + r.status);
        }
      } else {
        // Fallback без бэкенда — открываем Telegram с преднабранным текстом
        const text = encodeURIComponent(
          `Заявка с сайта%0AТовар: ${payload.product}%0AИмя: ${payload.name}%0AТелефон: ${payload.phone}%0A${payload.comment}`
        );
        window.open(`${CONFIG.contacts.telegram}?text=${text}`, "_blank");
      }

      status.textContent = "Заявка отправлена! Свяжемся с вами ежедневно с 10:00 до 22:00.";
      status.className = "text-sm text-center text-apple-green";
      // Цель Метрики. Вызов безопасен, если счётчика нет: ym не определён и
      // условие просто не выполнится.
      ymGoal("lead_sent", { product: payload.product, price: payload.price });
      form.reset();

      // Сбрасываем капчу
      if (window.turnstile) {
        turnstile.reset(turnstileWidgetId);
      }

      restoreBtn();
      setTimeout(close, 1800);
    } catch (err) {
      console.error(" Ошибка отправки заявки:", err);
      // FAILURE: понятное сообщение + «Попробовать снова» + прямые ссылки на мессенджеры
      restoreBtn();
      const waText = encodeURIComponent(`Заявка с сайта\nТовар: ${payload.product}\nИмя: ${payload.name}\nТелефон: ${payload.phone}`);
      status.className = "text-sm text-center";
      status.innerHTML =
        `<span class="text-apple-red">Не удалось отправить заявку.</span>` +
        `<span class="block text-ink-mute mt-0.5">Проверьте соединение или свяжитесь с нами напрямую.</span>` +
        `<span class="mt-2 flex items-center justify-center gap-2">` +
        `<button type="button" data-lead-retry class="btn-soft text-sm">Попробовать снова</button>` +
        `<a href="${esc(CONFIG.contacts.telegram)}" target="_blank" rel="noopener" class="btn-pill text-sm">Telegram</a>` +
        `<a href="${esc(CONFIG.contacts.whatsapp || CONFIG.contacts.telegram)}?text=${waText}" target="_blank" rel="noopener" class="btn-pill text-sm">WhatsApp</a>` +
        `</span>`;
      status.querySelector("[data-lead-retry]")?.addEventListener("click", () => form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event("submit", { cancelable: true })));

      // В случае ошибки сбрасываем капчу для новой попытки
      if (window.turnstile) {
        turnstile.reset(turnstileWidgetId);
      }
    }
  });
}

// ---- Сравнение (FR-1.3) ----
// Ленивая подгрузка классического скрипта по требованию (аналог dynamic import,
// но работает и на file://). Второстепенные модули (compare/trade-in) не грузятся,
// пока пользователь не откроет соответствующий блок.
const __loadedScripts = {};
function ensureScript(src) {
  return new Promise((resolve, reject) => {
    if (__loadedScripts[src]) return resolve();
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => { __loadedScripts[src] = true; resolve(); };
    s.onerror = () => reject(new Error("script load failed: " + src));
    document.body.appendChild(s);
  });
}

async function openCompareModal() {
  try { await ensureScript("./js/compare.js"); } catch (e) { return; }
  const html = `
    <div class="flex items-center justify-between gap-4">
      <h2 class="text-2xl font-semibold tracking-tight">Сравнение</h2>
      <button class="btn-ghost text-sm" id="cmp-clear">Очистить</button>
    </div>
    <div class="mt-5" id="cmp-body">${Compare.buildTableHTML(state.all, state.currency)}</div>`;
  const { root, close } = openModal(html, { wide: true });
  const rebind = () => {
    $("#cmp-body", root).innerHTML = Compare.buildTableHTML(state.all, state.currency);
    bind();
  };
  const bind = () => {
    $$("[data-cmp-remove]", root).forEach((b) =>
      b.addEventListener("click", () => {
        Store.toggleCompare(b.dataset.cmpRemove);
        updateCounters();
        renderProducts();
        rebind();
      })
    );
  };
  bind();
  $("#cmp-clear", root).addEventListener("click", () => {
    Store.clearCompare();
    updateCounters();
    renderProducts();
    rebind();
  });
}

// ---- Trade-In (FR-3.2, FR-3.3) ----
async function openTradeInModal() {
  try { await ensureScript("./js/trade-in.js"); } catch (e) { return; }
  const modelOpts = TradeIn.MODELS.map((m) => `<option value="${m.id}">${m.label}</option>`).join("");
  const condOpts = TradeIn.CONDITIONS.map((c) => `<option value="${c.id}">${c.label}</option>`).join("");
  const batOpts = TradeIn.BATTERY.map((b) => `<option value="${b.id}">${b.label}</option>`).join("");
  const html = `
    <h2 class="text-2xl font-semibold tracking-tight">Trade-In · оценка выкупа</h2>
    <p class="text-ink-mute mt-1">Узнайте ориентировочную стоимость вашего устройства.</p>
    <div class="mt-6 grid gap-4">
      <label class="text-sm text-ink-soft">Модель
        <select class="field mt-1" id="ti-model">${modelOpts}</select>
      </label>
      <label class="text-sm text-ink-soft">Память
        <select class="field mt-1" id="ti-storage"></select>
      </label>
      <label class="text-sm text-ink-soft">Состояние корпуса
        <select class="field mt-1" id="ti-cond">${condOpts}</select>
      </label>
      <label class="text-sm text-ink-soft">Ёмкость аккумулятора
        <select class="field mt-1" id="ti-bat">${batOpts}</select>
      </label>
    </div>
    <div class="mt-6 rounded-3xl bg-cloud p-6 text-center">
      <div class="text-xs text-ink-mute">Ориентировочная оценка</div>
      <div class="text-3xl font-semibold tracking-tight mt-1" id="ti-value">—</div>
      <div class="text-sm text-ink-mute mt-1" id="ti-range"></div>
    </div>
    <p class="mt-4 text-xs text-ink-mute leading-relaxed flex items-start gap-1.5">
      <svg class="w-4 h-4 shrink-0 text-apple-amber mt-px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>
      <span>Итоговая сумма выкупа определяется <b>после бесплатной диагностики устройства в магазине</b>.
      Оценка на сайте является предварительной и не является публичной офертой.</span>
    </p>
    <button class="btn-primary w-full mt-5" id="ti-send">Записаться на диагностику</button>`;

  const { root, close } = openModal(html);
  const modelSel = $("#ti-model", root);
  const storageSel = $("#ti-storage", root);
  const condSel = $("#ti-cond", root);
  const batSel = $("#ti-bat", root);
  const valueEl = $("#ti-value", root);
  const rangeEl = $("#ti-range", root);

  const fillStorage = () => {
    storageSel.innerHTML = TradeIn.storagesFor(modelSel.value)
      .map((s) => `<option value="${s}">${s}</option>`)
      .join("");
  };
  const recalc = () => {
    const est = TradeIn.estimate({
      modelId: modelSel.value,
      storage: storageSel.value,
      conditionId: condSel.value,
      batteryId: batSel.value,
    });
    if (!est) { valueEl.textContent = "—"; rangeEl.textContent = ""; return; }
    valueEl.textContent = `${fmt(est.value)} ${state.currency}`;
    rangeEl.textContent = `диапазон ${fmt(est.min)}–${fmt(est.max)} ${state.currency} · уточняется при диагностике`;
  };
  fillStorage();
  recalc();
  [modelSel, storageSel, condSel, batSel].forEach((el) =>
    el.addEventListener("change", () => {
      if (el === modelSel) fillStorage();
      recalc();
    })
  );
  $("#ti-send", root).addEventListener("click", () => {
    close();
    const m = TradeIn.MODELS.find((x) => x.id === modelSel.value)?.label || "";
    openLeadModal(null, `Trade-In: ${m}, ${storageSel.value}. Хочу записаться на диагностику. Оценка на сайте: ${valueEl.textContent}.`);
  });
}

// ---- Заказать звонок (callback) ----
function openCallbackModal() {
  const html = `
    <h2 class="text-2xl font-semibold tracking-tight">Заказать звонок</h2>
    <p class="text-ink-mute mt-1">Оставьте номер, перезвоним в течение нескольких минут. Звонки и заявки ежедневно с 10:00 до 22:00.</p>
    <form id="cb-form" class="mt-6 space-y-4" novalidate>
      <input class="field" name="name" placeholder="Как к вам обращаться (необязательно)" autocomplete="name" />
      <input class="field" type="tel" name="phone" inputmode="tel" autocomplete="tel" required />
      <label class="flex items-start gap-3 text-sm text-ink-soft">
        <input type="checkbox" name="consent" class="mt-1 w-4 h-4 accent-brand" required />
        <span>Согласен на обработку персональных данных
          (<a href="${CONFIG.legal.privacy}" target="_blank" class="text-brand hover:underline">152-ФЗ</a>).</span>
      </label>
      <div id="turnstile-cb" class="flex justify-center"></div>
      <button type="submit" class="btn-primary w-full">Жду звонка</button>
      <p id="cb-status" class="text-sm text-center"></p>
    </form>`;
  let wid = null;
  const { close, root } = openModal(html, {
    onClose: () => { if (window.turnstile && wid != null) { try { turnstile.remove(wid); } catch (e) {} } },
  });
  const form = $("#cb-form", root);
  const status = $("#cb-status", root);
  attachPhoneMask(form.querySelector('[name="phone"]'));

  if (window.turnstile && CONFIG.turnstileSiteKey) {
    setTimeout(() => { try { wid = turnstile.render($("#turnstile-cb", root), { sitekey: CONFIG.turnstileSiteKey }); } catch (e) {} }, 50);
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    if (!data.consent) { status.textContent = "Нужно согласие на обработку данных."; status.className = "text-sm text-center text-apple-red"; return; }
    if (!data.name || !phoneComplete(data.phone)) { status.textContent = "Введите имя и полный номер телефона."; status.className = "text-sm text-center text-apple-red"; return; }
    const cfToken = form.querySelector('[name="cf-turnstile-response"]')?.value || (window.turnstile ? turnstile.getResponse(wid) : "");
    const submitBtn = form.querySelector('button[type="submit"], .btn-primary');
    const submitLabel = submitBtn ? submitBtn.textContent : "";
    if (submitBtn) { submitBtn.disabled = true; submitBtn.classList.add("opacity-70", "pointer-events-none"); submitBtn.textContent = "Отправляем…"; }
    const restoreBtn = () => { if (submitBtn) { submitBtn.disabled = false; submitBtn.classList.remove("opacity-70", "pointer-events-none"); submitBtn.textContent = submitLabel; } };
    status.textContent = "Отправляем заявку…"; status.className = "text-sm text-center text-ink-mute";
    const payload = { name: data.name, phone: data.phone, comment: "Заказ обратного звонка", product: "Обратный звонок", price: "—", page: location.href, turnstileToken: cfToken };
    try {
      if (CONFIG.apiBase) {
        const r = await fetch(`${CONFIG.apiBase}/api/lead`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        const rd = await r.json().catch(() => ({}));
        if (!r.ok || rd.success === false) throw new Error(rd.error || "status " + r.status);
      } else {
        window.open(`${CONFIG.contacts.telegram}?text=${encodeURIComponent("Обратный звонок%0AИмя: " + data.name + "%0AТелефон: " + data.phone)}`, "_blank");
      }
      status.textContent = "Заявка принята! Перезвоним ежедневно с 10:00 до 22:00."; status.className = "text-sm text-center text-apple-green";
      form.reset(); restoreBtn();
      if (window.turnstile && wid) turnstile.reset(wid);
      setTimeout(close, 1600);
    } catch (err) {
      console.error(err);
      restoreBtn();
      status.className = "text-sm text-center";
      status.innerHTML =
        `<span class="text-apple-red">Не удалось отправить.</span>` +
        `<span class="mt-2 flex items-center justify-center gap-2">` +
        `<button type="button" data-lead-retry class="btn-soft text-sm">Попробовать снова</button>` +
        `<a href="${esc(CONFIG.contacts.telegram)}" target="_blank" rel="noopener" class="btn-pill text-sm">Telegram</a>` +
        `</span>`;
      status.querySelector("[data-lead-retry]")?.addEventListener("click", () => form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event("submit", { cancelable: true })));
      if (window.turnstile && wid) turnstile.reset(wid);
    }
  });
}

// ---- Селектор города в шапке ----
function setupCitySelector() {
  const sel = $("#city-selector");
  if (!sel) return;
  const btn = $("#city-btn", sel);
  const menu = $("#city-menu", sel);
  const cities = (CONFIG.cities && CONFIG.cities.length) ? CONFIG.cities : [CONFIG.city];
  let current = localStorage.getItem("ait:city") || CONFIG.city || cities[0];

  const apply = () => {
    $$("[data-city]").forEach((el) => (el.textContent = current));
    $$("[data-city-current]").forEach((el) => (el.textContent = current));
  };
  menu.innerHTML = cities
    .map((c) => `<button class="w-full text-left px-3 py-2 rounded-xl text-sm hover:bg-black/[0.04] transition" data-city-opt="${esc(c)}">${c}</button>`)
    .join("");
  $$("[data-city-opt]", menu).forEach((b) =>
    b.addEventListener("click", () => {
      current = b.dataset.cityOpt;
      localStorage.setItem("ait:city", current);
      apply();
      menu.classList.add("hidden");
      btn.setAttribute("aria-expanded", "false");
    })
  );
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = menu.classList.contains("hidden");
    menu.classList.toggle("hidden");
    btn.setAttribute("aria-expanded", String(willOpen));
  });
  document.addEventListener("click", (e) => {
    if (!sel.contains(e.target)) { menu.classList.add("hidden"); btn.setAttribute("aria-expanded", "false"); }
  });
  apply();
}

// ------------------------------------------------------------------
// Cookie-баннер (FR-5.2)
// ------------------------------------------------------------------
function setupCookieBanner() {
  const el = $("#cookie-banner");
  if (!el) return;
  if (Store.hasCookieConsent()) { el.remove(); return; }
  el.classList.remove("hidden");
  $("#cookie-accept", el)?.addEventListener("click", () => {
    Store.setCookieConsent();
    el.classList.add("opacity-0", "translate-y-4");
    setTimeout(() => el.remove(), 300);
  });
}

// ------------------------------------------------------------------
// Телефон: тап → звонок, долгое зажатие → копирование в буфер + тост
// ------------------------------------------------------------------
function setupPhoneLongPress() {
  const el = $("#phone-longpress");
  if (!el) return;
  el.href = `tel:${CONFIG.contacts.phoneHref}`;
  let timer = null, longFired = false;

  const copy = async () => {
    longFired = true;
    const num = CONFIG.contacts.phone;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(num);
      } else {
        const ta = document.createElement("textarea");
        ta.value = num; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        document.execCommand("copy"); ta.remove();
      }
      toast("Номер скопирован");
    } catch { toast("Не удалось скопировать"); }
  };
  const start = () => { longFired = false; timer = setTimeout(copy, 550); };
  const cancel = () => { clearTimeout(timer); };

  // touch
  el.addEventListener("touchstart", start, { passive: true });
  el.addEventListener("touchend", cancel);
  el.addEventListener("touchmove", cancel);
  // mouse (desktop): ЛКМ удержание
  el.addEventListener("mousedown", (e) => { if (e.button === 0) start(); });
  el.addEventListener("mouseup", cancel);
  el.addEventListener("mouseleave", cancel);
  // клик: если было долгое зажатие — не переходить по tel:
  el.addEventListener("click", (e) => { if (longFired) { e.preventDefault(); longFired = false; } });
  // правый клик тоже копирует
  el.addEventListener("contextmenu", (e) => { e.preventDefault(); copy(); });
}

// ------------------------------------------------------------------
// Speed dial — плавающая кнопка выбора способа связи
// ------------------------------------------------------------------
function setupSpeedDial() {
  const root = $("#speeddial");
  if (!root) return;
  const toggle = $("#sd-toggle", root);
  const actions = $("#sd-actions", root);
  let open = false;
  const set = (v) => {
    open = v;
    root.classList.toggle("is-open", v);
    toggle.setAttribute("aria-expanded", v);
    actions.classList.toggle("pointer-events-none", !v);
  };
  toggle.addEventListener("click", (e) => { e.stopPropagation(); set(!open); });
  document.addEventListener("click", (e) => { if (open && !root.contains(e.target)) set(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") set(false); });
  actions.querySelectorAll("a").forEach((a) => a.addEventListener("click", () => set(false)));
}

// ------------------------------------------------------------------
// Счётчики в шапке (избранное / сравнение)
// ------------------------------------------------------------------
function updateCounters() {
  const f = Store.getFavorites().length;
  const c = Store.getCompare().length;
  const fc = $("#fav-count");
  const cc = $("#cmp-count");
  if (fc) { fc.textContent = f; fc.classList.toggle("hidden", f === 0); }
  if (cc) { cc.textContent = c; cc.classList.toggle("hidden", c === 0); }
}

function syncFavToggle() {
  const t = $("#fav-toggle");
  if (t) t.classList.toggle("is-active", state.favOnly);
}

// ------------------------------------------------------------------
// Инициализация
// ------------------------------------------------------------------
// ===== Переключатель темы (Light / Dark) =====
function currentTheme() {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}
function applyTheme(theme) {
  const dark = theme === "dark";
  document.documentElement.classList.toggle("dark", dark);
  try { localStorage.setItem("ait-theme", dark ? "dark" : "light"); } catch (e) {}
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", dark ? "#111113" : "#FAF9F6");
  $$("[data-theme-toggle]").forEach((btn) => {
    const sun = btn.querySelector("[data-theme-sun]");
    const moon = btn.querySelector("[data-theme-moon]");
    if (sun) sun.classList.toggle("hidden", dark);   // в тёмной теме показываем луну
    if (moon) moon.classList.toggle("hidden", !dark);
  });
}
function initTheme() {
  applyTheme(currentTheme());
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-theme-toggle]");
    if (!btn) return;
    applyTheme(currentTheme() === "dark" ? "light" : "dark");
  });
}

async function init() {
  // Инициализируем Lucide-иконки в статичной разметке
  if (window.lucideInit) window.lucideInit();
  initTheme();

  // Брендовые подписи
  $$("[data-brand]").forEach((el) => (el.textContent = CONFIG.brand));
  $$("[data-city]").forEach((el) => (el.textContent = CONFIG.city));
  // Телефон: href на всех [data-phone], текст — только в [data-phone-text]
  $$("[data-phone]").forEach((el) => {
    if (el.tagName === "A") el.href = `tel:${CONFIG.contacts.phoneHref}`;
    if (!el.querySelector("[data-phone-text]") && !el.classList.contains("sd-item")) {
      // элемент без отдельного текстового узла и не speed-dial — можно проставить число,
      // но не затирая вложенные иконки: делаем только если внутри нет тегов
      if (!el.children.length) el.textContent = CONFIG.contacts.phone;
    }
  });
  $$("[data-phone-text]").forEach((el) => (el.textContent = CONFIG.contacts.phone));
  $$("[data-tg]").forEach((el) => (el.href = CONFIG.contacts.telegram));
  $$("[data-wa]").forEach((el) => (el.href = CONFIG.contacts.whatsapp));
  $$("[data-vk]").forEach((el) => (el.href = CONFIG.contacts.vk || "#"));
  $$("[data-max]").forEach((el) => (el.href = CONFIG.contacts.max || "#"));
  $$("[data-privacy]").forEach((el) => (el.href = CONFIG.legal.privacy));

  // ПЕРВЫЙ РЕНДЕР — мгновенно. Источник: снимок с прошлого визита (самый
  // свежий каталог, полученный из KV ранее), иначе встроенный каталог. Никакого
  // ожидания сети → нет «скачка» макета (CLS) и мгновенный показ, в т.ч. при
  // возврате со страницы товара.
  const embedded = window.__CATALOG__ || { products: [], categories: [] };
  const cached = readCatalogCache();
  const initial = cached || embedded;
  applyCatalog(initial);

  // Иерархический каталог (уровень из hash)
  parseHash();
  renderCatalog();
  window.addEventListener("popstate", () => { parseHash(); renderCatalog(); });
  // Открыли сразу раздел каталога (#cat=…): после перезагрузки вкладки или
  // возврата из мессенджера страница стояла на главном экране, а потом браузер
  // рывком прокручивал её вниз. Встаём на каталог сразу, без анимации, — но
  // только если браузер сам не восстановил позицию прокрутки.
  if (state.level > 1) {
    const toCatalog = () => { if (window.scrollY < 50) $("#catalog")?.scrollIntoView({ block: "start" }); };
    requestAnimationFrame(toCatalog);
    window.addEventListener("load", toCatalog, { once: true });
  }

  // ФОНОВОЕ обновление из KV (реальные цены/остатки). Перерисовываем и обновляем
  // кэш ТОЛЬКО если данные реально изменились — иначе лишнего сдвига/работы нет.
  if (window.CONFIG && CONFIG.apiBase) {
    fetch(`${CONFIG.apiBase}/api/products`, { cache: "no-cache" })
      .then((r) => (r.ok ? r.json() : null))
      .then((fresh) => {
        if (!fresh || !Array.isArray(fresh.products)) return;
        const freshSig = JSON.stringify((fresh.products || []).filter((p) => !p.hidden));
        if (freshSig !== state.rawSig) {
          applyCatalog(fresh);
          renderCatalog();
        }
        writeCatalogCache(fresh);
      })
      .catch(() => {});
  }

  setupSearch();
  setupPhoneLongPress();
  setupCookieBanner();
  setupSpeedDial();
  updateCounters();
  renderReviews();
  renderLocations();
  renderFaq();
  renderSeoHome();

  // Кнопки в шапке / герое
  $("#open-compare")?.addEventListener("click", openCompareModal);
  $("#open-callback")?.addEventListener("click", openCallbackModal);
  // Онлайн-калькулятор Trade-In ВРЕМЕННО ОТКЛЮЧЁН: формула считала выкуп от
  // базовой цены по модели и памяти, не учитывая реальное состояние устройства,
  // и расходилась с оценкой в магазине. Показать покупателю сумму, которую
  // потом придётся пересматривать вниз, хуже, чем не показывать никакой.
  // Модуль trade-in.js и openTradeInModal оставлены в коде: чтобы вернуть,
  // достаточно поставить CONFIG.tradeInCalculator = true и вернуть кнопки
  // [data-open-tradein] в index.html.
  if (CONFIG.tradeInCalculator === true) {
    $("#open-tradein")?.addEventListener("click", openTradeInModal);
    $$("[data-open-tradein]").forEach((b) => b.addEventListener("click", openTradeInModal));
  }
  $$("[data-open-lead]").forEach((b) => b.addEventListener("click", () => openLeadModal(null)));
  $$("[data-open-callback]").forEach((b) => b.addEventListener("click", openCallbackModal));
  $("#fav-toggle")?.addEventListener("click", () => {
    state.favOnly = !state.favOnly;
    syncFavToggle();
    if (state.level === 1) navigate({ level: 2, category: state.categories[0]?.key });
    else renderCatalog();
  });

  window.addEventListener("compare:limit", () =>
    toast(`Можно сравнить не более ${Store.COMPARE_LIMIT} товаров`)
  );
}

// Мини-тост
let toastTimer;
function toast(msg) {
  let t = $("#toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    t.className =
      "fixed left-1/2 bottom-24 -translate-x-1/2 z-[60] glass-dark text-white text-sm px-4 py-2.5 rounded-full shadow-pop opacity-0 transition-all duration-300";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  requestAnimationFrame(() => t.classList.remove("opacity-0", "translate-y-2"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("opacity-0", "translate-y-2"), 3000);
}

// ==== SEO: canonical + Schema.org JSON-LD ============================
function setCanonical(href) {
  let l = document.querySelector('link[rel="canonical"]');
  if (!l) { l = document.createElement("link"); l.rel = "canonical"; document.head.appendChild(l); }
  l.href = href;
}
function setJsonLd(id, obj) {
  let s = document.getElementById(id);
  if (!s) { s = document.createElement("script"); s.type = "application/ld+json"; s.id = id; document.head.appendChild(s); }
  s.textContent = JSON.stringify(obj);
}
if (typeof window !== "undefined") { window.setCanonical = setCanonical; window.setJsonLd = setJsonLd; }

function renderSeoHome() {
  const C = window.CONFIG || {};
  const base = (C.siteUrl || location.origin || "").replace(/\/$/, "");
  setCanonical(base + "/");
  const loc = (Array.isArray(C.locations) && C.locations[0]) || null;
  const rev = (C.reviews && Array.isArray(C.reviews.sources) && C.reviews.sources[0]) || null;
  const sameAs = C.contacts ? [C.contacts.telegram, C.contacts.vk, C.contacts.whatsapp].filter(Boolean) : [];
  const ld = {
    "@context": "https://schema.org",
    "@type": "Store",
    name: C.brand || "Apple и точка",
    url: base + "/",
    image: base + "/apple-touch-icon.png",
    telephone: C.contacts && C.contacts.phone,
    areaServed: C.city,
    priceRange: "₽₽",
    sameAs,
  };
  if (loc) ld.address = { "@type": "PostalAddress", streetAddress: loc.address || "", addressLocality: C.city || "", addressCountry: "RU" };
  if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) ld.geo = { "@type": "GeoCoordinates", latitude: loc.lat, longitude: loc.lon };
  if (rev && rev.rating) {
    const val = String(rev.rating).replace(",", ".");
    const cnt = parseInt(String(rev.count).replace(/\D/g, ""), 10) || undefined;
    if (cnt) ld.aggregateRating = { "@type": "AggregateRating", ratingValue: val, bestRating: "5", reviewCount: cnt };
  }
  setJsonLd("ld-store", ld);

  // WebSite (для поиска по сайту и AI-краулеров)
  setJsonLd("ld-website", {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: C.brand || "Apple и точка",
    url: base + "/",
    inLanguage: "ru-RU",
    publisher: { "@type": "Organization", name: C.brand || "Apple и точка", url: base + "/" },
  });
}

// ==== FAQ (видимый блок + FAQPage JSON-LD: SEO rich-results и AI-ответы) ====
const FAQ_ITEMS = [
  { q: "Техника оригинальная?", a: "Да. Мы продаём только оригинальную технику Apple и смежных брендов с гарантией магазина. Не является официальным сайтом Apple Inc." },
  { q: "Как работает Trade-In?", a: "Вы сдаёте старое устройство в счёт нового. Оценка бесплатная: смотрим устройство при вас в магазине и сразу называем сумму выкупа, она вычитается из цены нового." },
  { q: "Можно купить в кредит?", a: "Да, оформляем кредит через банк-партнёр. Сумму, ставку, срок и итоговую переплату назовёт оператор при оформлении: условия зависят от решения банка. Рассрочки у нас нет." },
  { q: "Какая гарантия?", a: "Гарантия магазина: 12 месяцев на новые смартфоны, планшеты, ноутбуки и часы, 3 месяца на наушники и на технику, бывшую в употреблении." },
  { q: "Доставка и сроки?", a: "Товары в наличии доступны сразу, под заказ привозим за 1 день. Есть доставка по Таганрогу и самовывоз из магазина." },
  { q: "Как оформить заказ?", a: "Нажмите «Оформить» в карточке товара и оставьте имя и телефон, оператор свяжется в течение нескольких минут (заявки обрабатываем ежедневно с 10:00 до 22:00). Также можно написать в Telegram/WhatsApp или позвонить." },
];
function renderFaq() {
  const list = $("#faq-list");
  const section = $("#faq");
  if (!list) return;
  list.innerHTML = FAQ_ITEMS.map((it) => `
    <details class="group rounded-2xl bg-cloud-card shadow-card overflow-hidden">
      <summary class="flex items-center justify-between gap-3 cursor-pointer select-none p-4 sm:p-5 font-medium">
        <span>${esc(it.q)}</span>
        <svg class="w-5 h-5 text-ink-mute shrink-0 transition-transform group-open:rotate-180" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
      </summary>
      <div class="px-4 sm:px-5 pb-4 sm:pb-5 -mt-1 text-ink-soft text-sm leading-relaxed">${esc(it.a)}</div>
    </details>`).join("");
  section?.classList.remove("hidden");
  setJsonLd("ld-faq", {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: FAQ_ITEMS.map((it) => ({
      "@type": "Question", name: it.q,
      acceptedAnswer: { "@type": "Answer", text: it.a },
    })),
  });
}

// ==== Отзывы («О нас пишут») =========================================
function starRow(n, size = "w-4 h-4") {
  const full = Math.max(0, Math.min(5, Math.round(Number(n) || 0)));
  let out = "";
  for (let i = 0; i < 5; i++) {
    const on = i < full;
    out += `<svg class="${size} ${on ? "text-amber-400" : "text-black/15"}" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.9 6.26L22 9.27l-5 4.87L18.18 22 12 18.56 5.82 22 7 14.14l-5-4.87 7.1-1.01L12 2z"/></svg>`;
  }
  return `<span class="inline-flex items-center gap-0.5">${out}</span>`;
}

async function renderReviews() {
  const grid = $("#reviews-grid");
  const section = $("#reviews");
  if (!grid) return;
  // Источник данных: сначала пробуем Worker-кэш (/api/reviews) — обновляется без
  // пересборки сайта, затем локальный CONFIG.reviews как fallback.
  let sources = [];
  const cfg = (window.CONFIG && CONFIG.reviews) || null;
  if (window.CONFIG && CONFIG.apiBase) {
    try {
      const r = await fetch(`${CONFIG.apiBase}/api/reviews`, { cache: "no-cache" });
      if (r.ok) { const d = await r.json(); if (d && Array.isArray(d.sources) && d.sources.length) sources = d.sources; }
    } catch (e) { /* оффлайн/недоступно — используем локальные */ }
  }
  if (!sources.length && cfg && Array.isArray(cfg.sources)) sources = cfg.sources;
  if (!sources.length) { section?.classList.add("hidden"); return; }
  section?.classList.remove("hidden");

  const primary = sources.find((s) => s.rating) || sources[0] || {};
  const cards = [];
  sources.forEach((s) => (Array.isArray(s.featured) ? s.featured : []).forEach((f) => cards.push(f)));

  grid.className = ""; // блок сам управляет раскладкой (шапка + горизонтальная лента)

  // Нет карточек, но задан виджет площадки → показываем официальный iframe.
  if (!cards.length) {
    const wid = sources.find((s) => s.widgetUrl);
    if (wid) {
      // Ширину ограничиваем естественной шириной виджета Яндекса (~560px), иначе справа
      // остаётся пустой серый «хвост» iframe. На мобилке — на всю ширину.
      grid.innerHTML = `<div class="rounded-3xl bg-white shadow-card overflow-hidden w-full max-w-xl">
        <iframe src="${esc(wid.widgetUrl)}" title="Отзывы ${esc(wid.name)}" loading="lazy" class="w-full block" style="height:560px;border:0" referrerpolicy="no-referrer-when-downgrade"></iframe>
      </div>`;
    } else { section?.classList.add("hidden"); }
    return;
  }

  const header = `
    <div class="flex items-center justify-between gap-3 mb-4">
      <div class="flex items-center gap-3">
        ${primary.rating ? `<span class="text-3xl font-semibold tracking-tight">${esc(primary.rating)}</span>` : ""}
        <div>
          ${primary.rating ? starRow(String(primary.rating).replace(",", "."), "w-4 h-4") : ""}
          <div class="text-xs text-ink-mute mt-0.5">${esc(primary.name || "Яндекс Карты")}${primary.count ? " · " + esc(primary.count) : ""}</div>
        </div>
      </div>
      <a href="${esc(primary.url || "#")}" target="_blank" rel="noopener" class="btn-soft text-sm shrink-0">Смотреть все отзывы</a>
    </div>`;

  const cardHtml = cards.map((f) => `
    <div class="snap-start shrink-0 w-[280px] sm:w-[340px] rounded-2xl bg-cloud-card shadow-card p-5">
      <div class="flex items-center gap-2">
        <span class="grid place-items-center w-9 h-9 rounded-full bg-brand/10 text-brand text-sm font-semibold shrink-0">${esc((f.author || "•").slice(0, 1))}</span>
        <div class="min-w-0">
          <div class="font-medium text-sm leading-tight truncate">${esc(f.author || "Покупатель")}</div>
          <div class="text-xs text-ink-mute">${esc(f.date || "")}</div>
        </div>
        ${f.rating ? `<span class="ml-auto">${starRow(f.rating, "w-3.5 h-3.5")}</span>` : ""}
      </div>
      <p class="mt-3 text-sm text-ink-soft leading-relaxed">${esc(f.text || "")}</p>
    </div>`).join("");

  grid.innerHTML = header +
    `<div class="flex gap-4 overflow-x-auto snap-x snap-mandatory pb-2 -mx-1 px-1" style="scrollbar-width:thin">${cardHtml}</div>`;
}

// ==== Карта / «Как нас найти» ========================================
function buildYandexMapSrc(locations, mapCfg) {
  if (mapCfg && mapCfg.embedUrl) return mapCfg.embedUrl;
  const z = (mapCfg && mapCfg.zoom) || 16;
  const pts = locations.filter((l) => Number.isFinite(l.lat) && Number.isFinite(l.lon));
  if (pts.length) {
    const center = pts[0];
    const pt = pts.map((l) => `${l.lon},${l.lat},pm2rdm`).join("~");
    return `https://yandex.ru/map-widget/v1/?ll=${center.lon},${center.lat}&z=${z}&pt=${encodeURIComponent(pt)}`;
  }
  // Координат нет — строим карту по адресу (Яндекс сам геокодирует и ставит пин).
  const addr = (locations.find((l) => l.address) || {}).address;
  if (addr) return `https://yandex.ru/map-widget/v1/?text=${encodeURIComponent(addr)}&z=${z}`;
  return "";
}

function renderLocations() {
  const wrap = $("#locations-wrap");
  const section = $("#locations");
  const locs = (window.CONFIG && Array.isArray(CONFIG.locations) ? CONFIG.locations : []).filter(Boolean);
  if (!wrap || !locs.length) { section?.classList.add("hidden"); return; }

  const mapSrc = buildYandexMapSrc(locs, (window.CONFIG && CONFIG.map) || {});
  const pinSvg = `<svg class="w-4 h-4 text-brand shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>`;

  const cards = locs
    .map((l) => {
      const q = encodeURIComponent(l.address || l.name || "");
      return `<a href="https://yandex.ru/maps/?text=${q}" target="_blank" rel="noopener"
        class="block rounded-2xl border border-black/[0.06] p-4 hover:border-brand/40 hover:bg-brand/[0.03] transition">
        <div class="flex items-start gap-2">
          ${pinSvg}
          <div class="min-w-0">
            <div class="font-semibold leading-tight">${esc(l.name || "Магазин")}</div>
            <div class="text-sm text-ink-soft mt-0.5">${esc(l.address || "")}</div>
            ${l.hours ? `<div class="text-xs text-ink-mute mt-1">${esc(l.hours)}</div>` : ""}
          </div>
        </div>
      </a>`;
    })
    .join("");

  const mapHtml = mapSrc
    ? `<iframe src="${esc(mapSrc)}" title="Карта: как нас найти" loading="lazy"
         class="w-full h-full min-h-[320px]" style="border:0" allowfullscreen referrerpolicy="no-referrer-when-downgrade"></iframe>`
    : `<div class="grid place-items-center h-full min-h-[320px] text-ink-mute text-sm p-6 text-center">Укажите координаты магазина в config.js → карта появится здесь</div>`;

  wrap.innerHTML = `<div class="grid md:grid-cols-[1.4fr_1fr]">
    <div class="min-h-[320px] bg-cloud">${mapHtml}</div>
    <div class="p-4 sm:p-5 flex flex-col gap-3 max-h-[460px] overflow-y-auto">${cards}</div>
  </div>`;
}

document.addEventListener("DOMContentLoaded", init);
