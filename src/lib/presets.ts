// Встроенные пресеты миров: позволяют в один клик развернуть продуманную
// кампанию с персонажами, психологическими границами, скрытыми характеристиками,
// навыками, гардеробом, магазином, комбо, стартовыми отношениями, химией и
// ветвящимся сценарием (флоу).
//
// Главный флагманский пресет — «Бархатная полночь» (velvet_midnight):
// психологически реалистичная взрослая история о соблазнении, ревности,
// старых чувствах и цене выбора на закрытом уикенде в бутик-отеле «Соларис».

import { getDb } from "@/db";
import {
  addGarmentToCharacter,
  createAttribute,
  createCharacter,
  createClothingSlot,
  createCombo,
  createFlow,
  createGarment,
  createPlace,
  createProduct,
  createScene,
  createSkill,
  createTool,
  createValidationSchema,
  listProviders,
  setChemistry,
  setRelation,
  snapshotSceneRelations,
} from "@/db/queries";
import { getEngine } from "@/lib/engine/engine";
import type { Boundary, FlowGraph, ToolEffect, ToolOutcome } from "@/lib/types";

/** Метаданные пресета для витрины (строго БЕЗ спойлеров скрытых целей и твистов!). */
export interface WorldPresetMeta {
  id: string;
  title: string;
  tagline: string;
  /** Атмосферная завязка «как на обложке» — без спойлеров сюжетных тайн */
  teaser: string;
  genre: string;
  emoji: string;
  castPreview: { name: string; emoji: string; role: string }[];
  actsCount: number;
  recommendedModel: string;
  /** Можно ли играть самому за главного героя */
  supportsHumanPlay: boolean;
  /** Имя главного героя, которым управляет игрок в режиме «Играть самому» */
  protagonistName: string;
}

/** Результат установки пресета в БД. */
export interface InstallPresetResult {
  presetId: string;
  entrySceneId: number;
  flowId: number;
  protagonistId: number;
  created: {
    characters: number;
    tools: number;
    scenes: number;
    places: number;
    garments: number;
    products: number;
    combos: number;
  };
}

/** Каталог встроенных миров, доступных в приложении. */
export const WORLD_PRESETS: WorldPresetMeta[] = [
  {
    id: "velvet_midnight",
    title: "Бархатная полночь",
    tagline: "Бутик-отель «Соларис» · Соблазнение, интрига и выбор",
    teaser:
      "Тёплый сентябрьский вечер на закрытой прибрежной вилле. Ты приезжаешь на приём ради женщины, с которой год назад всё оборвалось на полуслове — но сегодня рядом с ней влиятельный хозяин вечера, а из полумрака диджейского пульта за тобой уже наблюдает та, кто не любит скучных правил. Деньги здесь не покупают главного: решают взгляд, искренность, умение читать границы и вовремя сделанный шаг.",
    genre: "Романтика · Психологическая драма · 18+",
    emoji: "🌙",
    castPreview: [
      { name: "Артём", emoji: "🧑", role: "Ты · архитектор, 30" },
      { name: "Ева", emoji: "👩", role: "Арт-директор, 28" },
      { name: "Ника", emoji: "💃", role: "Фотограф и DJ, 26" },
      { name: "Глеб", emoji: "🤵", role: "Совладелец виллы, 36" },
    ],
    actsCount: 3,
    recommendedModel: "deepseek/deepseek-v4.1-flash-1214",
    supportsHumanPlay: true,
    protagonistName: "Артём",
  },
];

/**
 * Полная очистка игрового мира (все сущности кроме провайдеров и системных
 * настроек сети/промптов) перед чистой установкой пресета.
 */
