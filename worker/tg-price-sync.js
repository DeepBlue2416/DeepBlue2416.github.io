// worker/tg-price-sync.js — сопоставление прайса из Telegram с каталогом.
//
// ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ: один и тот же код должен работать и в воркере (cron),
// и в Node (тесты, ручные прогоны). Поэтому здесь НЕТ ничего специфичного для
// Workers — ни KV, ни fetch, ни HTMLRewriter. Чистые функции над данными.
//
// ГЛАВНЫЙ ПРИНЦИП: этот слой сам цены не пишет. Он готовит ПРЕДЛОЖЕНИЯ
// (proposals) с указанием, что и почему меняется, и прогоняет их через жёсткие
// проверки. Прайс приходит из скрейпинга HTML-страницы, и одна ошибка разбора
// («112 000» → 112) опубликовала бы iPhone за 11 200 ₽ на живой витрине.
//
// С 0.67.0 воркер применяет часть предложений сам (TG_AUTO_APPLY), но только
// то, что отобрал pickAutoApply(): небольшие изменения однозначных позиций при
// здоровом прайсе. Всё необычное по-прежнему ждёт человека на /prices.html.

// ---------------------------------------------------------------------------
// 1. Наценка: зависит от бренда (правила разные, это не единая формула)
// ---------------------------------------------------------------------------
// Правило единое для всех брендов: закупка + наценка, затем округление до
// БЛИЖАЙШЕЙ X990, при ничьей — вверх. Наценка отличается только размером:
// Apple +5000, Samsung +4500.
//
// Про «при ничьей вверх»: Math.round для положительных чисел округляет .5 вверх,
// так что это выполняется само. Но на практике ничья невозможна: цены поставщика
// всегда кратны 100 (проверено на прайсе @OPTMSK77 — 96 из 96 позиций), наценки
// тоже кратны 100, поэтому S = закупка + наценка кратно 100. Ничья до ближайшей
// X990 требует остатка S mod 1000 = 490, а 490 не кратно 100. Итог: остаток
// 0…400 — вниз, 500…900 — вверх, промежуточных случаев не существует.
//
// Учтите: фактическая наценка из-за округления гуляет. При кратности 100 она
// лежит в диапазоне (наценка − 410) … (наценка + 490) — то есть для Apple
// 4590…5490 ₽, для Samsung 4090…4990 ₽. Если нужна гарантия «не ниже
// номинала», замените roundTo990 на ceilTo990 (см. ниже).
const MARKUP_BY_BRAND = { Apple: 5000, Samsung: 4500 };

// Цена по карте = наличные + 15%. Держится в одном месте: значение дублируется
// в samsung-s26-ultra.cjs и в переменной CARD_RATIO у воркера, и расхождение
// между ними даёт разные цены в каталоге и в применённых предложениях.
const CARD_RATIO = 1.15;
const DEFAULT_MARKUP = 5000;

// Ближайшая X990, при ничьей вверх.
const roundTo990 = (v) => Math.round(v / 1000) * 1000 - 10;
// Вариант «всегда вверх»: наценка никогда не опускается ниже номинала.
// Не используется по умолчанию — переключение меняет уже выставленные цены.
const ceilTo990 = (v) => Math.ceil((v - 990) / 1000) * 1000 + 990;

const MARKUP = {
  Apple: (supplier) => roundTo990(supplier + MARKUP_BY_BRAND.Apple),
  Samsung: (supplier) => roundTo990(supplier + MARKUP_BY_BRAND.Samsung),
};
// Наценка по серии важнее наценки по бренду (решение владельца, 2026-12-08):
// iPhone 18 Pro и Pro Max (все 18, кроме базовых) +7 000, «малые» AirPods
// (4, 4 ANC, 5) +4 000. AirPods Pro и Max остаются на общей наценке Apple.
const MARKUP_BY_SERIES = [
  { re: /^iPhone 18 (Pro|Pro Max|Air|Fold)\b/i, add: 7000 },
  { re: /^AirPods [45]\b/i, add: 4000 },
];
function retailFrom(supplier, brand, series) {
  const rule = series ? MARKUP_BY_SERIES.find((r) => r.re.test(String(series))) : null;
  if (rule) return roundTo990(supplier + rule.add);
  const f = MARKUP[brand];
  if (f) return f(supplier);
  return roundTo990(supplier + DEFAULT_MARKUP);
}

