// Сборка контекста для каждого агента с архитектурой максимального KV-кэша (90%+ hit rate):
// 1. buildSystemPrompt — 100% ИММУТАБЕЛЬНЫЙ на протяжении всей сцены системный промпт
//    (персона, базовая обстановка, имена участников, правила мира, цель, секреты).
//    Ни одного динамического числа (state/relations/offers/place) в system prompt!
// 2. Стабильное первое user-сообщение («[Начало сцены]») — фиксирует позицию messages[1]
//    и гарантирует корректное чередование ролей system -> user -> ... на любом ходу.
// 3. Append-only история видимых событий (со склейкой подряд идущих чужих наблюдений
//    между ходами актёра и каноническими JSON-аргументами tool_calls).
// 4. buildTurnHud — эфемерное финальное user-сообщение текущего хода со ВСЕМ живым
//    срезом состояния: текущее место, твоё состояние, одежда, гардероб, отношения,
//    публичные характеристики и знания о других, входящие/исходящие предложения.
//
// Инвариант эпистемики: истина о скрытых характеристиках других участников
// НЕ попадает в промпт или HUD без verified-записи в картине мира наблюдателя.

import type {
  AttributeDef,
  Character,
  ChatMessage,
  KnowledgeEntry,
  Scene,
  SimEvent,
} from "./types";
import {
  CARRIED_PREFIX,
  REQUEST_TOOL_NAME,
  REVEAL_TOOL_NAME,
  UNDRESS_TOOL_NAME,
  WEAR_TOOL_NAME,
  WORN_PREFIX,
} from "./types";
import { getSetting, listPlaces } from "@/db/queries";

export interface BuildContextOptions {
  character: Character;
  scene: Scene;
  /** Все участники сцены в порядке очерёдности */
  participants: Character[];
  /** Видимые персонажу события (уже отфильтрованы и чанково обрезаны) */
  events: SimEvent[];
  turn: number;
  /** Личная цель персонажа в этой сцене (остальные о ней не знают) */
  goal?: string | null;
  /** Есть ли у персонажа платные инструменты / деньги (для правил экономики) */
  hasPricedTools?: boolean;
  /** Есть ли товары в магазине (для правил магазина) */
  hasShop?: boolean;
  /** Реестр характеристик (для публичных/скрытых строк об участниках) */
  attributeDefs?: AttributeDef[];
  /** Отношения персонажа к другим: [{toId, value}] */
  relations?: { toId: number; value: number }[];
  /** Картина мира персонажа-наблюдателя (записи knowledge) */
  knowledge?: KnowledgeEntry[];
  /** Есть ли скрытые характеристики в мире (доступен reveal_attribute) */
  hasHiddenAttributes?: boolean;
  /** Моделируется ли одежда (доступны undress/wear) */
  hasClothing?: boolean;
  /** Есть ли в сцене тулы с согласием (requiresConsent) — статично на всю сцену */
  hasConsentTools?: boolean;
  /** Доступны ли стоп-инструменты (leave_scene / block_character) */
  allowStops?: boolean;
  /** Входящие предложения персонажу: ответить respond_to_offer в этот ход */
  pendingOffers?: { id: number; toolTitle: string; fromName: string }[];
  /** Исходящие предложения персонажа: ждут ответа, не повторять */
  outgoingOffers?: { id: number; toolTitle: string; toName: string }[];
  /** Заблокированные пары (в обе стороны): эти участники друг друга не видят */
  blockedNames?: string[];
  /** Участники, уже покинувшие сцену (для отметки в HUD) */
  leftIds?: number[];
  /** Названия вещей в личном шкафу персонажа (чтобы не менять enum в tools) */
  ownedGarmentNames?: string[];
  /** Секреты персонажа: комбо, последовательности которых он знает */
  comboSecrets?: { title: string; description: string; steps: string[] }[];
  /** Сколько старых событий было отрезано чанковой обрезкой (стабильно на блок из 30 ходов) */
  droppedCount?: number;
  /** Детерминированный дайджест отрезанных событий (стабилен, пока не сдвинется чанк) */
  droppedSummary?: string;
}

/**
 * Редактируемые текстовые секции системного промпта. Хранятся в settings
 * (ключ prompt.<id>); пустое значение = дефолт. Подстановки:
 * {name} — имя персонажа, {request_tool}/{reveal_tool}/{undress_tool}/{wear_tool}.
 */