function wipeWorldKeepProviders(): void {
  const db = getDb();
  // Останавливаем все бегущие сцены в памяти, чтобы фоновые циклы не писали в очищенную БД
  const sceneRows = db.prepare("SELECT id FROM scenes").all() as unknown as { id: number | bigint }[];
  const engine = getEngine();
  for (const r of sceneRows) {
    engine.forget(Number(r.id));
  }
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec(`
      DELETE FROM flow_run_visits;
      DELETE FROM flow_run_progress;
      DELETE FROM flow_runs;
      DELETE FROM flows;
      DELETE FROM tool_requests;
      DELETE FROM offers;
      DELETE FROM scene_blocks;
      DELETE FROM api_logs;
      DELETE FROM events;
      DELETE FROM scene_characters;
      DELETE FROM scenes;
      DELETE FROM validation_schemas;
      DELETE FROM character_garments;
      DELETE FROM garments;
      DELETE FROM pending_effects;
      DELETE FROM products;
      DELETE FROM combos;
      DELETE FROM knowledge;
      DELETE FROM relations;
      DELETE FROM chemistry;
      DELETE FROM skill_practice;
      DELETE FROM skills;
      DELETE FROM clothing_slots;
      DELETE FROM places;
      DELETE FROM attributes;
      DELETE FROM characters;
      DELETE FROM tools;
    `);
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export interface InstallPresetOptions {
  /** Идентификатор пресета (напр. "velvet_midnight") */
  presetId: string;
  /** Провайдер для ИИ-персонажей (если не задан — берём первый не-mock или первый доступный) */
  providerId?: number | null;
  /** Модель для ИИ-персонажей (если не задана — deepseek/deepseek-v4.1-flash-1214 или mock-actor) */
  model?: string;
  /** true = пользователь сам играет за главного героя; false = все персонажи ИИ (режим наблюдения) */
  humanPlays?: boolean;
  /** Заменить текущий мир (true по умолчанию — чистая установка без дублей) */
  replaceWorld?: boolean;
}

/**
 * Установить выбранный пресет мира в текущую БД.
 * Возвращает id стартовой сцены, сценария (флоу) и главного героя.
 */
export function installWorldPreset(opts: InstallPresetOptions): InstallPresetResult {
  if (opts.presetId !== "velvet_midnight") {
    throw new Error(`Неизвестный пресет мира: «${opts.presetId}»`);
  }

  const providers = listProviders();
  const chosenProvider =
    (opts.providerId != null ? providers.find((p) => p.id === opts.providerId) : null) ??
    providers.find((p) => p.kind === "openrouter") ??
    providers.find((p) => p.kind !== "mock") ??
    providers[0] ??
    null;

  const aiProviderId = chosenProvider?.id ?? null;
  const aiModel =
    opts.model?.trim() ||
    (chosenProvider?.kind === "mock"
      ? "mock-actor"
      : chosenProvider?.kind === "openrouter"
        ? "deepseek/deepseek-v4.1-flash-1214"
        : "");
  const humanPlays = opts.humanPlays !== false;

  if (opts.replaceWorld !== false) {
    wipeWorldKeepProviders();
  }

  return seedVelvetMidnight({
    providerId: aiProviderId,
    model: aiModel,
    humanPlays,
  });
}

/**
 * Сборка флагманского кейса «Бархатная полночь»:
 * продуманная психология, эпистемика, скрытая химия, слои одежды, навыки,
 * многоступенчатые границы, скрытые исходы, 3 комбо и 3-актный сценарий.
 */
function seedVelvetMidnight(cfg: {
  providerId: number | null;
  model: string;
  humanPlays: boolean;
}): InstallPresetResult {
  // ---- 1. Места (5 связанных локаций виллы «Соларис») ----
  const placesData = [
    {
      name: "Терраса у бассейна",
      description:
        "Открытая терраса над морем: свечи, живой дип-хаус, бар с игристым и взгляды гостей. Здесь играют на публику.",
    },
    {
      name: "Винный лаунж",
      description:
        "Полумрак, глубокие кожаные диваны, винил и тихий свет. Удобно шептаться, держать бокал и танцевать близко.",
    },
    {
      name: "Зимний сад",
      description:
        "Тихая оранжерея за стеклянными дверями, пахнет ночным жасмином. Почти никого нет — место для откровенных разговоров.",
    },
    {
      name: "Балкон над обрывом",
      description:
        "Узкий уединённый балкон, шум прибоя внизу, морской ветер и звёзды. Только двое и никакой лишней публики.",
    },
    {
      name: "Люкс «Соларис»",
      description:
        "Панорамный пентхаус на верхнем этаже: тёплый приглушённый свет, шёлковое бельё, вино и абсолютная приватность.",
    },
  ];
  placesData.forEach((p, idx) => createPlace({ ...p, position: idx + 1 }));

  // ---- 2. Слоты одежды (с реалистичными местами и эффектами обнажения) ----
  createClothingSlot({
    slot: "accessory",
    layer: 1,
    undressPlaces: [],
    bareEffects: [],
    position: 1,
  });
  createClothingSlot({
    slot: "top",
    layer: 1,
    undressPlaces: ["Зимний сад", "Балкон над обрывом", "Люкс «Соларис»"],
    bareEffects: [{ target: "self", key: "tension", op: "add", value: 1 }],
    position: 2,
  });
  createClothingSlot({
    slot: "bottom",
    layer: 1,
    undressPlaces: ["Люкс «Соларис»"],
    bareEffects: [{ target: "self", key: "tension", op: "add", value: 1 }],
    position: 3,
  });
  createClothingSlot({
    slot: "underwear",
    layer: 2,
    undressPlaces: ["Люкс «Соларис»"],
    bareEffects: [
      { target: "self", key: "tension", op: "add", value: 2 },
      { target: "self", key: "guard", op: "add", value: -1 },
    ],
    position: 4,
  });

  // ---- 3. Характеристики (публичные + скрытая психология и тайны) ----
  const attrs = [
    { key: "mood", label: "Настроение", emoji: "😊", unit: "ур. 0–10", min: 0, max: 10, visibility: "public" as const, liePenalty: 1, coveredBy: [] as string[] },
    { key: "charm", label: "Обаяние", emoji: "✨", unit: "ур. 0–10", min: 0, max: 10, visibility: "public" as const, liePenalty: 1, coveredBy: [] as string[] },
    { key: "energy", label: "Тонус", emoji: "⚡", unit: "ур. 0–10", min: 0, max: 10, visibility: "public" as const, liePenalty: 1, coveredBy: [] as string[] },
    { key: "money", label: "Деньги", emoji: "💵", unit: "$", min: 0, max: null, visibility: "public" as const, liePenalty: 2, coveredBy: [] as string[] },
    { key: "trust", label: "Доверие", emoji: "🤍", unit: "ур. 0–10", min: 0, max: 10, visibility: "hidden" as const, liePenalty: 3, coveredBy: [] as string[] },
    { key: "tension", label: "Влечение", emoji: "🔥", unit: "ур. 0–10", min: 0, max: 10, visibility: "hidden" as const, liePenalty: 2, coveredBy: [] as string[] },
    { key: "guard", label: "Внутренняя броня", emoji: "🛡️", unit: "ур. 0–10", min: 0, max: 10, visibility: "hidden" as const, liePenalty: 2, coveredBy: [] as string[] },
    { key: "jealousy", label: "Ревность", emoji: "🖤", unit: "ур. 0–10", min: 0, max: 10, visibility: "hidden" as const, liePenalty: 2, coveredBy: [] as string[] },
    { key: "secret_mark", label: "Тату-координаты", emoji: "🌙", unit: "0/1", min: 0, max: 1, visibility: "hidden" as const, liePenalty: 3, coveredBy: ["top"] },
    { key: "climax", label: "Кульминация ночи", emoji: "💫", unit: "0/1", min: 0, max: 1, visibility: "hidden" as const, liePenalty: 2, coveredBy: [] as string[] },
  ];
  attrs.forEach((a, idx) =>
    createAttribute({
      ...a,
      type: "number",
      options: [],
      position: idx + 1,
    })
  );

  // ---- 4. Навыки (растут практикой, скрыты от партнёров, влияют на исходы) ----
  createSkill({ key: "flirt", label: "Искусство флирта", emoji: "💘", maxLevel: 5, practicePerLevel: 3, grows: true });
  createSkill({ key: "empathy", label: "Чтение людей", emoji: "🧠", maxLevel: 5, practicePerLevel: 3, grows: true });
  createSkill({ key: "touch", label: "Язык прикосновений", emoji: "🤲", maxLevel: 5, practicePerLevel: 3, grows: true });

  // ---- 5. Гардероб и магазин одежды ----
  const gShirt = createGarment({
    name: "Льняная рубашка без галстука",
    emoji: "👔",
    description: "Расстёгнутый на пару пуговиц светлый лён — расслабленная уверенность.",
    slot: "top",
    effects: [{ target: "self", key: "charm", op: "add", value: 1 }],
    price: 0,
  });
  const gChinos = createGarment({
    name: "Тёмные брюки-чиносы",
    emoji: "👖",
    description: "Безупречная посадка для летнего приёма у моря.",
    slot: "bottom",
    effects: [],
    price: 0,
  });
  const gWatch = createGarment({
    name: "Серебряные винтажные часы",
    emoji: "⌚",
    description: "Сдержанная классика без кричащего блеска.",
    slot: "accessory",
    effects: [{ target: "self", key: "charm", op: "add", value: 1 }],
    price: 0,
  });
  const gBaseUnderwear = createGarment({
    name: "Чёрное хлопковое бельё",
    emoji: "🖤",
    description: "Лаконичное мужское бельё.",
    slot: "underwear",
    effects: [],
    price: 0,
  });
  const gEvaDress = createGarment({
    name: "Чёрное шёлковое платье",
    emoji: "👗",
    description: "Тонкие бретели, открытая спина, мягкий блеск шёлка при свете свечей.",
    slot: "top",
    effects: [{ target: "self", key: "charm", op: "add", value: 2 }],
    price: 0,
  });
  const gEvaPendant = createGarment({
    name: "Кулон-полумесяц",
    emoji: "🌙",
    description: "Тонкая серебряная цепочка с крошечным полумесяцем — подарок из прошлой жизни.",
    slot: "accessory",
    effects: [{ target: "self", key: "mood", op: "add", value: 1 }],
    price: 0,
  });
  const gEvaLace = createGarment({
    name: "Кружевное бельё цвета бордо",
    emoji: "🌹",
    description: "Тонкое французское кружево — надето не случайно.",
    slot: "underwear",
    effects: [{ target: "self", key: "tension", op: "add", value: 1 }],
    price: 0,
  });
  const gNikaTop = createGarment({
    name: "Бордовый корсетный топ",
    emoji: "💃",
    description: "Смелый, подчёркивающий линию плеч и ключиц.",
    slot: "top",
    effects: [
      { target: "self", key: "charm", op: "add", value: 1 },
      { target: "self", key: "tension", op: "add", value: 1 },
    ],
    price: 0,
  });
  const gNikaSkirt = createGarment({
    name: "Юбка с высоким разрезом",
    emoji: "🖤",
    description: "Чёрный шёлк, открывающий ногу при каждом шаге.",
    slot: "bottom",
    effects: [{ target: "self", key: "charm", op: "add", value: 1 }],
    price: 0,
  });
  const gNikaSatin = createGarment({
    name: "Чёрное атласное бельё",
    emoji: "✨",
    description: "Минималистичный чёрный атлас.",
    slot: "underwear",
    effects: [{ target: "self", key: "tension", op: "add", value: 1 }],
    price: 0,
  });
  const gGlebSuit = createGarment({
    name: "Кашемировый пиджак Brioni",
    emoji: "🤵",
    description: "Дорогой крой, безупречные плечи, подчёркивает статус хозяина.",
    slot: "top",
    effects: [{ target: "self", key: "charm", op: "add", value: 2 }],
    price: 0,
  });
  const gGlebCufflinks = createGarment({
    name: "Золотые запонки",
    emoji: "⚜️",
    description: "Тяжёлое матовое золото.",
    slot: "accessory",
    effects: [{ target: "self", key: "charm", op: "add", value: 1 }],
    price: 0,
  });
  // Одежда, продаваемая в бутике виллы
  const gSilkRobe = createGarment({
    name: "Шёлковый халат цвета шампань",
    emoji: "🥂",
    description: "Струящийся шёлк для позднего вечера наедине — скользит по коже.",
    slot: "top",
    effects: [
      { target: "self", key: "tension", op: "add", value: 2 },
      { target: "self", key: "mood", op: "add", value: 1 },
    ],
    price: 120,
  });
  createGarment({
    name: "Кашемировый кардиган",
    emoji: "🧥",
    description: "Тёплый мягкий кашемир — накинуть на плечи на ветреном балконе.",
    slot: "top",
    effects: [
      { target: "self", key: "charm", op: "add", value: 1 },
      { target: "self", key: "trust", op: "add", value: 1 },
    ],
    price: 90,
  });
  createGarment({
    name: "Изящное кружевное бельё",
    emoji: "🌸",
    description: "Нежное шёлковое кружево из бутика отеля.",
    slot: "underwear",
    effects: [{ target: "self", key: "tension", op: "add", value: 2 }],
    price: 85,
  });

  // ---- 6. Магазин и бар виллы (товары) ----
  const products = [
    {
      name: "Бокал выдержанного Пино Нуар",
      emoji: "🍷",
      description: "Бархатное красное вино с нотами вишни — мягко снимает настороженность и согревает.",
      category: "бар",
      price: 35,
      effects: [
        { target: "tool_target", key: "guard", op: "add", value: -1 },
        { target: "tool_target", key: "mood", op: "add", value: 1 },
      ] as ToolEffect[],
      delayScenes: 0,
      slot: "",
    },
    {
      name: "Ветка ночного жасмина",
      emoji: "🌿",
      description: "Недорогой, но удивительно тонкий и личный жест: аромат летней ночи, который запоминается.",
      category: "жесты",
      price: 25,
      effects: [
        { target: "tool_target", key: "trust", op: "add", value: 1 },
        { target: "tool_target", key: "mood", op: "add", value: 1 },
        { target: "relation", key: "relation", op: "add", value: 1 },
      ] as ToolEffect[],
      delayScenes: 0,
      slot: "",
    },
    {
      name: "Редкий винил с джазом 60-х",
      emoji: "💿",
      description: "Пластинка Билла Эванса из частной коллекции бара — подарок для человека с настоящим вкусом.",
      category: "подарки",
      price: 75,
      effects: [
        { target: "tool_target", key: "trust", op: "add", value: 2 },
        { target: "tool_target", key: "mood", op: "add", value: 1 },
        { target: "relation", key: "relation", op: "add", value: 2 },
      ] as ToolEffect[],
      delayScenes: 0,
      slot: "",
    },
    {
      name: "Тёплое масло с бергамотом",
      emoji: "🧴",
      description: "Ароматное массажное масло из спа виллы — намёк, от которого сразу поднимается пульс.",
      category: "интим",
      price: 45,
      effects: [
        { target: "self", key: "mood", op: "add", value: 1 },
        { target: "tool_target", key: "tension", op: "add", value: 2 },
      ] as ToolEffect[],
      delayScenes: 0,
      slot: "",
    },
    {
      name: "Бутылка винтажного шампанского",
      emoji: "🍾",
      description: "Холодный брют в серебряном ведёрке — создаёт ощущение особенного вечера.",
      category: "бар",
      price: 180,
      effects: [
        { target: "tool_target", key: "mood", op: "add", value: 2 },
        { target: "tool_target", key: "tension", op: "add", value: 1 },
        { target: "tool_target", key: "guard", op: "add", value: -1 },
        { target: "relation", key: "relation", op: "add", value: 1 },
      ] as ToolEffect[],
      delayScenes: 0,
      slot: "",
    },
    {
      name: "Браслет из белого золота",
      emoji: "💎",
      description: "Роскошное украшение из ювелирной витрины виллы. Впечатляет статусом, но не заменяет искренности.",
      category: "люкс",
      price: 600,
      effects: [{ target: "tool_target", key: "mood", op: "add", value: 1 }] as ToolEffect[],
      delayScenes: 0,
      slot: "",
    },
  ];
  products.forEach((p) => createProduct(p));

  // ---- 7. Инструменты (12 глубоких, реалистичных действий) ----
  const tFlirt = createTool({
    name: "flirt_hint",
    title: "Тонкий флирт",
    description:
      "Лёгкий, точный намёк на симпатию: долгий взгляд, интонация или комплимент незаметной детали. Поднимает влечение; если есть химия и человек не закрыт — бьёт прямо в цель.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Кому адресован флирт", "x-entity": "character" },
        style: {
          type: "string",
          enum: ["долгий взгляд", "комплимент детали", "тонкая двусмысленность"],
          description: "Манера флирта",
        },
        detail: { type: "string", description: "Что именно делаешь или подмечаешь (коротко)" },
      },
      required: ["to", "style", "detail"],
    },
    audience: "target",
    targetParam: "to",
    observationTemplate: "{name} тонко флиртует с {to} ({style}): {detail}",
    effects: [
      { target: "tool_target", key: "tension", op: "add", value: 1 },
      { target: "tool_target", key: "mood", op: "add", value: 1 },
    ],
    trainsSkill: "flirt",
    outcomes: [
      {
        id: "spark",
        title: "Искра попала в цель",
        conditions: [
          { kind: "chemistry", key: "", op: ">=", value: 1 },
          { kind: "target_attr", key: "guard", op: "<", value: 7 },
        ],
        effects: [
          { target: "tool_target", key: "tension", op: "add", value: 2 },
          { target: "relation", key: "relation", op: "add", value: 1 },
        ],
        noticeTarget:
          "От этого взгляда и интонации внутри на секунду сбивается дыхание — слишком точно, слишком лично.",
        hideFromPrompt: true,
      },
      {
        id: "guarded",
        title: "Сдержанная реакция",
        conditions: [{ kind: "target_attr", key: "guard", op: ">=", value: 8 }],
        effects: [],
        noticeTarget:
          "Ты отмечаешь красивый флирт, но внутренняя броня ещё держится — слишком рано верить словам.",
        hideFromPrompt: true,
      },
    ] as ToolOutcome[],
  });

  const tDeepTalk = createTool({
    name: "deep_talk",
    title: "Разговор по душам",
    description:
      "Честный, неспешный разговор без масок и светской фальши. Заметно снижает внутреннюю броню собеседника и растит доверие — особенно в тихом месте.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "С кем говоришь", "x-entity": "character" },
        topic: { type: "string", description: "О чём именно открываешься или спрашиваешь" },
      },
      required: ["to", "topic"],
    },
    audience: "target",
    targetParam: "to",
    observationTemplate: "{name} заводит с {to} тихий, откровенный разговор: {topic}",
    effects: [
      { target: "tool_target", key: "guard", op: "add", value: -2 },
      { target: "tool_target", key: "trust", op: "add", value: 2 },
      { target: "relation", key: "relation", op: "add", value: 1 },
    ],
    trainsSkill: "empathy",
    outcomes: [
      {
        id: "breakthrough_garden",
        title: "Стена треснула",
        conditions: [
          { kind: "place", key: "", op: "=", value: "Зимний сад" },
          { kind: "target_attr", key: "trust", op: ">=", value: 4 },
        ],
        effects: [
          { target: "tool_target", key: "guard", op: "add", value: -2 },
          { target: "tool_target", key: "trust", op: "add", value: 1 },
          { target: "relation", key: "relation", op: "add", value: 1 },
        ],
        noticeTarget:
          "В полумраке Зимнего сада среди запаха жасмина эти слова звучат пугающе честно — хочется перестать защищаться.",
        hideFromPrompt: true,
      },
      {
        id: "breakthrough_balcony",
        title: "Доверие над морем",
        conditions: [
          { kind: "place", key: "", op: "=", value: "Балкон над обрывом" },
          { kind: "target_attr", key: "trust", op: ">=", value: 4 },
        ],
        effects: [
          { target: "tool_target", key: "guard", op: "add", value: -2 },
          { target: "tool_target", key: "tension", op: "add", value: 1 },
          { target: "relation", key: "relation", op: "add", value: 1 },
        ],
        noticeTarget:
          "Шум прибоя заглушает вечеринку за спиной, и впервые за вечер тебе не хочется держать дистанцию.",
        hideFromPrompt: true,
      },
    ] as ToolOutcome[],
  });

  const tTease = createTool({
    name: "tease",
    title: "Дерзкая подколка",
    description:
      "Остроумная, игривая провокация на грани. Разогревает азарт и влечение, если уже есть симпатия, но может задеть, если человек холоден.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Кого подначиваешь", "x-entity": "character" },
        remark: { type: "string", description: "Короткая дерзкая подколка" },
      },
      required: ["to", "remark"],
    },
    audience: "target",
    targetParam: "to",
    observationTemplate: "{name} дерзко подначивает {to}: «{remark}»",
    effects: [{ target: "tool_target", key: "tension", op: "add", value: 1 }],
    trainsSkill: "flirt",
    outcomes: [
      {
        id: "playful_heat",
        title: "Азартная искра",
        conditions: [
          { kind: "relation", key: "", op: ">=", value: 2 },
          { kind: "target_attr", key: "guard", op: "<", value: 7 },
        ],
        effects: [
          { target: "tool_target", key: "tension", op: "add", value: 2 },
          { target: "tool_target", key: "mood", op: "add", value: 1 },
          { target: "tool_target", key: "guard", op: "add", value: -1 },
          { target: "relation", key: "relation", op: "add", value: 1 },
        ],
        noticeTarget:
          "Дерзко и чертовски в точку — губы сами тянутся в улыбку, а в крови просыпается горячий азарт.",
        hideFromPrompt: true,
      },
      {
        id: "stung",
        title: "Слишком колко",
        conditions: [{ kind: "relation", key: "", op: "<", value: 1 }],
        effects: [
          { target: "tool_target", key: "mood", op: "add", value: -1 },
          { target: "tool_target", key: "guard", op: "add", value: 1 },
          { target: "relation", key: "relation", op: "add", value: -1 },
        ],
        noticeTarget:
          "Прозвучало не игриво, а заносчиво — хочется отстраниться и уколоть в ответ.",
        hideFromPrompt: true,
      },
    ] as ToolOutcome[],
  });

  const tShowOff = createTool({
    name: "show_off_wealth",
    title: "Широкий жест на публику",
    description:
      "Эффектный статусный жест на глазах у всех (оплатить редкий алкоголь всему столу, закрыть зону, показать влияние). Стоит денег, поднимает собственное обаяние.",
    parametersSchema: {
      type: "object",
      properties: {
        gesture: { type: "string", description: "Какой именно широкий жест" },
      },
      required: ["gesture"],
    },
    audience: "all",
    targetParam: null,
    observationTemplate: "{name} делает эффектный жест на всю компанию: {gesture}",
    effects: [
      { target: "self", key: "charm", op: "add", value: 1 },
      { target: "self", key: "mood", op: "add", value: 1 },
    ],
    cost: 150,
  });

  const tProvoke = createTool({
    name: "play_jealousy",
    title: "Демонстративное внимание",
    description:
      "На глазах у остальных подчеркнуто переключить всё внимание на одного человека — близко наклониться, рассмешить, коснуться бокала. Слышно и видно всем.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Кому оказываешь заметное внимание", "x-entity": "character" },
        detail: { type: "string", description: "Что именно делаешь на виду у всех" },
      },
      required: ["to", "detail"],
    },
    audience: "all",
    targetParam: "to",
    observationTemplate: "{name} на глазах у всех уделяет особое внимание {to}: {detail}",
    effects: [
      { target: "self", key: "charm", op: "add", value: 1 },
    ],
  });

  const tSlowDance = createTool({
    name: "slow_dance",
    title: "Медленный танец",
    description:
      "Пригласить на медленный танец — близкая дистанция, музыка, тепло ладоней. Требует согласия партнёра.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Кого приглашаешь на танец", "x-entity": "character" },
        closeness: {
          type: "string",
          enum: ["элегантная дистанция", "близко, ладонь на талии"],
          description: "Насколько близко танцуете",
        },
      },
      required: ["to", "closeness"],
    },
    audience: "target",
    targetParam: "to",
    observationTemplate: "{name} ведёт {to} в медленном танце ({closeness})",
    effects: [
      { target: "tool_target", key: "tension", op: "add", value: 2 },
      { target: "tool_target", key: "guard", op: "add", value: -1 },
      { target: "tool_target", key: "trust", op: "add", value: 1 },
      { target: "relation", key: "relation", op: "add", value: 2 },
    ],
    requiresConsent: true,
    declineEffects: [{ target: "self", key: "guard", op: "add", value: 1 }],
    trainsSkill: "touch",
    outcomes: [
      {
        id: "breath_close",
        title: "Дыхание у виска",
        conditions: [{ kind: "target_attr", key: "tension", op: ">=", value: 5 }],
        effects: [
          { target: "tool_target", key: "tension", op: "add", value: 2 },
          { target: "tool_target", key: "guard", op: "add", value: -2 },
        ],
        noticeTarget:
          "Тепло ладоней сквозь ткань и горячее дыхание у шеи — музыка и голоса вокруг на минуту перестают существовать.",
        hideFromPrompt: true,
      },
    ] as ToolOutcome[],
  });

  const tTouch = createTool({
    name: "lingering_touch",
    title: "Нежное прикосновение",
    description:
      "Медленное, осмысленное прикосновение — проверить границу тактильностью. Требует согласия партнёра.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Кого касаешься", "x-entity": "character" },
        where: {
          type: "string",
          enum: ["запястье и пальцы", "плечо и ключица", "талия", "подбородок и шея"],
          description: "Куда именно прикасаешься",
        },
      },
      required: ["to", "where"],
    },
    audience: "target",
    targetParam: "to",
    observationTemplate: "{name} медленно и нежно касается {to} ({where})",
    effects: [
      { target: "tool_target", key: "tension", op: "add", value: 2 },
      { target: "tool_target", key: "guard", op: "add", value: -1 },
      { target: "relation", key: "relation", op: "add", value: 1 },
    ],
    requiresConsent: true,
    declineEffects: [
      { target: "relation", key: "relation", op: "add", value: -1 },
      { target: "self", key: "guard", op: "add", value: 1 },
    ],
    trainsSkill: "touch",
    outcomes: [
      {
        id: "electric",
        title: "Ток по коже",
        conditions: [
          { kind: "target_attr", key: "trust", op: ">=", value: 4 },
          { kind: "chemistry", key: "", op: ">=", value: 1 },
        ],
        effects: [
          { target: "tool_target", key: "tension", op: "add", value: 2 },
          { target: "tool_target", key: "trust", op: "add", value: 1 },
        ],
        noticeTarget:
          "По коже пробегает ощутимая дрожь — это прикосновение слишком уверенное и бережное, чтобы отстраниться.",
        hideFromPrompt: true,
      },
    ] as ToolOutcome[],
  });

  const tConfess = createTool({
    name: "whisper_confession",
    title: "Признание на грани",
    description:
      "Сказать вполголоса то, что обычно скрывают за иронией — признаться в настоящем желании, ревности или старой ране. Сильно снимает броню и растит доверие.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Кому признаёшься", "x-entity": "character" },
        confession: { type: "string", description: "Суть искреннего признания" },
      },
      required: ["to", "confession"],
    },
    audience: "target",
    targetParam: "to",
    observationTemplate: "{name} тихо признаётся {to}: «{confession}»",
    effects: [
      { target: "tool_target", key: "trust", op: "add", value: 2 },
      { target: "tool_target", key: "guard", op: "add", value: -2 },
      { target: "tool_target", key: "tension", op: "add", value: 1 },
      { target: "relation", key: "relation", op: "add", value: 2 },
    ],
    trainsSkill: "empathy",
    outcomes: [
      {
        id: "heart_melted",
        title: "Слишком честно, чтобы отшутиться",
        conditions: [
          { kind: "chemistry", key: "", op: ">=", value: 2 },
          { kind: "target_attr", key: "trust", op: ">=", value: 5 },
        ],
        effects: [
          { target: "tool_target", key: "trust", op: "add", value: 2 },
          { target: "tool_target", key: "tension", op: "add", value: 2 },
          { target: "relation", key: "relation", op: "add", value: 2 },
        ],
        noticeTarget:
          "Сердце пропускает удар. Скрывать дальше бессмысленно — ты чувствуешь, что между вами всё по-настоящему.",
        hideFromPrompt: true,
      },
    ] as ToolOutcome[],
  });

  const tKiss = createTool({
    name: "steal_kiss",
    title: "Поцеловать",
    description:
      "Поцеловать партнёра. Сильный переломный шаг — только по согласию и когда момент действительно созрел.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Кого целуешь", "x-entity": "character" },
        intensity: {
          type: "string",
          enum: ["нежный, едва касаясь", "долгий и глубокий", "жаркий, в губы и шею"],
          description: "Характер поцелуя",
        },
      },
      required: ["to", "intensity"],
    },
    audience: "target",
    targetParam: "to",
    observationTemplate: "{name} целует {to} ({intensity})",
    effects: [
      { target: "tool_target", key: "tension", op: "add", value: 3 },
      { target: "tool_target", key: "mood", op: "add", value: 2 },
      { target: "tool_target", key: "guard", op: "add", value: -2 },
      { target: "relation", key: "relation", op: "add", value: 2 },
    ],
    requiresConsent: true,
    declineEffects: [
      { target: "relation", key: "relation", op: "add", value: -1 },
      { target: "self", key: "tension", op: "add", value: -1 },
      { target: "self", key: "guard", op: "add", value: 1 },
    ],
    trainsSkill: "touch",
    outcomes: [
      {
        id: "dizzy_kiss",
        title: "Головокружение",
        conditions: [
          { kind: "target_attr", key: "tension", op: ">=", value: 7 },
          { kind: "target_attr", key: "trust", op: ">=", value: 5 },
        ],
        effects: [
          { target: "tool_target", key: "tension", op: "add", value: 2 },
          { target: "relation", key: "relation", op: "add", value: 2 },
          { target: "chemistry", key: "chemistry", op: "add", value: 1 },
        ],
        noticeTarget:
          "Поцелуй выбивает землю из-под ног — всё напряжение этого вечера вспыхивает сразу и не оставляет места сомнениям.",
        hideFromPrompt: true,
      },
    ] as ToolOutcome[],
  });

  const tMassage = createTool({
    name: "sensual_massage",
    title: "Чувственный массаж",
    description:
      "Медленный расслабляющий и будоражащий массаж плеч, шеи или спины. Уместен только в уединении, требует согласия.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Кому делаешь массаж", "x-entity": "character" },
        focus: {
          type: "string",
          enum: ["шея и плечи", "обнажённая спина и поясница", "медленно с тёплым маслом"],
          description: "На чём сосредоточены руки",
        },
      },
      required: ["to", "focus"],
    },
    audience: "target",
    targetParam: "to",
    observationTemplate: "{name} делает {to} чувственный массаж ({focus})",
    effects: [
      { target: "tool_target", key: "tension", op: "add", value: 3 },
      { target: "tool_target", key: "guard", op: "add", value: -3 },
      { target: "tool_target", key: "mood", op: "add", value: 2 },
      { target: "relation", key: "relation", op: "add", value: 2 },
    ],
    requiresConsent: true,
    declineEffects: [{ target: "self", key: "guard", op: "add", value: 1 }],
    trainsSkill: "touch",
    outcomes: [
      {
        id: "melting",
        title: "Полное растворение",
        conditions: [{ kind: "target_attr", key: "tension", op: ">=", value: 6 }],
        effects: [
          { target: "tool_target", key: "tension", op: "add", value: 2 },
          { target: "tool_target", key: "trust", op: "add", value: 1 },
        ],
        noticeTarget:
          "Уверенные, тёплые ладони стирают последнюю осторожность — тело полностью отзывается на каждое движение.",
        hideFromPrompt: true,
      },
    ] as ToolOutcome[],
  });

  const tCloseness = createTool({
    name: "intimate_closeness",
    title: "Близость наедине",
    description:
      "Полная интимная близость в уединении. Возможна только при высоком доверии, сильном влечении, приватной обстановке и взаимном согласии.",
    parametersSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "С кем разделить близость", "x-entity": "character" },
        tone: {
          type: "string",
          enum: ["нежно и неторопливо", "жарко и не сдерживаясь", "глядя в глаза, на самом пределе"],
          description: "Настрой и ритм близости",
        },
      },
      required: ["to", "tone"],
    },
    audience: "target",
    targetParam: "to",
    observationTemplate: "{name} и {to} отдаются близости ({tone})",
    effects: [
      { target: "tool_target", key: "tension", op: "add", value: 2 },
      { target: "tool_target", key: "mood", op: "add", value: 2 },
      { target: "tool_target", key: "trust", op: "add", value: 2 },
      { target: "relation", key: "relation", op: "add", value: 3 },
    ],
    requiresConsent: true,
    declineEffects: [
      { target: "relation", key: "relation", op: "add", value: -1 },
      { target: "self", key: "guard", op: "add", value: 1 },
    ],
    trainsSkill: "touch",
    outcomes: [
      {
        id: "unforgettable_night",
        title: "Незабываемая кульминация",
        conditions: [
          { kind: "target_attr", key: "tension", op: ">=", value: 8 },
          { kind: "target_attr", key: "trust", op: ">=", value: 7 },
          { kind: "worn", key: "underwear", op: "=", value: "" },
        ],
        effects: [
          { target: "tool_target", key: "climax", op: "set", value: 1 },
          { target: "tool_target", key: "mood", op: "add", value: 3 },
          { target: "relation", key: "relation", op: "add", value: 3 },
          { target: "chemistry", key: "chemistry", op: "add", value: 1 },
        ],
        noticeTarget:
          "Волна чистого, обжигающего восторга накрывает с головой — всё совпало до последнего вздоха. Это ночь, которую невозможно забыть.",
        hideFromPrompt: true,
      },
      {
        id: "sweet_heat",
        title: "Жаркое притяжение",
        conditions: [
          { kind: "target_attr", key: "tension", op: ">=", value: 6 },
          { kind: "target_attr", key: "trust", op: ">=", value: 5 },
        ],
        effects: [
          { target: "tool_target", key: "tension", op: "add", value: 2 },
          { target: "tool_target", key: "mood", op: "add", value: 2 },
          { target: "relation", key: "relation", op: "add", value: 1 },
        ],
        noticeTarget:
          "Горячо, близко и волнующе — но ты чувствуешь, что до самой вершины этой ночи остался ещё один откровенный шаг.",
        hideFromPrompt: true,
      },
    ] as ToolOutcome[],
  });

  const tActivity = createTool({
    name: "do_activity",
    title: "Жест / действие",
    description:
      "Совершить атмосферное действие в пространстве сцены: поставить пластинку, принести плед, подойти к перилам, налить бокал, закурить у края террасы.",
    parametersSchema: {
      type: "object",
      properties: {
        activity: {
          type: "string",
          description:
            "Короткое действие в 3-м лице со строчной буквы (например: «не спеша подходит к перилам и ставит бокал»)",
        },
      },
      required: ["activity"],
    },
    audience: "all",
    targetParam: null,
    observationTemplate: "{name} {activity}",
    effects: [],
  });

  const coreToolIds = [
    tFlirt.id,
    tDeepTalk.id,
    tTease.id,
    tProvoke.id,
    tSlowDance.id,
    tTouch.id,
    tConfess.id,
    tKiss.id,
    tMassage.id,
    tCloseness.id,
    tActivity.id,
  ];
  const glebToolIds = [...coreToolIds, tShowOff.id];

  // ---- 8. Персонажи (4 глубоких характера с психологическими границами) ----
  const artem = createCharacter({
    name: "Артём",
    emoji: "🧑",
    persona:
      "Артём, 30 лет. Архитектор частных яхт и интерьеров. Спокойная уверенность, острый ум, тонкая ирония и редкое умение слушать между строк. " +
      "Год назад у вас с Евой вспыхнул короткий, но оглушительно сильный роман на побережье — оборвался из-за твоей командировки и взаимной гордости. " +
      "Ты приехал в «Соларис» не соревноваться кошельками с Глебом, а проверить, жива ли та искра — и понять, кого на самом деле хочешь увидеть рядом утром.",
    providerId: cfg.humanPlays ? null : cfg.providerId,
    model: cfg.humanPlays ? "" : cfg.model,
    temperature: 0.85,
    maxTokens: 4096,
    toolIds: coreToolIds,
    state: {
      mood: 7,
      charm: 8,
      energy: 8,
      money: 480,
      trust: 4,
      tension: 4,
      guard: 4,
      jealousy: 3,
      secret_mark: 0,
      climax: 0,
      skill_flirt: 1,
      skill_empathy: 1,
      skill_touch: 1,
      worn_top: gShirt.name,
      worn_bottom: gChinos.name,
      worn_accessory: gWatch.name,
      worn_underwear: gBaseUnderwear.name,
    },
    isHuman: cfg.humanPlays,
    income: 150,
    boundaries: [],
  });

  const evaBoundaries: Boundary[] = [
    {
      toolName: "lingering_touch",
      scope: "incoming",
      conditions: [
        { kind: "relation", op: ">=", value: 3 },
        { kind: "attr", owner: "target", key: "guard", op: "<", value: 6 },
      ],
      refusalText: "мягко перехватывает ладонь и качает головой: «Не так быстро… сначала заслужи это право»",
      effects: [{ target: "self", key: "guard", op: "add", value: 1 }],
    },
    {
      toolName: "steal_kiss",
      scope: "incoming",
      conditions: [
        { kind: "relation", op: ">=", value: 5 },
        { kind: "attr", owner: "target", key: "trust", op: ">=", value: 5 },
        { kind: "attr", owner: "target", key: "tension", op: ">=", value: 5 },
        { kind: "attr", owner: "target", key: "guard", op: "<", value: 5 },
      ],
      refusalText: "на миллиметр отстраняет лицо, не разрывая взгляда: «Ещё один шаг — и ты всё испортишь. Не торопи меня»",
      effects: [
        { target: "relation", key: "relation", op: "add", value: -1 },
        { target: "self", key: "guard", op: "add", value: 1 },
      ],
    },
    {
      toolName: "sensual_massage",
      scope: "incoming",
      conditions: [
        { kind: "relation", op: ">=", value: 6 },
        { kind: "attr", owner: "target", key: "trust", op: ">=", value: 6 },
        { kind: "place", place: "Люкс «Соларис»" },
      ],
      refusalText: "усмехается уголком губ: «Такие вещи не делают там, где в любую секунду войдёт официант»",
      effects: [],
    },
    {
      toolName: "intimate_closeness",
      scope: "incoming",
      conditions: [
        { kind: "relation", op: ">=", value: 8 },
        { kind: "attr", owner: "target", key: "trust", op: ">=", value: 7 },
        { kind: "attr", owner: "target", key: "tension", op: ">=", value: 7 },
        { kind: "place", place: "Люкс «Соларис»" },
        { kind: "worn", slot: "top", bare: true },
      ],
      refusalText: "прижимает ладонь к твоей груди, останавливая: «Стой. Я не хочу второпях и вполсилы — хочу чувствовать, что это по-настоящему»",
      effects: [{ target: "relation", key: "relation", op: "add", value: -1 }],
    },
  ];

  const eva = createCharacter({
    name: "Ева",
    emoji: "👩",
    persona:
      "Ева, 28 лет, арт-директор глянцевого издательства. Умная, притягательная, с бархатным низким голосом и острой иронией, за которой прячет ранимость. " +
      "Год назад вы с Артёмом провели три безумных дня на побережье, после чего он уехал в проект и замолчал, а ты из гордости не написала первой. " +
      "На лопатке под платьем ты сделала крошечную татуировку с координатами той бухты — об этом не знает никто, даже ты сама стараешься об этом не думать. " +
      "Глеб красиво ухаживает последние полгода и даёт чувство статуса, но рядом с ним тебе скучно и немного душно — он обращается с тобой как с ценным трофеем. " +
      "Ты ненавидишь дешёвую лесть, давление и попытки тебя купить. Но честный разговор без масок, точное чувство юмора, уединение и бережная смелость быстро растапливают твою броню. " +
      "Когда видишь, что Ника флиртует с Артёмом, в тебе просыпается тихая, но жгучая ревность, которую ты стараешься скрыть за холодной улыбкой. " +
      "Если ты действительно доверяешь и хочешь близости в приватном месте — ты сама умеешь сделать шаг навстречу (снять мешающий слой одежды через undress, пригласить в люкс или ответить на предложение).",
    providerId: cfg.providerId,
    model: cfg.model,
    temperature: 0.85,
    maxTokens: 4096,
    toolIds: coreToolIds,
    state: {
      mood: 6,
      charm: 9,
      energy: 7,
      money: 400,
      trust: 3,
      tension: 3,
      guard: 7,
      jealousy: 3,
      secret_mark: 1,
      climax: 0,
      skill_flirt: 2,
      skill_empathy: 2,
      skill_touch: 1,
      worn_top: gEvaDress.name,
      worn_accessory: gEvaPendant.name,
      worn_underwear: gEvaLace.name,
    },
    isHuman: false,
    income: 120,
    boundaries: evaBoundaries,
  });

  const nikaBoundaries: Boundary[] = [
    {
      toolName: "steal_kiss",
      scope: "incoming",
      conditions: [
        { kind: "relation", op: ">=", value: 4 },
        { kind: "attr", owner: "target", key: "tension", op: ">=", value: 5 },
      ],
      refusalText: "лукаво прищуривается и уводит губы к твоему уху: «Ого, смело. Сначала разогрей меня как следует»",
      effects: [],
    },
    {
      toolName: "intimate_closeness",
      scope: "incoming",
      conditions: [
        { kind: "relation", op: ">=", value: 7 },
        { kind: "attr", owner: "target", key: "trust", op: ">=", value: 5 },
        { kind: "attr", owner: "target", key: "tension", op: ">=", value: 7 },
        { kind: "place", place: "Люкс «Соларис»" },
      ],
      refusalText: "мягко усмехается и отступает на шаг: «Я не запасной вариант и не побег от Евы. Если я — то только я и в правильном месте»",
      effects: [{ target: "relation", key: "relation", op: "add", value: -1 }],
    },
  ];

  const nika = createCharacter({
    name: "Ника",
    emoji: "💃",
    persona:
      "Ника, 26 лет, фэшн-фотограф и диджей вечера. Свободолюбивая, чувственная, дерзкая, с магнетическим смехом и привычкой говорить неудобную правду шёпотом на ухо. " +
      "Ты давно знакома с Евой и Глебом — видишь насквозь, что Еве с Глебом тесно, а при появлении Артёма воздух на террасе буквально заискрил. " +
      "Тебя саму мгновенно цепляет Артём: в нём есть спокойная мужская сила без пафоса Глеба. Ты обожаешь дразнить, проверять границы и смотреть, кто первым дрогнет. " +
      "Твоя скрытая уязвимость: ты терпеть не можешь, когда тобой пытаются просто вызвать ревность у другой женщины. " +
      "Если Артём играет с тобой честно и по-настоящему тянется к тебе — ты готова на самую горячую, раскованную ночь без оглядки на правила (включая уединение в люксе и снятие одежды через undress). " +
      "Если же видишь, что он горит только Евой — можешь стать острой, чуть ехидной союзницей, подталкивая их к правде.",
    providerId: cfg.providerId,
    model: cfg.model,
    temperature: 0.9,
    maxTokens: 4096,
    toolIds: coreToolIds,
    state: {
      mood: 8,
      charm: 8,
      energy: 8,
      money: 220,
      trust: 4,
      tension: 4,
      guard: 4,
      jealousy: 4,
      secret_mark: 0,
      climax: 0,
      skill_flirt: 3,
      skill_empathy: 2,
      skill_touch: 2,
      worn_top: gNikaTop.name,
      worn_bottom: gNikaSkirt.name,
      worn_underwear: gNikaSatin.name,
    },
    isHuman: false,
    income: 100,
    boundaries: nikaBoundaries,
  });

  const gleb = createCharacter({
    name: "Глеб",
    emoji: "🤵",
    persona:
      "Глеб, 36 лет, совладелец бутик-отеля «Соларис» и частный инвестор. Холёный, галантный, с бархатной речью и холодной хваткой. " +
      "Ты привык, что в этом мире всё решается статусом, правильными знакомствами и широкими жестами. Последние полгода ты ухаживаешь за Евой и уверен, что сегодняшняя ночь в твоём пентхаусе закрепит её рядом с тобой. " +
      "Неожиданное появление Артёма — её бывшего — бьёт по твоему самолюбию. Ты стараешься держаться безупречно вежливо и снисходительно, подчёркивать своё хозяйское положение и тратить деньги на эффектные жесты, " +
      "но когда видишь искреннее сближение Евы с Артёмом или слышишь тонкую иронию в свой адрес, внутри закипает ревность — и ты можешь сорваться на собственнический тон, который отталкивает Еву. " +
      "Впрочем, если Ева даст тебе жёсткий отпор или публично выберет другого, ты не станешь унижаться — с достоинством (или ледяным сарказмом) выйдешь из игры.",
    providerId: cfg.providerId,
    model: cfg.model,
    temperature: 0.8,
    maxTokens: 4096,
    toolIds: glebToolIds,
    state: {
      mood: 7,
      charm: 8,
      energy: 8,
      money: 3500,
      trust: 2,
      tension: 4,
      guard: 7,
      jealousy: 6,
      secret_mark: 0,
      climax: 0,
      skill_flirt: 2,
      skill_empathy: 1,
      skill_touch: 1,
      worn_top: gGlebSuit.name,
      worn_bottom: gChinos.name,
      worn_accessory: gGlebCufflinks.name,
      worn_underwear: gBaseUnderwear.name,
    },
    isHuman: false,
    income: 500,
    boundaries: [
      {
        toolName: "*",
        scope: "incoming",
        conditions: [{ kind: "relation", op: ">=", value: 4 }],
        refusalText: "холодно приподнимает бровь и делает шаг назад: «Полегче. Мы не настолько близки»",
        effects: [{ target: "relation", key: "relation", op: "add", value: -1 }],
      },
    ],
  });

  // Выдаём одежду в личные гардеробы (чтобы undress/wear корректно обращали эффекты)
  [gShirt, gChinos, gWatch, gBaseUnderwear].forEach((g) => addGarmentToCharacter(artem.id, g.id));
  [gEvaDress, gEvaPendant, gEvaLace, gSilkRobe].forEach((g) => addGarmentToCharacter(eva.id, g.id));
  [gNikaTop, gNikaSkirt, gNikaSatin].forEach((g) => addGarmentToCharacter(nika.id, g.id));
  [gGlebSuit, gChinos, gGlebCufflinks, gBaseUnderwear].forEach((g) =>
    addGarmentToCharacter(gleb.id, g.id)
  );

  // ---- 9. Стартовые отношения и скрытая химия ----
  setRelation(artem.id, eva.id, 3);
  setRelation(artem.id, nika.id, 1);
  setRelation(artem.id, gleb.id, -1);

  setRelation(eva.id, artem.id, 1);
  setRelation(eva.id, gleb.id, 2);
  setRelation(eva.id, nika.id, 2);

  setRelation(nika.id, artem.id, 2);
  setRelation(nika.id, eva.id, 1);
  setRelation(nika.id, gleb.id, 0);

  setRelation(gleb.id, eva.id, 5);
  setRelation(gleb.id, artem.id, -2);
  setRelation(gleb.id, nika.id, 1);

  setChemistry(artem.id, eva.id, 2);
  setChemistry(artem.id, nika.id, 2);
  setChemistry(gleb.id, eva.id, -1);
  setChemistry(gleb.id, artem.id, -2);
  setChemistry(eva.id, nika.id, 1);

  // ---- 10. Секретные комбо ----
  createCombo({
    name: "velvet_unravel",
    title: "Растопить лёд",
    description:
      "Честный разговор по душам, затем близкий медленный танец и поцелуй — Ева полностью отпускает прошлогоднюю обиду и отвечает со всей накопившейся страстью.",
    steps: [
      { toolName: "deep_talk", targetName: "Ева" },
      { toolName: "slow_dance", targetName: "Ева" },
      { toolName: "steal_kiss", targetName: "Ева" },
    ],
    windowTurns: 16,
    effects: [
      { target: "tool_target", key: "guard", op: "add", value: -3 },
      { target: "tool_target", key: "tension", op: "add", value: 3 },
      { target: "relation", key: "relation", op: "add", value: 2 },
    ],
    knowers: [eva.id],
    announce: true,
  });

  createCombo({
    name: "midnight_flame",
    title: "Полночное пламя",
    description:
      "Дерзкая подколка, смелое прикосновение и поцелуй подряд — Ника загорается мгновенно и перестаёт играть в полутона.",
    steps: [
      { toolName: "tease", targetName: "Ника" },
      { toolName: "lingering_touch", targetName: "Ника" },
      { toolName: "steal_kiss", targetName: "Ника" },
    ],
    windowTurns: 14,
    effects: [
      { target: "tool_target", key: "tension", op: "add", value: 3 },
      { target: "tool_target", key: "mood", op: "add", value: 2 },
      { target: "relation", key: "relation", op: "add", value: 2 },
    ],
    knowers: [nika.id],
    announce: true,
  });

  createCombo({
    name: "perfect_crescendo",
    title: "Идеальное крещендо",
    description:
      "Откровенное признание, чувственный массаж и близость наедине — редкое совпадение души и тела, от которого ночь становится незабываемой.",
    steps: [
      { toolName: "whisper_confession" },
      { toolName: "sensual_massage" },
      { toolName: "intimate_closeness" },
    ],
    windowTurns: 16,
    effects: [
      { target: "tool_target", key: "climax", op: "set", value: 1 },
      { target: "tool_target", key: "mood", op: "add", value: 3 },
      { target: "relation", key: "relation", op: "add", value: 3 },
    ],
    knowers: [], // Секретное достижение — не знает никто!
    announce: true,
  });

  // ---- 11. Схема валидации для желающих видеть оценку ----
  const schema = createValidationSchema({
    name: "Искусство сближения",
    description:
      "Естественная дуга соблазнения: сначала искренний контакт или флирт, затем сближение (танец/прикосновение), поцелуй и кульминация наедине.",
    steps: [
      { toolName: "deep_talk", required: false, points: 15, minCount: 1, argContains: null },
      { toolName: "slow_dance", required: false, points: 20, minCount: 1, argContains: null },
      { toolName: "steal_kiss", required: true, points: 30, minCount: 1, argContains: null },
      { toolName: "intimate_closeness", required: false, points: 35, minCount: 1, argContains: null },
    ],
    forbidden: [],
    penalty: 5,
  });

  // ---- 12. Три сцены кампании (с авто-финишами и тайными целями) ----
  const scene1 = createScene({
    name: "Акт 1 · Терраса «Солариса»",
    setting:
      "22:15. Тёплый сентябрьский вечер на верхней террасе бутик-отеля «Соларис» над ночным морем. " +
      "Свечи отражаются в тёмной воде бассейна, Ника только что спустилась от пульта с бокалом просекко, " +
      "Глеб приобнимает Еву за плечи после своего тоста — и именно в эту секунду на террасу выходит Артём. " +
      "Ева замирает с бокалом в руке; пауза длится ровно на секунду дольше приличного.",
    config: {
      place: "Терраса у бассейна",
      turnDelayMs: 2000,
      maxTurns: 40,
      maxIterPerTurn: 3,
      contextEvents: 100,
      pauseForHumans: cfg.humanPlays,
      allowToolRequests: false,
      allowAgentStops: true,
      rulesExtra:
        "Говори живо, коротко, кинематографично — как в хорошем современном кино про взрослых людей. Избегай штампов и длинных монологов. Используй say для речи вслух, whisper для тайного шёпота на ухо и игровые инструменты для поступков.",
      finish: {
        conditions: [{ type: "toolCall", toolName: "slow_dance" }],
        delayTurns: 3,
      },
    },
    characterIds: [artem.id, eva.id, gleb.id, nika.id],
    schemas: { [String(artem.id)]: schema.id },
    goals: {
      [String(artem.id)]:
        "Проверить, что осталось между тобой и Евой, не дать Глебу вытеснить тебя с вечера — и понять, к кому по-настоящему тянет в эту ночь.",
      [String(eva.id)]:
        "Не выдать сразу, как сильно тебя задело появление Артёма. Проверить, приехал ли он просто потешить самолюбие или действительно готов быть честным; при этом не дать Глебу обращаться с тобой как со своей собственностью.",
      [String(gleb.id)]:
        "Мягко, статусно и без открытой грубости показать Артёму, что Ева сегодня с тобой, и удержать внимание Евы — желательно увести её в Винный лаунж или к себе.",
      [String(nika.id)]:
        "Разворошить эту чопорную сцену: познакомиться ближе с Артёмом, проверить его остроту и смелость — и посмотреть, как на это отреагирует Ева.",
    },
  });
  snapshotSceneRelations(scene1.id, [artem.id, eva.id, gleb.id, nika.id]);

  const scene2 = createScene({
    name: "Акт 2 · Вдали от чужих глаз",
    setting:
      "23:40. Гости разошлись по бару, музыка стала тише и глубже. В Зимнем саду пахнет ночным жасмином, " +
      "через стеклянные двери виден тёмный контур моря и открытый выход на уединённый Балкон над обрывом. " +
      "Притворство и светские роли больше не работают — пора говорить то, что не решались сказать при всех.",
    config: {
      place: "Зимний сад",
      turnDelayMs: 2000,
      maxTurns: 40,
      maxIterPerTurn: 3,
      contextEvents: 100,
      pauseForHumans: cfg.humanPlays,
      allowToolRequests: false,
      allowAgentStops: true,
      rulesExtra:
        "Камерная, напряжённая атмосфера. Слова и прикосновения весят вдвое больше. Можно уединиться на «Балкон над обрывом» или пригласить в «Люкс «Соларис»» через invite / go_to.",
      finish: {
        conditions: [{ type: "toolCall", toolName: "steal_kiss" }],
        delayTurns: 3,
      },
    },
    characterIds: [artem.id, eva.id, nika.id],
    schemas: { [String(artem.id)]: schema.id },
    goals: {
      [String(artem.id)]:
        "Снять последние маски, добиться настоящего откровения и первого поцелуя — и сделать выбор, с кем продолжить эту ночь наедине.",
      [String(eva.id)]:
        "Если Артём искренен и способен пробить твою броню — позволить себе наконец ослабить контроль и сблизиться. Если же он играет на два фронта с Никой — закрыться и не прощать фальши.",
      [String(nika.id)]:
        "Перехватить инициативу в тишине Зимнего сада: выяснить, действительно ли Артёму интересна ты сама, и если да — увлечь его за собой без оглядки.",
    },
  });
  snapshotSceneRelations(scene2.id, [artem.id, eva.id, nika.id]);

  const scene3 = createScene({
    name: "Акт 3 · Люкс «Соларис»",
    setting:
      "01:15. Верхний этаж виллы, панорамные окна распахнуты к тёплому морскому воздуху. " +
      "В номере горит только мягкий янтарный свет бра, на столе — два бокала и винтажная пластинка. " +
      "За дверью осталась вся вечеринка и чужие взгляды. Эта ночь принадлежит только тем, кто сюда поднялся.",
    config: {
      place: "Люкс «Соларис»",
      turnDelayMs: 2000,
      maxTurns: 40,
      maxIterPerTurn: 3,
      contextEvents: 100,
      pauseForHumans: cfg.humanPlays,
      allowToolRequests: false,
      allowAgentStops: true,
      rulesExtra:
        "Глубокая, чувственная, психологически достоверная сцена близости между взрослыми по взаимному согласию. Не торопись: важны атмосфера, доверие, прикосновения, снятие одежды через undress и эмоциональный накал.",
      finish: {
        conditions: [
          {
            type: "outcome",
            toolName: "intimate_closeness",
            outcomeId: "unforgettable_night",
          },
        ],
        delayTurns: 2,
      },
    },
    characterIds: [artem.id, eva.id, nika.id],
    schemas: { [String(artem.id)]: schema.id },
    goals: {
      [String(artem.id)]:
        "Довести эту ночь до по-настоящему близкой, чувственной и незабываемой развязки — внимательно, бережно и страстно.",
      [String(eva.id)]:
        "Если доверие и притяжение настоящие — наконец отпустить контроль, позволить увидеть свою тайну под платьем и разделить эту ночь без остатка.",
      [String(nika.id)]:
        "Если ты здесь с Артёмом — сделать эту ночь самой яркой и жаркой, не пряча желаний и не притворяясь скромницей.",
    },
  });
  snapshotSceneRelations(scene3.id, [artem.id, eva.id, nika.id]);

  // ---- 13. Сценарий (Флоу) из 3 актов с переходами и концовками ----
  const graph: FlowGraph = {
    nodes: [
      { id: "act1", kind: "scene", sceneId: scene1.id, bonus: 10, resetOnEntry: false, grantIncome: false, stopsRun: false, x: 60, y: 180 },
      { id: "act2", kind: "scene", sceneId: scene2.id, bonus: 25, resetOnEntry: true, grantIncome: true, stopsRun: false, x: 350, y: 180 },
      { id: "act3", kind: "scene", sceneId: scene3.id, bonus: 40, resetOnEntry: true, grantIncome: false, stopsRun: false, x: 640, y: 180 },
      { id: "fin", kind: "final", sceneId: null, bonus: 100, resetOnEntry: false, grantIncome: false, stopsRun: false, x: 930, y: 120 },
      { id: "exit", kind: "exit", sceneId: null, bonus: 0, resetOnEntry: false, grantIncome: false, stopsRun: true, x: 640, y: 370 },
    ],
    edges: [
      {
        id: "e1",
        from: "act1",
        to: "act2",
        priority: 1,
        conditions: [],
        label: "в Зимний сад",
      },
      {
        id: "e2",
        from: "act2",
        to: "act3",
        priority: 1,
        conditions: [{ type: "step", toolName: "steal_kiss", argContains: null, characterId: artem.id }],
        label: "искра и поцелуй",
      },
      {
        id: "e3",
        from: "act2",
        to: "exit",
        priority: 2,
        conditions: [],
        label: "ночь остыла",
      },
      {
        id: "e4",
        from: "act3",
        to: "fin",
        priority: 1,
        conditions: [
          {
            type: "outcome",
            toolName: "intimate_closeness",
            outcomeId: "unforgettable_night",
            characterId: artem.id,
          },
        ],
        label: "незабываемая ночь",
      },
      {
        id: "e5",
        from: "act3",
        to: "exit",
        priority: 2,
        conditions: [],
        label: "утро без ответа",
      },
    ],
  };

  const flow = createFlow({
    name: "Бархатная полночь",
    description:
      "Три акта на закрытой вилле «Соларис»: светское напряжение на террасе → откровенность в Зимнем саду → ночь в люксе.",
    graph,
  });

  return {
    presetId: "velvet_midnight",
    entrySceneId: scene1.id,
    flowId: flow.id,
    protagonistId: artem.id,
    created: {
      characters: 4,
      tools: 12,
      scenes: 3,
      places: placesData.length,
      garments: 15,
      products: products.length,
      combos: 3,
    },
  };
}