// ---------------------------------------------------------------------------
// 2. Цвета: EN из прайса → RU в каталоге, ПО СЕМЕЙСТВАМ
// ---------------------------------------------------------------------------
// Ключевая причина, почему нельзя обойтись одной таблицей: «Black» — это
// «Чёрный титан» для 16 Pro, но просто «Чёрный» для 17-й серии. Таблица
// построена по фактическим значениям p.color из каталога (219 SKU).
const COLOR_BY_SERIES = {
  "iPhone 16 Pro": { black: "Чёрный титан", "black titanium": "Чёрный титан", white: "Белый титан", "white titanium": "Белый титан", natural: "Натуральный титан", "natural titanium": "Натуральный титан", desert: "Пустынный титан", "desert titanium": "Пустынный титан" },
  "iPhone 16 Pro Max": { black: "Чёрный титан", "black titanium": "Чёрный титан", white: "Белый титан", "white titanium": "Белый титан", natural: "Натуральный титан", "natural titanium": "Натуральный титан", desert: "Пустынный титан", "desert titanium": "Пустынный титан" },
  "iPhone Air": { black: "Чёрный", blue: "Небесно-голубой", "sky blue": "Небесно-голубой", white: "Облачный белый", "cloud white": "Облачный белый", gold: "Золотой" },
  "iPhone 17 Pro": { blue: "Синий", "deep blue": "Синий", orange: "Космический оранжевый", "cosmic orange": "Космический оранжевый", silver: "Серебристый" },
  "iPhone 17 Pro Max": { blue: "Синий", "deep blue": "Синий", orange: "Космический оранжевый", "cosmic orange": "Космический оранжевый", silver: "Серебристый" },
  "iPhone 17": { black: "Чёрный", white: "Белый", blue: "Голубой", sage: "Шалфейный", lavender: "Лавандовый" },
  "iPhone 17e": { black: "Чёрный", white: "Белый", pink: "Розовый", "soft pink": "Розовый" },
  "iPhone 16": { black: "Чёрный", white: "Белый", pink: "Розовый", teal: "Бирюзовый", ultramarine: "Ультрамарин" },
  "iPhone 16 Plus": { black: "Чёрный", white: "Белый", pink: "Розовый", teal: "Бирюзовый", ultramarine: "Ультрамарин" },
  "iPhone 16e": { black: "Чёрный", white: "Белый" },
  "iPhone 18 Pro": { black: "Чёрный", burgundy: "Бордовый", glacier: "Ледниковый", silver: "Серебристый" },
  "iPhone 18 Pro Max": { black: "Чёрный", burgundy: "Бордовый", glacier: "Ледниковый", silver: "Серебристый" },
  // Samsung: в каталоге цвета уже по-английски, маппинг почти тождественный.
  "Galaxy S26 Ultra": { black: "Black", white: "White", cobalt: "Cobalt Violet", "cobalt violet": "Cobalt Violet", violet: "Violet", gray: "Gray", grey: "Gray", gold: "Gold" },
};

function mapColor(series, colorEN) {
  if (!colorEN) return null;
  const key = Object.keys(COLOR_BY_SERIES).find((k) => k.toLowerCase() === String(series).toLowerCase());
  const table = key ? COLOR_BY_SERIES[key] : null;
  if (!table) return null;
  return table[String(colorEN).toLowerCase().trim()] || null;
}

// ---------------------------------------------------------------------------
// 3. Модель из прайса → series в каталоге
// ---------------------------------------------------------------------------
const SERIES_ALIAS = {
  "iphone 17 air": "iPhone Air",
  "iphone air": "iPhone Air",
  "galaxy s26 ultra": "Galaxy S26 Ultra",
};
// Мусор, который поставщик ставит в начало строки и который парсер не срезает.
const MODEL_LEAD_JUNK = /^[\s\p{P}\p{S}]+/u;

// Бренд-префиксы, с которых может начинаться полное имя серии в каталоге.
const BRAND_PREFIX = /^(iphone|ipad|apple\s+watch|watch|airpods|macbook|mac\b|galaxy|samsung)/i;

// Из заголовка категории вытаскиваем бренд-слово. Заголовки у поставщика
// выглядят как «IPHONE 17 AIR», «IPHONE 16 PRO MAX», «SAMSUNG GALAXY S26».
function brandFromCategory(category) {
  const c = String(category || "");
  if (/iphone/i.test(c)) return "iPhone";
  if (/ipad/i.test(c)) return "iPad";
  if (/watch/i.test(c)) return "Apple Watch";
  if (/airpods/i.test(c)) return "AirPods";
  if (/macbook/i.test(c)) return "MacBook";
  if (/galaxy|samsung/i.test(c)) return "Galaxy";
  return null;
}

// Название серии из строки прайса.
//
// Поставщик выносит модель в ЗАГОЛОВОК сообщения, а в строках товара оставляет
// только «хвост»: «IPHONE 17 AIR» + «17 Air 256GB Black 🇯🇵 — 75 500». Поэтому
// строка сама по себе даёт серию «17 Air», которой в каталоге нет, и раньше
// такой прайс не сопоставлялся вообще (0 из 51 строки). Достраиваем имя
// бренд-словом из заголовка, если в строке его нет.
function mapSeries(modelRaw, category) {
  if (!modelRaw) return null;
  let s = String(modelRaw).replace(MODEL_LEAD_JUNK, "").replace(/\s+/g, " ").trim();
  if (!s) return null;

  if (!BRAND_PREFIX.test(s)) {
    const brand = brandFromCategory(category);
    // Без заголовка достраивать нечем: строка вида «17 Air» останется как есть
    // и честно не сопоставится, вместо того чтобы угадывать бренд.
    if (brand) s = `${brand} ${s}`;
  }

  const low = s.toLowerCase();
  if (SERIES_ALIAS[low]) return SERIES_ALIAS[low];
  return s;
}