export const PROMPT_SECTIONS: { key: string; title: string; hint: string; def: string }[] = [
  {
    key: "preamble",
    title: "Преамбула",
    hint: "первая строка промпта — кто такой агент",
    def: "Ты — живой человек и играешь роль персонажа в психологически реалистичной симуляции отношений. Полностью останься в образе, реагируй естественно и тонко.",
  },
  {
    key: "rules_reply",
    title: "Правила: как отвечать",
    hint: "подстановка {name} — имя персонажа",
    def: `# Как отвечать: мысли, речь и темп
- Твой обычный текст БЕЗ инструмента — это ВНУТРЕННИЕ МЫСЛИ. Их никто не слышит (только наблюдатель-Архитектор). Мысли держи короткими (1–2 предложения) и живыми.
- Чтобы тебя УСЛЫШАЛИ — используй инструменты общения:
  • say — сказать ВСЛУХ: слышат ВСЕ участники сцены (параметр to лишь показывает, к кому ты обращаешься).
  • whisper — шепнуть на ухо / наедине: слышит ТОЛЬКО адресат (остальные не слышат).
  • text_message — написать в телефон / мессенджер: видит ТОЛЬКО получатель.
- Держи естественный темп: за ОДИН ход делай 1–2 осмысленных шага (например, скажи одну реплику и/или соверши одно действие), а не 4–5 реплик подряд всем сразу — дай другим ответить.
- Никогда не приписывай реплики и поступки другим персонажам и не выдумывай события, которых не было. Чужие мысли ты не знаешь.
- Если в истории приходит «[Тебе в голову пришла мысль]» — это мимолётная мысль, ты сам(а) решаешь по характеру, поддаться ей или отмахнуться. А если приходит «[Тебя накрыло непреодолимое желание]» — это настоящий, сильный внутренний порыв, охвативший тебя целиком: не списывай его как случайную идею, а прими и честно отыграй в мыслях, словах или действиях (с учётом обстановки и правил мира).`,
  },
  {
    key: "rules_actions",
    title: "Правила: действия",
    hint: "почему всё делается инструментами",
    def: `# Правила этого мира: действия
- Инструментами делается ВСЁ, что меняет мир: речь (say/whisper/text_message), физические поступки, характеристики, отношения, деньги, одежда, перемещения. Пока инструмент не вызван — ничего не произошло, даже если ты представил это в мыслях.
- Действуй инициативно и с характером: добивайся своей цели поступками, интригой и диалогом. Если действие отклонили — узнай причину и меняй обстоятельства, а не спамь тот же вызов.
- Не дублируй: если фраза уже сказана в аргументе инструмента — не повторяй её же в мыслях.
- Твоё актуальное состояние, место, одежда, отношения и предложения приходят в конце каждого хода в блоке «Текущая ситуация». Всегда опирайся на эти свежие цифры.`,
  },
  {
    key: "rules_tool_requests",
    title: "Правила: заявки на новые инструменты",
    hint: "показывается, когда в сцене включены заявки; {request_tool} — имя инструмента",
    def: `# Правила этого мира: новые возможности
- Если для твоей ЦЕЛИ нужно действие, которое меняет характеристики, отношения или деньги, а такого инструмента у тебя нет — попроси Архитектора создать его: вызови {request_tool} с черновиком (имя, параметры, кому видно, как выглядит для остальных, эффекты на характеристики).
- Заявляй только действия, которые реально двигают тебя к цели и пригодятся больше одного раза — не проси инструмент ради одного красивого жеста. Бытовщину отыгрывай словами.
- Архитектор — тот, кто ведёт эту симуляцию. Он рассмотрит заявку и ответит событием; продолжай сцену доступными средствами, не жди на месте.
- Прося инструмент, помни: он должен помогать отыгрывать роль, а не ломать её. Товары заявками не создаются — смотри магазин.`,
  },
  {
    key: "rules_money",
    title: "Правила: деньги",
    hint: "показывается при платных инструментах или деньгах в state",
    def: `# Правила этого мира: деньги
- У тебя есть деньги — смотри строку денег в «Текущей ситуации». Часть действий стоит денег: цена указана в описании инструмента.
- Действие без нужной суммы не выполнится — трать разумно и планируй: доход появляется со временем, а не из воздуха.`,
  },
  {
    key: "rules_shop",
    title: "Правила: магазин",
    hint: "показывается, когда в магазине есть товары",
    def: `# Правила этого мира: магазин
- В этом мире есть магазин. Бесплатно посмотри ассортимент и цены — инструмент shop_browse.
- Покупка — shop_buy с точным названием товара; деньги спишутся, при нехватке откажут. Реши, что тебе действительно нужно, и соотнеси с бюджетом.
- Подарок другому — тот же shop_buy с именем получателя в параметре for: эффекты подарка подействуют на него.
- Некоторые товары действуют не сразу, а через несколько сцен: деньги уходят сейчас, а эффект наступит, только если ты дойдёшь до тех сцен в сценарии.`,
  },
  {
    key: "rules_hidden",
    title: "Правила: скрытое и репутация",
    hint: "показывается при наличии скрытых характеристик; {reveal_tool} — имя инструмента",
    def: `# Правила этого мира: скрытое и репутация
- Часть характеристик людей в этом мире скрыта: их не видно, пока сам человек не расскажет или не покажет.
- О своей характеристике можно заявить через инструмент {reveal_tool} — вслух, лично или всем. Окружающие запомнят с твоих слов… и не обязательно поверят.
- Заявить можно что угодно — и правду, и ложь. Но ложь вскрывается при личной проверке, и тогда доверие падает. Решай, что выгоднее.`,
  },
  {
    key: "rules_clothing",
    title: "Правила: одежда",
    hint: "показывается при наличии слотов одежды; {undress_tool}/{wear_tool}",
    def: `# Правила этого мира: одежда
- Одежда моделируется слотами (что на тебе надето — смотри в «Текущей ситуации»). Снять предмет — {undress_tool}, надеть снятое обратно — {wear_tool}, переодеться в вещь из шкафа — wear_garment (посмотреть шкаф — wardrobe_browse).
- Обнажаться можно не везде: место сцены имеет значение. И порядок естественный: верхнее снимается раньше нижнего. Исключение — если на тебе надето платье или юбка, бельё можно снять незаметно прямо под ними ({undress_tool} со слотом underwear) даже на людях: окружающие этого не увидят, пока платье/юбка на тебе (но снимать само платье или юбку без белья на публике нельзя).
- Снятое остаётся при тебе. То, что скрыто под одеждой, окружающие узнают только увидев.
- Твою одежду определяют ТОЛЬКО реальные слоты: словами она не меняется.`,
  },
  {
    key: "rules_offers",
    title: "Правила: предложения и согласие",
    hint: "показывается при тулах-предложениях (requiresConsent)",
    def: `# Правила этого мира: предложения и согласие
- Действия, помеченные как [ПРЕДЛОЖЕНИЕ], не случаются сами собой: партнёр должен согласиться. Вызвав такой инструмент, ты предлагаешь — ответ придёт в его ход.
- Отказ — это решение персонажа. Уважай его: повторное давление после отказа заблокировано миром. Меняй обстоятельства (разговор, доверие, место, интрига), а не настойчивость.
- Если личные границы партнёра ещё не открыты — мир даже не передаст предложение и подскажет причину: работай над обстоятельствами.
- Если предложение сделали ТЕБЕ (смотри «Входящие предложения» в конце хода) — обязательно ответь через respond_to_offer (accept или decline + необязательная реплика words).`,
  },
  {
    key: "rules_stops",
    title: "Правила: конец общения",
    hint: "показывается при включённых стоп-инструментах сцены",
    def: `# Правила этого мира: конец общения
- Инструмент leave_scene — навсегда покинуть сцену: твои ходы прекратятся. Уходи только когда персонаж действительно готов поставить точку (цель достигнута, свидание окончено, сильная обида). Сначала скажи прощальные слова.
- Если тебе пришло предложение — сначала ответь на него (respond_to_offer), и только потом решай, уходить ли.
- Инструмент block_character — заблокировать участника: общение прекращается в обе стороны.`,
  },
];