// ---------------------------------------------------------------------------
// 4. Флаг региона → SIM
// ---------------------------------------------------------------------------
// ⚠️ ВНИМАНИЕ: в проекте ДВЕ несовпадающие версии этого маппинга:
//   worker/index.js FLAG_SIM:   🇭🇰 → "SIM + eSIM", 🇨🇳 → "SIM"
//   scripts/price-update.cjs:   HK/CN → "2 eSIM"
// Какая верна — вопрос к вам (см. отчёт). Здесь таблица ОДНА, и она источник
// истины для обоих путей; пока выставлено по worker/index.js.
// Отдельно: для Samsung число слотов задаёт суффикс кода модели (/DS), а НЕ флаг,
// поэтому для Samsung флаг даёт только регион — см. simFor().
// Комплектация SIM по стране поставки. ЗАВИСИТ ОТ ПОКОЛЕНИЯ — плоская таблица
// «флаг → SIM» неверна в принципе, Apple меняет конфигурации от серии к серии.
// Проверено по открытым источникам (сентябрь 2026):
//
//   iPhone 14 / 15 / 16:
//     США            — только eSIM (началось с iPhone 14)
//     Япония, ОАЭ    — nano-SIM + eSIM («Global»-версия для Японии, Европы, арабских стран)
//     Индия, Корея   — nano-SIM + eSIM (вся Азия, кроме Японии и Китая)
//     Гонконг, Китай — ДВА физических nano-SIM, eSIM нет
//
//   iPhone 17 / 17 Pro / 17 Pro Max:
//     США, Япония, ОАЭ, Канада, Мексика и страны Персидского залива — только eSIM
//       (Япония и ОАЭ ПЕРЕШЛИ на eSIM-only именно в 17-й серии — для 16-й они были SIM + eSIM)
//     Гонконг, Корея, Европа, остальная Азия — nano-SIM + eSIM
//     Материковый Китай — два физических nano-SIM, eSIM нет
//
//   iPhone Air — только eSIM во ВСЕХ регионах, физического лотка нет ни в одной версии.
//
//   iPhone 17e — по прайсу идёт с 🇮🇳 и 🇯🇵; считаем как 17-ю серию,
//     но данных по нему меньше всего, поэтому строки уйдут на ручной выбор.
//
// Метки берём из оси каталога, где «2 eSIM» = eSIM-only (два профиля, лотка нет),
// а «SIM + eSIM» = один физический nano-SIM + eSIM. Для eSIM-only регионов ставим
// именно «2 eSIM»: все iPhone без лотка (с 14-й серии) держат два профиля eSIM.
//
// Samsung здесь не участвует: у него комплектацию задаёт индекс кода модели (/DS).
const SIM_BY_GEN_FLAG = {
  // Поколения, где Япония и ОАЭ ещё с физическим слотом.
  legacy: {
    "🇺🇸": "2 eSIM",
    "🇯🇵": "SIM + eSIM",
    "🇦🇪": "SIM + eSIM",
    "🇮🇳": "SIM + eSIM",
    "🇰🇷": "SIM + eSIM",
    "🇰🇿": "SIM + eSIM",
    "🇹🇭": "SIM + eSIM",
    "🇭🇰": "2 SIM",
    "🇨🇳": "2 SIM",
    // Добавлено под второго поставщика: до 17-й серии eSIM-only была только
    // американская версия, Канада, Европа и Индонезия шли с лотком.
    "🇨🇦": "SIM + eSIM",
    "🇪🇺": "SIM + eSIM",
    "🇮🇩": "SIM + eSIM",
  },
  // 17-я серия: Япония и ОАЭ стали eSIM-only, Гонконг — гибрид.
  gen17: {
    "🇺🇸": "2 eSIM",
    "🇯🇵": "2 eSIM",
    "🇦🇪": "2 eSIM",
    "🇨🇦": "2 eSIM",
    "🇲🇽": "2 eSIM",
    "🇮🇳": "SIM + eSIM",
    "🇰🇷": "SIM + eSIM",
    "🇰🇿": "SIM + eSIM",
    "🇹🇭": "SIM + eSIM",
    "🇭🇰": "SIM + eSIM",
    "🇨🇳": "2 SIM",
    "🇪🇺": "SIM + eSIM",
    "🇮🇩": "SIM + eSIM",
  },
};
// 🇷🇺 в таблицах нет намеренно: что поставщик продаёт под этим флагом, неизвестно
// (в прайсе от 05.10.2026 такие строки стоят вдвое дешевле соседних). Строка без
// комплектации уходит оператору на ручной выбор, а цену дополнительно ловит
// проверка на выброс внутри прайса, см. priceOutliers().

// Какую таблицу применять к серии. iPhone Air — особый случай: eSIM-only везде,
// флаг на комплектацию не влияет вообще.
function simTableFor(series) {
  const s = String(series || "");
  if (/iPhone Air/i.test(s)) return "air";
  // 17-я и 18-я серии: одна и та же таблица (Япония, ОАЭ, Канада, Мексика — eSIM-only).
  if (/iPhone 1[78]/i.test(s)) return "gen17";
  return "legacy";
}

const FLAG_REGION = {
  "🇦🇪": "🇦🇪 ОАЭ",
  "🇰🇿": "🇰🇿 Казахстан",
  "🇹🇭": "🇹🇭 Таиланд",
};

function simFor(offer, brand, series) {
  // 1) Поставщик указал комплектацию прямо в строке («2Sim», «eSim») — это
  //    факт, а не вывод, поэтому приоритет выше флага и кода модели.
  if (offer.sim) {
    // Перевод словаря поставщика в нашу ось. Поставщик пишет «eSim», имея в
    // виду аппарат БЕЗ физического лотка; у нас такая комплектация называется
    // «2 eSIM» (все eSIM-only iPhone с 14-й серии держат два профиля), а метка
    // «eSIM» у iPhone после переименования не используется вовсе.
    // Часы не трогаем: у Apple Watch «eSIM» — верная и единственная метка.
    if (offer.sim === "eSIM" && /iPhone/i.test(String(series || ""))) return "2 eSIM";
    return offer.sim;
  }
  // 2) Samsung: число слотов задаёт индекс кода модели (/DS), а не страна.
  if (brand === "Samsung" && offer.modelCode && /\/DS\b/i.test(offer.modelCode)) {
    return "2 SIM + eSIM";
  }
  // 2б) Samsung без кода модели в строке («S26 Ultra 12/256Gb Black 🇦🇪»). Флаг
  //    здесь не таблица iPhone: S-серия для ОАЭ, Казахстана и Таиланда это
  //    глобальная версия /DS (два nano-SIM + eSIM), так она и заведена в
  //    каталоге. Раньше такие строки шли по таблице iPhone, получали
  //    «SIM + eSIM» и не находили свои позиции. Страны, которых нет в
  //    FLAG_REGION (🇬🇹, 🇵🇦…), не угадываем: строка уходит на ручной выбор.
  if (brand === "Samsung") return offer.flag && FLAG_REGION[offer.flag] ? "2 SIM + eSIM" : null;
  // 3) iPhone Air — eSIM-only во всех регионах, флаг не важен.
  const table = simTableFor(series);
  if (table === "air") return "2 eSIM";
  // 4) Иначе — по стране поставки с учётом поколения.
  if (!offer.flag) return null;
  return SIM_BY_GEN_FLAG[table][offer.flag] || null;
}

// ---------------------------------------------------------------------------
// 5. Сопоставление одной строки прайса с SKU каталога
// ---------------------------------------------------------------------------
// Сопоставляем СТРОГО по модель+память+цвет+SIM(+регион). Никакого «похожего»
// подбора: неоднозначность возвращается как причина отказа, а не разрешается
// угадыванием. Цена — не то поле, где стоит проявлять инициативу.
function matchOffer(offer, products) {
  let series = mapSeries(offer.model, offer.category);
  if (!series) return { ok: false, reason: "не разобрана модель" };

  // Скрытые позиции в предложения не попадают: это товары не в продаже, и
  // строки по ним только замусорили бы список на проверку. Когда позицию
  // вернут в продажу, цена подтянется следующей же синхронизацией.
  // Скрытые варианты участвуют в подборе, чтобы строка прайса не «переехала»
  // в соседний видимый вариант, когда её собственный вариант просто скрыт.
  // Регистр в прайсе плавает («18 pro max»), поэтому сравниваем без учёта регистра.
  const low = String(series).toLowerCase();
  // Б/у и витринные позиции из сопоставления исключаем: прайс поставщика —
  // это закупка новых устройств, и подставить её в цену подержанного значило
  // бы переписать цену, выставленную вручную.
  const poolAll = products.filter((p) => String(p.series).toLowerCase() === low && !p.condition);
  if (!poolAll.length) return { ok: false, reason: `модели «${series}» нет в каталоге` };
  if (!poolAll.some((p) => !p.hidden)) return { ok: false, reason: `модель «${series}» скрыта на сайте` };
  // Дальше работаем с названием серии в том виде, как оно записано в каталоге:
  // от него зависят словарь цветов и таблица SIM по поколению.
  series = poolAll[0].series;
  const pool0 = poolAll;

  const brand = pool0[0].brand || "Apple";
  // Цвет: сначала таблица EN→RU, затем — прямое совпадение с тем, что уже лежит
  // в каталоге (поставщик иногда пишет цвет по-русски, и тогда перевод не нужен).
  const catalogColors = [...new Set(pool0.map((p) => p.color).filter(Boolean))];
  const color =
    mapColor(series, offer.color) ||
    catalogColors.find((c) => c.toLowerCase() === String(offer.color || "").toLowerCase()) ||
    null;
  if (offer.color && !color) {
    return { ok: false, reason: `цвет «${offer.color}» не сопоставлен для «${series}» (есть: ${catalogColors.join(", ")})` };
  }

  const sim = simFor(offer, brand, series);
  const region = offer.flag ? FLAG_REGION[offer.flag] : null;

  // missing — чего именно не хватило в каталоге, в машинном виде. По нему
  // planNewVariants() предлагает завести недостающий вариант, не разбирая текст причины.
  const missing = { series, brand, storage: offer.storage || null, color, sim };
  let pool = pool0;
  if (offer.storage) pool = pool.filter((p) => p.storage === offer.storage);
  if (!pool.length) return { ok: false, reason: `нет объёма «${offer.storage}» у «${series}»`, missing };
  if (color) pool = pool.filter((p) => p.color === color);
  if (!pool.length) return { ok: false, reason: `нет цвета «${color}» у «${series}» ${offer.storage || ""}`.trim(), missing };
  if (region) {
    const byReg = pool.filter((p) => p.region === region);
    if (byReg.length) pool = byReg;
  }

  // Комплектация. Если флаг однозначно задал SIM, а такой комплектации в
  // каталоге нет — строку НЕ подставляем в соседний вариант: цены «2 eSIM»
  // и «SIM + eSIM» различаются, и японская закупка перебила бы индийскую
  // (минимум при дублях). Такая строка уходит в «Не сопоставлено» с понятной
  // причиной. На выбор оператору отдаём только строки без комплектации.
  let note = null;
  if (sim) {
    pool = pool.filter((p) => p.sim === sim);
    if (!pool.length) {
      return { ok: false, reason: `нет комплектации «${sim}» у «${series}» ${offer.storage || ""} ${color || ""}`.replace(/\s+/g, " ").trim(), missing };
    }
  } else {
    note = "в прайсе не указана комплектация — выберите вариант вручную";
  }

  // Всё подходящее скрыто — цену не предлагаем (товар не в продаже), но и
  // в соседний видимый вариант её не подставляем.
  const visible = pool.filter((p) => !p.hidden);
  if (!visible.length) {
    return { ok: false, reason: `вариант скрыт на сайте: «${series}» ${offer.storage || ""} ${color || ""} ${sim || ""}`.replace(/\s+/g, " ").trim() };
  }
  pool = visible;

  // Один кандидат — обычное однозначное сопоставление.
  if (pool.length === 1) {
    return { ok: true, products: pool, brand, series, color, sim, region, note };
  }
  // Несколько — предложение на каждый, оператор отметит галочкой нужный.
  return { ok: true, products: pool, brand, series, color, sim, region, note, ambiguous: true };
}