const SECTION_BY_KEY = new Map(PROMPT_SECTIONS.map((s) => [s.key, s]));

/** Текст секции с учётом override из настроек + подстановки плейсхолдеров. */
function sectionText(key: string, character: Character): string {
  const meta = SECTION_BY_KEY.get(key)!;
  const raw = getSetting("prompt." + key) ?? meta.def;
  return raw
    .replaceAll("{name}", character.name)
    .replaceAll("{request_tool}", REQUEST_TOOL_NAME)
    .replaceAll("{reveal_tool}", REVEAL_TOOL_NAME)
    .replaceAll("{undress_tool}", UNDRESS_TOOL_NAME)
    .replaceAll("{wear_tool}", WEAR_TOOL_NAME);
}

/**
 * Значение числовой характеристики для промпта/HUD: единица + диапазон.
 */
function formatAttrValue(def: AttributeDef, v: number): string {
  const unit = def.unit.trim();
  if (unit.includes("/")) return `${v}${unit}`;
  if (/\d/.test(unit)) return `${v} ${unit}`;
  const scale = def.max != null && def.max <= 20;
  if (unit === "") return scale ? `${v} из ${def.max}` : `${v}`;
  return scale ? `${v} ${unit} из ${def.max}` : `${v} ${unit}`;
}

/**
 * Собственное состояние персонажа — человеческим языком, по реестру:
 * лейбл, единицы, диапазон. Навыки помечаются явно, одежда группируется.
 */
function formatState(state: Record<string, unknown>, defs: AttributeDef[]): string {
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const lines: string[] = [];
  const worn: string[] = [];
  const carried: string[] = [];
  for (const [k, v] of Object.entries(state)) {
    if (k.startsWith(WORN_PREFIX)) {
      if (v !== "" && v != null) worn.push(`${k.slice(WORN_PREFIX.length)} — ${v}`);
      continue;
    }
    if (k.startsWith(CARRIED_PREFIX)) {
      if (v !== "" && v != null) carried.push(`${k.slice(CARRIED_PREFIX.length)} — ${v}`);
      continue;
    }
    const def = byKey.get(k);
    if (!def) {
      lines.push(`${k}: ${JSON.stringify(v)}`);
      continue;
    }
    const label = k.startsWith("skill_") ? `навык «${def.label}»` : def.label.toLowerCase();
    if (def.type === "number" && typeof v === "number") {
      lines.push(`${label}: ${formatAttrValue(def, v)}`);
    } else {
      lines.push(`${label}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
    }
  }
  if (worn.length > 0) lines.push(`надето: ${worn.join(", ")}`);
  if (carried.length > 0) lines.push(`снято, при тебе: ${carried.join(", ")}`);
  if (lines.length === 0) return "(пусто)";
  return lines.join("\n");
}

/** Предел публичных характеристик одного участника в HUD (защита контекста). */
const PUBLIC_ATTR_LIMIT = 8;

/**
 * Строка характеристик участника для чужого контекста: публичные — истиной,
 * скрытые — только из картины мира наблюдателя (claimed со слов, verified
 * как увиденное). Истина о скрытом без verified не показывается никогда.
 */
function participantAttrLine(
  who: Character,
  defs: AttributeDef[],
  knowledge: KnowledgeEntry[]
): string {
  const parts: string[] = [];
  let shown = 0;
  for (const def of defs) {
    if (def.key === "money") continue; // чужие деньги не подсматриваются
    if (shown >= PUBLIC_ATTR_LIMIT) break;
    if (def.visibility === "hidden") {
      const entry = knowledge.find((k) => k.subjectId === who.id && k.key === def.key);
      if (!entry) continue; // нет записи — характеристика не существует для наблюдателя
      const label = def.label;
      parts.push(
        entry.status === "verified"
          ? `${label}: ${entry.value} (видел(а) лично)`
          : `${label}: по словам ${who.name} — ${entry.value} (не проверено)`
      );
      shown += 1;
    } else {
      const v = who.state[def.key];
      if (v === undefined || v === null || v === "") continue;
      if (def.type === "number" && typeof v === "number") {
        parts.push(`${def.label}: ${formatAttrValue(def, v)}`);
      } else {
        parts.push(`${def.label}: ${String(v)}`);
      }
      shown += 1;
    }
  }
  return parts.length > 0 ? ` — ${parts.join(", ")}` : "";
}

/**
 * СТАТИЧНЫЙ (иммутабельный на всю сцену) системный промпт персонажа.
 * Не содержит меняющихся между ходами данных (state, relations, offers, place, knowledge) —
 * благодаря этому префикс [tools + system] кэшируется провайдером на 100% на каждом ходу.
 */
export function buildSystemPrompt(opts: BuildContextOptions): string {
  const { character, scene, participants, goal } = opts;
  const others = participants.filter((p) => p.id !== character.id);
  const parts: string[] = [];

  parts.push(
    sectionText("preamble", character),
    `# Твой персонаж\nИмя: ${character.name}\n${
      character.persona.trim() || "(описание не задано)"
    }`,
    `# Сцена\n${scene.setting.trim() || "(без описания)"}`,
    `# Участники сцены\n${participants
      .map((p) => `- ${p.emoji} ${p.name}${p.id === character.id ? " (это ты)" : ""}`)
      .join("\n")}${others.length === 0 ? "" : `\nВсего вас ${participants.length}.`}`,
    sectionText("rules_reply", character),
    sectionText("rules_actions", character)
  );

  if (scene.config.allowToolRequests) {
    parts.push(sectionText("rules_tool_requests", character));
  }

  if (opts.hasPricedTools) {
    parts.push(sectionText("rules_money", character));
  }

  if (opts.hasShop) {
    parts.push(sectionText("rules_shop", character));
  }

  if (opts.hasHiddenAttributes) {
    parts.push(sectionText("rules_hidden", character));
  }

  if (opts.hasClothing) {
    parts.push(sectionText("rules_clothing", character));
  }

  if (opts.hasConsentTools) {
    parts.push(sectionText("rules_offers", character));
  }

  if (opts.allowStops) {
    parts.push(sectionText("rules_stops", character));
  }

  if (opts.comboSecrets && opts.comboSecrets.length > 0) {
    parts.push(
      `# Твои секреты (знаешь только ты)\n` +
        opts.comboSecrets
          .map(
            (s) =>
              `- «${s.title}»: ${s.description}\n  Порядок действий, который к этому приводит: ${s.steps.join(", ")}. ` +
              `Ты можешь намекнуть на это партнёру словами, если захочешь — или держать при себе.`
          )
          .join("\n")
    );
  }

  if (goal && goal.trim()) {
    parts.push(
      `# Твоя цель в этой сцене (личная и тайная — остальные участники о ней не знают)
${goal.trim()}
Веди себя естественно и не объявляй цель в лоб: добивайся её поступками, интригой и живым общением.`
    );
  }

  if (scene.config.rulesExtra?.trim()) {
    parts.push(`# Дополнительные правила сцены\n${scene.config.rulesExtra.trim()}`);
  }
  return parts.join("\n\n");
}

/**
 * ДИНАМИЧЕСКИЙ срез текущего состояния мира (HUD хода), отправляемый
 * в самом конце массива messages (роль user). Меняется каждый ход, не ломая
 * KV-кэш всей предыдущей истории и системного промпта!
 */
export function buildTurnHud(opts: BuildContextOptions): string {
  const { character, scene, participants, turn } = opts;
  const defs = opts.attributeDefs ?? [];
  const knowledge = opts.knowledge ?? [];
  const leftSet = new Set(opts.leftIds ?? []);
  const lines: string[] = [`=== Текущая ситуация (Ход ${turn}) ===`];

  const placeName = scene.config.place?.trim() ?? "";
  if (placeName) {
    const desc = listPlaces().find(
      (p) => p.name.toLowerCase() === placeName.toLowerCase()
    )?.description;
    lines.push(`Место сейчас: «${placeName}»${desc ? ` — ${desc}` : ""}`);
  }

  // Другие участники: публичные характеристики + знания наблюдателя (инвариант эпистемики!)
  const others = participants.filter((p) => p.id !== character.id);
  if (others.length > 0) {
    const otherLines = others.map((p) => {
      const statusTag = leftSet.has(p.id) ? " [ушёл из сцены]" : "";
      return `- ${p.emoji} ${p.name}${statusTag}${participantAttrLine(p, defs, knowledge)}`;
    });
    lines.push(`Окружающие:\n${otherLines.join("\n")}`);
  }

  // Собственное состояние (видно только владельцу)
  lines.push(`Твоё состояние (видно только тебе):\n${formatState(character.state, defs)}`);

  // Гардероб в шкафу (если у персонажа есть вещи — чтобы не менять enum в tools)
  if (opts.ownedGarmentNames && opts.ownedGarmentNames.length > 0) {
    lines.push(`Вещи в твоём шкафу: ${opts.ownedGarmentNames.join(", ")}`);
  }

  // Собственные чувства (матрица отношений — только исходящие)
  if (opts.relations && opts.relations.length > 0) {
    const nameById = new Map(participants.map((p) => [p.id, p.name]));
    const relLines = opts.relations
      .filter((r) => nameById.has(r.toId))
      .map((r) => `${nameById.get(r.toId)!}: ${r.value > 0 ? `+${r.value}` : r.value}`);
    if (relLines.length > 0) {
      lines.push(`Твоё отношение к другим (только твои чувства): ${relLines.join(", ")}`);
    }
  }

  if (opts.blockedNames && opts.blockedNames.length > 0) {
    lines.push(
      `Блокировки: ты не общаешься с ${opts.blockedNames.join(", ")} (сообщения друг друга не видны).`
    );
  }

  if (opts.outgoingOffers && opts.outgoingOffers.length > 0) {
    lines.push(
      `Твои предложения (ждут ответа — не повторяй):\n` +
        opts.outgoingOffers
          .map((o) => `- #${o.id}: «${o.toolTitle}» → ${o.toName}`)
          .join("\n")
    );
  }

  const offers = opts.pendingOffers ?? [];
  if (offers.length > 0) {
    lines.push(
      `⚠️ ВХОДЯЩИЕ ПРЕДЛОЖЕНИЯ (ОБЯЗАТЕЛЬНО ответь в этот ход через respond_to_offer):\n` +
        offers
          .map(
            (o) =>
              `- #${o.id}: «${o.toolTitle}» от ${o.fromName} → вызови respond_to_offer(offer="${o.id}", decision="accept"|"decline", words="...")`
          )
          .join("\n")
    );
  }

  // Свежие «безумные желания» (личные director с injectKind="impulse"),
  // пришедшие после последнего собственного хода персонажа, дублируем в HUD,
  // чтобы они никогда не терялись под чужими репликами.
  const freshImpulses: string[] = [];
  for (let i = opts.events.length - 1; i >= 0; i--) {
    const ev = opts.events[i]!;
    if (ev.actorId === character.id) break;
    if (
      ev.type === "director" &&
      ev.payload.injectKind === "impulse" &&
      Array.isArray(ev.audience) &&
      ev.audience.includes(character.id) &&
      ev.payload.text?.trim()
    ) {
      freshImpulses.unshift(ev.payload.text.trim());
    }
  }
  if (freshImpulses.length > 0) {
    lines.push(
      `🔥 СЕЙЧАС ТЕБЯ ОХВАТИЛО СИЛЬНОЕ, НЕПРЕОДОЛИМОЕ ЖЕЛАНИЕ:\n` +
        freshImpulses.map((t) => `- «${t}»`).join("\n") +
        `\nПрими это как свой настоящий порыв и отреагируй в этот ход (в мыслях, словах или поступках, учитывая обстановку).`
    );
  }

  lines.push(
    `Сейчас твой ход, ${character.name}. Подумай (текст = мысли, их никто не слышит) и действуй: скажи вслух (say), шепни (whisper), напиши (text_message) или примени инструмент. Сделай 1–2 естественных шага и передай ход.`
  );

  return lines.join("\n\n");
}

/**
 * Стабильное стартовое user-сообщение сцены (messages[1]):
 * не меняется между ходами (кроме шага чанковой обрезки раз в 30 ходов),
 * удерживает префикс KV-кэша и гарантирует валидное чередование system -> user.
 */
function buildSceneAnchorMessage(opts: BuildContextOptions): string {
  const base = `[Начало сцены «${opts.scene.name}»] Сцена открыта. Действуй от лица персонажа ${opts.character.name}.`;
  if (opts.droppedCount && opts.droppedCount > 0) {
    const digest = opts.droppedSummary?.trim()
      ? `\nКраткое содержание более ранних событий (${opts.droppedCount} шт. свёрнуто):\n${opts.droppedSummary.trim()}`
      : `\n(Более ранние события сцены: ${opts.droppedCount} шт. свёрнуто.)`;
    return base + digest;
  }
  return base;
}

interface PendingActionGroup {
  /** Ключ группы: "ход:итерация" — действия разных ходов не склеиваются */
  key: string;
  events: SimEvent[];
}

/**
 * Реконструкция истории в массив messages (KV-cache friendly):
 * - messages[0]: стабильный system prompt (buildSystemPrompt)
 * - messages[1]: стабильный якорь начала сцены (role: user)
 * - messages[2..N-1]: append-only история видимых событий
 *   • своя мысль (speech) -> assistant content
 *   • свои действия -> assistant tool_calls (по "ход:итерация") + tool results;
 *     мысль непосредственно перед действиями вливается в тот же assistant
 *   • чужие действия / события мира (director) -> user (соседние между ходами актёра склеиваются через \n)
 * - messages[N]: эфемерный HUD текущего хода (buildTurnHud, role: user)
 */
export function buildMessages(opts: BuildContextOptions): ChatMessage[] {
  const { character, events } = opts;
  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(opts) },
    { role: "user", content: buildSceneAnchorMessage(opts) },
  ];

  let pending: PendingActionGroup | null = null;
  let pendingUserLines: string[] = [];

  /** Сбросить накопленные чужие наблюдения в одно user-сообщение (без user->user дублей в истории). */
  const flushUserLines = () => {
    if (pendingUserLines.length === 0) return;
    messages.push({ role: "user", content: pendingUserLines.join("\n") });
    pendingUserLines = [];
  };

  /** Сбросить накопленную группу tool_calls текущей итерации актёра. */
  const flushPending = () => {
    if (!pending || pending.events.length === 0) {
      pending = null;
      return;
    }
    const calls = pending.events.flatMap((e) => e.payload.calls ?? []);
    if (calls.length > 0) {
      let mergedContent: string | null = null;
      const last = messages[messages.length - 1];
      if (
        last &&
        last.role === "assistant" &&
        !last.tool_calls?.length &&
        typeof last.content === "string" &&
        last.content
      ) {
        mergedContent = last.content;
        messages.pop();
      }
      messages.push({
        role: "assistant",
        content: mergedContent,
        tool_calls: calls.map((c) => ({
          id: c.callId,
          type: "function" as const,
          function: {
            name: c.toolName,
            // Используем сохранённый канонический JSON (совпадает с live-итерацией!)
            arguments: c.rawArgs ?? JSON.stringify(c.args),
          },
        })),
      });
      for (const c of calls) {
        messages.push({
          role: "tool",
          tool_call_id: c.callId,
          content: c.result,
          name: c.toolName,
        });
      }
    }
    pending = null;
  };

  for (const ev of events) {
    if (ev.type === "system") continue;

    if (ev.actorId === character.id) {
      flushUserLines();
      if (ev.type === "speech") {
        flushPending();
        const text = ev.payload.text ?? "";
        // Если предыдущее сообщение тоже чистая мысль assistant — склеиваем, избегая assistant->assistant
        const last = messages[messages.length - 1];
        if (last && last.role === "assistant" && !last.tool_calls?.length) {
          last.content = `${last.content ?? ""}\n${text}`.trim();
        } else {
          messages.push({ role: "assistant", content: text });
        }
      } else if (ev.type === "action") {
        const key = `${ev.turn}:${ev.payload.iteration ?? 0}`;
        if (pending && pending.key !== key) flushPending();
        if (!pending) pending = { key, events: [] };
        pending.events.push(ev);
      }
      continue;
    }

    flushPending();

    // ЧУЖИЕ мысли (speech) не реконструируются: текст без тула — внутренний
    // монолог, его видит только Архитектор. Персонажи обмениваются тулами
    // say/whisper/text_message и действиями — их наблюдения приходят ниже как action.
    if (ev.type === "speech") continue;
    if (ev.type !== "action" && ev.type !== "director") continue;

    if (ev.type === "action") {
      const obs = (ev.payload.calls ?? [])
        .filter(
          (c) =>
            c.audience === "all" ||
            (Array.isArray(c.audience) && c.audience.includes(character.id))
        )
        .map((c) => c.observation)
        .filter(Boolean)
        .join("; ");
      if (obs) pendingUserLines.push(obs);
    } else {
      // События мира, мысли и импульсы приходят БЕЗ фигуры режиссёра:
      // Архитектор не персонаж, к нему нельзя обратиться — это просто мир или внутренний порыв.
      const isBroadcast = ev.audience === "all";
      const isImpulse = !isBroadcast && ev.payload.injectKind === "impulse";
      pendingUserLines.push(
        isBroadcast
          ? `[Событие мира]: ${ev.payload.text ?? ""}`
          : isImpulse
            ? `[Тебя накрыло непреодолимое желание]: ${ev.payload.text ?? ""}`
            : `[Тебе в голову пришла мысль]: ${ev.payload.text ?? ""}`
      );
    }
  }
  flushPending();
  flushUserLines();

  // Финальное эфемерное сообщение текущего хода со всем динамическим HUD
  messages.push({
    role: "user",
    content: buildTurnHud(opts),
  });
  return messages;
}