// ---------------------------------------------------------------------------
// 6. Проверки безопасности
// ---------------------------------------------------------------------------
// Защита от ошибок разбора и от «шального» прайса. Любое предложение, не
// прошедшее проверку, помечается blocked и НЕ применяется даже в авторежиме.
const GUARDS = {
  minRetail: 10000,      // дешевле — почти наверняка потерянный разряд
  maxRetail: 500000,     // дороже — лишний разряд
  maxDeltaPct: 25,       // резкий скачок цены требует глаз человека
};

function guard(product, retail, g = GUARDS) {
  if (!Number.isFinite(retail)) return "цена не число";
  if (retail < g.minRetail) return `цена ${retail} ₽ ниже порога ${g.minRetail} ₽ (похоже на потерянный разряд)`;
  if (retail > g.maxRetail) return `цена ${retail} ₽ выше порога ${g.maxRetail} ₽ (похоже на лишний разряд)`;
  const old = Number(product.priceCash) || 0;
  if (old > 0) {
    const delta = Math.abs(retail - old) / old * 100;
    if (delta > g.maxDeltaPct) {
      return `отклонение ${delta.toFixed(1)}% от текущей ${old} ₽ — больше порога ${g.maxDeltaPct}%`;
    }
  }
  return null;
}

// Выбросы ВНУТРИ прайса. Проверка guard() сравнивает новую цену с текущей ценой
// товара, поэтому бессильна, когда текущей цены нет (новая позиция), и срабатывает
// на пределе, когда она устарела. Здесь строка сравнивается с соседями по самому
// прайсу: та же модель и тот же объём памяти у других цветов и регионов.
// Примеры из прайса от 05.10.2026: «iPhone 18 Pro Max 1Tb Burgundy 🇰🇷 – 21 000 ₽»
// при соседних 177–200 тыс. и «iPhone 16 Pro 512Gb Black 🇷🇺 – 44 400 ₽».
// Порог 0,75: разброс между регионами у одной модели на практике не больше 15%.
const OUTLIER_RATIO = 0.75;
const OUTLIER_MIN_GROUP = 3;
function priceOutliers(prices) {
  const groups = new Map();
  const keyOf = (o) => `${String(mapSeries(o.model, o.category) || "").toLowerCase()}||${o.storage || ""}`;
  for (const o of prices || []) {
    const k = keyOf(o);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(o);
  }
  const out = new Map();
  for (const list of groups.values()) {
    if (list.length < OUTLIER_MIN_GROUP) continue;
    const sorted = list.map((o) => o.price).sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    for (const o of list) {
      if (o.price < median * OUTLIER_RATIO) {
        const pct = Math.round((1 - o.price / median) * 100);
        out.set(o, `закупка ${o.price} ₽ на ${pct}% ниже остальных строк этой модели и объёма в прайсе (медиана ${Math.round(median)} ₽): опечатка или особая позиция`);
      }
    }
  }
  return out;
}

// Пометки поставщика у товара не в заводском состоянии. Кириллица намеренно:
// английское «Active Band» у часов Pixel сюда не попадает.
const NOT_NEW_RE = /поврежд|без\s+коробк|(пред)?актив|витрин|уценк|б\/у|\bused\b|refurb/i;

// ---------------------------------------------------------------------------
// 7. Сборка предложений
// ---------------------------------------------------------------------------
// Возвращает { proposals, unmatched, stats }. НИЧЕГО не мутирует.
// Применение — отдельным шагом (applyProposals), по явному решению оператора.
function buildProposals(prices, catalog, opts = {}) {
  const g = { ...GUARDS, ...(opts.guards || {}) };
  const products = (catalog && catalog.products) || [];
  const proposals = [];
  const unmatched = [];
  const seen = new Set();
  const outliers = priceOutliers(prices);

  for (const offer of prices || []) {
    // Повреждённая коробка, предактив, витрина, уценка: такой товар магазин не
    // продаёт (только запечатанные и неактивированные), а его цена ниже обычной.
    // Без этой проверки строка «(📦 повреждена)» как более дешёвый дубль
    // вытеснила бы нормальную цену той же модели.
    if (NOT_NEW_RE.test(String(offer.sourceLine || offer.model || ""))) {
      unmatched.push({ offer, reason: "не новый запечатанный товар (повреждённая коробка, актив, витрина или уценка)", missing: null });
      continue;
    }
    const m = matchOffer(offer, products);
    if (!m.ok) {
      unmatched.push({ offer, reason: m.reason, missing: m.missing || null });
      continue;
    }

    const retail = retailFrom(offer.price, m.brand, m.series);

    // Кандидатов может быть несколько: комплектация в прайсе не указана либо
    // указанной в каталоге нет. Тогда предложение создаётся на КАЖДЫЙ вариант
    // и помечается ambiguous — оператор отметит нужный. Раньше такая строка
    // просто отбрасывалась, и цена терялась.
    for (const prod of m.products) {
      const blocked = outliers.get(offer) || guard(prod, retail, g);
      const old = Number(prod.priceCash) || 0;

      // Дубликат в прайсе (поставщик часто повторяет позицию): берём
      // минимальную закупку, но факт дубля показываем оператору.
      if (seen.has(prod.id)) {
        const prev = proposals.find((x) => x.id === prod.id);
        if (prev) {
          // Из дублей берём меньшую закупку, но НЕ ценой блокировки: строка-выброс
          // («21 000 ₽» вместо 210 000) иначе вытеснила бы нормальную и оставила
          // позицию без цены. Нормальная строка всегда сильнее заблокированной.
          const better = prev.blocked ? !blocked || retail < prev.retail : !blocked && retail < prev.retail;
          if (better) {
            prev.retail = retail;
            prev.supplier = offer.price;
            prev.blocked = blocked || null;
            prev.deltaPct = old > 0 ? Number((((retail - old) / old) * 100).toFixed(1)) : null;
            prev.sourceLine = offer.sourceLine || prev.sourceLine;
          }
          prev.duplicates += 1;
        }
        continue;
      }
      seen.add(prod.id);

      proposals.push({
        id: prod.id,
        label: `${m.series} ${prod.storage || ""} ${prod.color}${prod.region ? " " + prod.region : ""}`.replace(/\s+/g, " ").trim(),
        sim: prod.sim,
        supplier: offer.price,
        retail,
        oldPrice: old,
        deltaPct: old > 0 ? Number((((retail - old) / old) * 100).toFixed(1)) : null,
        brand: m.brand,
        blocked: blocked || null,
        ambiguous: !!m.ambiguous,
        note: m.note || null,
        // Сколько раз позиция встретилась в прайсе. Объявляем сразу, а не
        // дописываем позже: иначе поле отсутствует в типе объекта и правки
        // вида prev.duplicates не проходят проверку анализатором.
        duplicates: 1,
        sourceLine: offer.sourceLine || null,
      });
    }
  }

  // Предложений может быть БОЛЬШЕ, чем строк прайса: когда комплектация не
  // определилась, на одну строку создаётся вариант на каждый подходящий SKU.
  // Поэтому строки прайса и предложения считаем отдельно, иначе в отчёте
  // появляются бессмысленные «103% сопоставлено».
  const applicable = proposals.filter((p) => !p.blocked && !p.ambiguous);
  return {
    proposals,
    unmatched,
    stats: {
      parsed: (prices || []).length,
      matchedLines: (prices || []).length - unmatched.length,
      proposals: proposals.length,
      applicable: applicable.length,
      ambiguous: proposals.filter((p) => p.ambiguous).length,
      blocked: proposals.filter((p) => p.blocked).length,
      unmatched: unmatched.length,
      // Строки по товарам, которых в каталоге нет вовсе (пылесосы, Xiaomi,
      // колонки у поставщика-универсала): для оценки «сменился ли формат»
      // их считать нельзя, иначе тревога висела бы постоянно.
      relevant: (prices || []).length - unmatched.filter((u) => /нет в каталоге|не разобрана модель/.test(u.reason || "")).length,
    },
  };
}

// ---------------------------------------------------------------------------
// 7а. Недостающие варианты
// ---------------------------------------------------------------------------
// Поставщик привозит комплектации, которых в каталоге нет: японский iPhone 18
// («2 eSIM»), китайский с двумя SIM, новый объём памяти. Строка прайса по такой
// позиции уходит в «Не сопоставлено», и цену некуда применить. Заводить каждый
// вариант руками в CRM долго (в прайсе от 05.10.2026 таких 40), поэтому вариант
// собирается копированием соседнего: та же модель и тот же цвет (от них зависят
// фото и характеристики), меняются память, комплектация SIM и цена.
//
// Что НЕ заводится:
//   • строка без комплектации (неизвестный флаг): неясно, какой вариант создавать;
//   • цвет, которого у модели в каталоге нет: для него нет фотографий;
//   • строка-выброс по цене, см. priceOutliers();
//   • цена вне границ GUARDS.
// Функция ничего не меняет: возвращает список новых товаров и причины пропусков.
// Решение принимает оператор на странице прайса, как и с ценами.
const SIM_SPECS = {
  "2 eSIM": { "Формат SIM-карт": "eSIM", "Количество SIM-карт, шт": "2 (eSIM)", "Поддержка eSIM": "да" },
  "SIM + eSIM": { "Формат SIM-карт": "Nano-SIM, eSIM", "Количество SIM-карт, шт": "2 (Nano-SIM + eSIM)", "Поддержка eSIM": "да" },
  "2 SIM": { "Формат SIM-карт": "Nano-SIM", "Количество SIM-карт, шт": "2 (Nano-SIM)", "Поддержка eSIM": "нет" },
  "2 SIM + eSIM": { "Формат SIM-карт": "Nano-SIM, eSIM", "Количество SIM-карт, шт": "3 (2 Nano-SIM + eSIM)", "Поддержка eSIM": "да" },
};
const ID_TRANSLIT = { а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya" };
const idSlug = (s) => String(s || "").toLowerCase().replace(/[а-яё]/g, (c) => ID_TRANSLIT[c] ?? "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const storageGb = (label) => {
  const m = String(label || "").match(/([\d.]+)\s*(ГБ|ТБ)/);
  return m ? parseFloat(m[1]) * (m[2] === "ТБ" ? 1024 : 1) : 0;
};

function planNewVariants(prices, catalog, opts = {}) {
  const g = { ...GUARDS, ...(opts.guards || {}) };
  const ratio = Number(opts.cardRatio) > 1 ? Number(opts.cardRatio) : CARD_RATIO;
  const products = (catalog && catalog.products) || [];
  const { unmatched } = buildProposals(prices, catalog, opts);
  const outliers = priceOutliers(prices);
  const ids = new Set(products.map((p) => p.id));
  const planned = new Map();
  const skipped = [];
  const skip = (u, reason) => skipped.push({ sourceLine: u.offer.sourceLine || null, reason });

  for (const u of unmatched) {
    const m = u.missing;
    if (!m) continue; // модели нет в каталоге, она скрыта или не разобрана: это не про варианты
    if (!m.sim) { skip(u, "комплектация SIM не определена (неизвестный флаг)"); continue; }
    if (!m.color || !m.storage) { skip(u, "в строке нет цвета или объёма памяти"); continue; }
    if (outliers.has(u.offer)) { skip(u, outliers.get(u.offer)); continue; }

    const same = products.filter((p) => p.series === m.series && !p.condition && p.color === m.color);
    if (!same.length) { skip(u, `цвета «${m.color}» у «${m.series}» в каталоге нет: нужны фото, заведите в CRM`); continue; }
    // Образец: тот же объём, иначе ближайший по объёму; видимый лучше скрытого.
    const want = storageGb(m.storage);
    const tpl = same.slice().sort((a, b) =>
      Math.abs(storageGb(a.storage) - want) - Math.abs(storageGb(b.storage) - want) ||
      (a.hidden ? 1 : 0) - (b.hidden ? 1 : 0))[0];

    const retail = retailFrom(u.offer.price, m.brand, m.series);
    if (!Number.isFinite(retail) || retail < g.minRetail || retail > g.maxRetail) { skip(u, `цена ${retail} ₽ вне допустимых границ`); continue; }

    const key = [m.series, m.storage, m.color, m.sim].join("||");
    const prev = planned.get(key);
    if (prev) {
      // Один и тот же вариант у поставщика из двух стран (Япония и ОАЭ): берём меньшую закупку.
      prev.duplicates += 1;
      if (retail < prev.product.priceCash) {
        prev.product.priceCash = retail;
        prev.product.priceCard = Math.round((retail * ratio) / 10) * 10;
        prev.supplier = u.offer.price;
        prev.sourceLine = u.offer.sourceLine || null;
      }
      continue;
    }

    const p = JSON.parse(JSON.stringify(tpl));
    let id = [p.category, m.series, m.color, m.storage, m.sim].map(idSlug).filter(Boolean).join("-");
    for (let n = 2; ids.has(id); n++) id = id.replace(/(-v\d+)?$/, `-v${n}`);
    ids.add(id);
    p.id = id;
    p.storage = m.storage;
    p.sim = m.sim;
    p.priceCash = retail;
    p.priceCard = Math.round((retail * ratio) / 10) * 10;
    // Вариант есть в прайсе поставщика, значит его можно привезти. «В наличии»
    // ставит только человек; предзаказ новинки сохраняем как у образца.
    p.status = tpl.status === "preorder" ? "preorder" : "on_order";
    p.badge = "";
    delete p.hidden;
    delete p.priceEstimated;
    if (p.specs && typeof p.specs === "object") {
      if ("Встроенная память" in p.specs) p.specs["Встроенная память"] = m.storage;
      for (const [k, v] of Object.entries(SIM_SPECS[m.sim] || {})) if (k in p.specs) p.specs[k] = v;
    }
    planned.set(key, {
      product: p,
      afterId: tpl.id,
      label: `${m.series} ${m.storage} ${m.color}`,
      supplier: u.offer.price,
      sourceLine: u.offer.sourceLine || null,
      duplicates: 1,
    });
  }
  return { add: [...planned.values()], skipped };
}

// Вставляет запланированные варианты в КОПИЮ каталога, каждый сразу после образца,
// чтобы в CRM и на витрине он стоял рядом с соседними комплектациями.
function addVariants(catalog, plan) {
  const next = JSON.parse(JSON.stringify(catalog));
  const have = new Set(next.products.map((p) => p.id));
  let added = 0;
  for (const it of plan.add || []) {
    if (have.has(it.product.id)) continue;
    const i = next.products.findIndex((p) => p.id === it.afterId);
    next.products.splice(i >= 0 ? i + 1 : next.products.length, 0, it.product);
    have.add(it.product.id);
    added++;
  }
  next.meta = next.meta || {};
  next.meta.updatedAt = new Date().toISOString().slice(0, 10);
  return { catalog: next, added };
}

// ---------------------------------------------------------------------------
// 8. Применение
// ---------------------------------------------------------------------------
// Мутирует КОПИЮ каталога и возвращает её. Применяет только незаблокированные
// предложения; ids (если передан) дополнительно ограничивает набор — так CRM
// может применить выборочно, галочками.
// overrides — { id: цена }: цена, вручную исправленная оператором в CRM.
// Ручная правка СИЛЬНЕЕ блокировки guard'ом: если человек посмотрел на позицию
// и сам вписал цифру, он берёт ответственность на себя — незачем ему мешать.
// Но проверку на вменяемость числа оставляем: опечатка в поле ввода так же
// возможна, как ошибка разбора.
function applyProposals(catalog, proposals, ids, overrides, cardRatio) {
  const next = JSON.parse(JSON.stringify(catalog));
  const byId = new Map(next.products.map((p) => [p.id, p]));
  const allow = ids ? new Set(ids) : null;
  const ov = overrides || {};
  const ratio = Number(cardRatio) > 1 ? Number(cardRatio) : CARD_RATIO;
  let applied = 0;
  const rejected = [];

  for (const pr of proposals) {
    if (allow && !allow.has(pr.id)) continue;
    const manual = Object.prototype.hasOwnProperty.call(ov, pr.id);
    const price = manual ? Math.round(Number(ov[pr.id])) : pr.retail;

    if (!manual && pr.blocked) continue;
    if (!Number.isFinite(price) || price < GUARDS.minRetail || price > GUARDS.maxRetail) {
      rejected.push({ id: pr.id, price, reason: "цена вне допустимых границ" });
      continue;
    }

    const p = byId.get(pr.id);
    if (!p) { rejected.push({ id: pr.id, reason: "SKU не найден в каталоге" }); continue; }
    p.priceCash = price;
    // Цена по карте пересчитывается по конвенции магазина, а не копируется:
    // иначе ручная правка наличных сломала бы соотношение.
    p.priceCard = Math.round((price * ratio) / 10) * 10;
    applied++;
  }
  next.meta = next.meta || {};
  next.meta.updatedAt = new Date().toISOString().slice(0, 10);
  return { catalog: next, applied, rejected };
}

// ---------------------------------------------------------------------------
// 9. Автоприменение: что можно поставить на витрину без человека
// ---------------------------------------------------------------------------
// Правила (пороги переопределяются из переменных воркера):
//  - прайс в целом здоров: сопоставилось не меньше половины строк по моделям
//    каталога (иначе поставщик сменил формат, и верить разбору нельзя);
//  - выкладка свежая: не старше maxAgeHours (вчерашний прайс не повод
//    переписывать цены, выставленные сегодня руками);
//  - позиция однозначная (ambiguous: строка подходит к нескольким вариантам),
//    не заблокирована проверками и у неё уже есть цена в каталоге;
//  - изменение не больше maxDeltaPct в любую сторону;
//  - нет массового сдвига: если у десятка и больше позиций медиана изменения
//    больше maxMedianPct, это скорее сбой (другая валюта, другой формат,
//    поставщик поменял наценку), и не применяется ничего.
// Всё, что не прошло, остаётся в предложениях на /prices.html.
const AUTO = { maxDeltaPct: 10, minMatchShare: 0.5, maxAgeHours: 48, maxMedianPct: 7 };

function pickAutoApply(result, opts = {}) {
  const o = { ...AUTO, ...opts };
  const stats = (result && result.stats) || {};
  const skip = { big: [], ambiguous: [], blocked: [], noBase: [] };
  const out = (reason, picked = []) => ({ ids: picked.map((p) => p.id), picked, skip, reason });
  const relevant = stats.relevant != null ? stats.relevant : stats.parsed;
  if (!relevant || (stats.matchedLines || 0) / relevant < o.minMatchShare) {
    return out(`сопоставлено ${stats.matchedLines || 0} строк из ${relevant || 0} по моделям каталога: похоже, у поставщика сменился формат`);
  }
  if (o.newestAt && Date.now() - o.newestAt > o.maxAgeHours * 3600 * 1000) {
    return out(`последняя выкладка прайса старше ${o.maxAgeHours} ч`);
  }
  const picked = [];
  for (const p of (result && result.proposals) || []) {
    if (p.retail === p.oldPrice) continue;
    if (p.blocked) { skip.blocked.push(p); continue; }
    if (p.ambiguous) { skip.ambiguous.push(p); continue; }
    if (!(p.oldPrice > 0) || p.deltaPct == null) { skip.noBase.push(p); continue; }
    if (Math.abs(p.deltaPct) > o.maxDeltaPct) { skip.big.push(p); continue; }
    picked.push(p);
  }
  if (picked.length >= 10) {
    const d = picked.map((p) => Math.abs(p.deltaPct)).sort((a, b) => a - b);
    const med = d[Math.floor(d.length / 2)];
    if (med > o.maxMedianPct) return out(`цены сдвинулись разом, в среднем на ${med}%: похоже на сбой разбора или смену наценки поставщика`);
  }
  return out(null, picked);
}

export { AUTO, pickAutoApply, NOT_NEW_RE, priceOutliers, planNewVariants, addVariants, MARKUP, MARKUP_BY_SERIES, retailFrom, COLOR_BY_SERIES, mapColor, mapSeries, SIM_BY_GEN_FLAG, simTableFor, FLAG_REGION, simFor, matchOffer, GUARDS, guard, buildProposals, applyProposals };
