// Одежда: слоты со слоями и местами. Ношение — плоские ключи state
// (worn_top = «Куртка»); снятое запоминается в carried_top и возвращается
// wear-ом. Физика без флагов: нельзя снять бельё поверх верхнего, нельзя
// обнажаться на улице. Обнажение слота физически верифицирует прикрытые
// им скрытые характеристики для всех присутствующих — ложь вскрывается.
// Эффекты одежды: у предмета свои (пока надет), у пустого слота — свои
// (bareEffects); применяются той же математикой, что и гардероб/магазин
// (wardrobe.applyWearEffects), одним write-ом на персонажа.

import type { Audience, Character, ClothingSlot, ToolSpec } from "./types";
import { CARRIED_PREFIX, UNDRESS_TOOL_NAME, WEAR_TOOL_NAME, WORN_PREFIX } from "./types";
import {
  findOwnedGarmentByName,
  getCharacter,
  getScene,
  listAttributes,
  listClothingSlots,
  updateCharacter,
} from "@/db/queries";
import { verifyForKeyObservers } from "./knowledge";
import { applyWearEffects, diffState, wornName } from "./wardrobe";

export { UNDRESS_TOOL_NAME, WEAR_TOOL_NAME } from "./types";

export const UNDRESS_SPEC: ToolSpec = {
  name: UNDRESS_TOOL_NAME,
  description:
    "Снять предмет одежды со слота (top / bottom / underwear — как задано в этом мире). " +
    "Обычно верхнее снимается раньше нижнего и только там, где уместно. Исключение: под платьем или юбкой можно незаметно снять бельё (underwear) даже без уединения — окружающие не увидят, пока верхняя одежда надета. " +
    "Но снимать само платье или юбку на публике, если под ними нет белья, нельзя (полное обнажение уместно только в приватном месте). " +
    "Снятое остаётся при тебе — вернёшь wear-ом. Учти: у снятого предмета пропадают его эффекты, а пустой слот получает свои.",
  parameters: {
    type: "object",
    properties: {
      slot: { type: "string", description: "Слот одежды: top, bottom, underwear…" },
    },
    required: ["slot"],
  },
};

export const WEAR_SPEC: ToolSpec = {
  name: WEAR_TOOL_NAME,
  description:
    "Надеть обратно последнее снятое со слота (top / bottom / underwear…). " +
    "Возврат возвращает эффекты предмета и гасит эффекты пустого слота.",
  parameters: {
    type: "object",
    properties: {
      slot: { type: "string", description: "Слот одежды: top, bottom, underwear…" },
    },
    required: ["slot"],
  },
};

export interface ClothingActionResult {
  ok: boolean;
  result: string;
  observation: string;
  audience: Audience;
  stateChanges: { characterId: number; key: string; value: unknown }[];
}

function fail(result: string): ClothingActionResult {
  return { ok: false, result, observation: "", audience: "none", stateChanges: [] };
}

function wornItem(c: Character, slot: string): string | null {
  const v = c.state[WORN_PREFIX + slot];
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/**
 * Регулярки для свободной прикрывающей одежды, под которой физически возможно
 * незаметно снять нижнее бельё, не снимая верхний слой и не обнажаясь на публике.
 */
const DRESS_LIKE_RE = /(плать|халат|сарафан|туник|кимоно|dress|robe|gown)/i;
const SKIRT_LIKE_RE = /(юбк|парео|skirt)/i;

/**
 * Проверяет, прикрыт ли нижний слот (layer >= 2, напр. underwear) платьем или юбкой,
 * позволяющей незаметно снять бельё прямо под одеждой без обнажения на публике.
 * Возвращает название прикрывающей вещи или null (например, в джинсах/брюках так нельзя).
 */
function findConcealingOuterwear(
  c: Character,
  slots: ClothingSlot[],
  targetSlot: ClothingSlot
): string | null {
  if (targetSlot.layer < 2) return null;
  const bottom = wornItem(c, "bottom");
  if (bottom) {
    // Если надет низ — незаметно снять бельё можно только под юбкой/парео (не в брюках/джинсах).
    return SKIRT_LIKE_RE.test(bottom) ? bottom : null;
  }
  const top = wornItem(c, "top");
  if (top && DRESS_LIKE_RE.test(top)) {
    return top;
  }
  // На случай нестандартных имён слотов слоя 1 (если платье/юбка в другом верхнем слоте)
  for (const s of slots) {
    if (s.slot === targetSlot.slot || s.layer >= targetSlot.layer) continue;
    const item = wornItem(c, s.slot);
    if (item && (DRESS_LIKE_RE.test(item) || SKIRT_LIKE_RE.test(item))) return item;
  }
  return null;
}

/**
 * Проверяет, приведёт ли снятие данного верхнего слота к публичному обнажению
 * (когда под ним уже снято бельё, а текущее место не разрешает обнажать нижний слой).
 */
function findPublicExposureBlock(
  c: Character,
  slots: ClothingSlot[],
  removingSlot: ClothingSlot,
  placeLower: string
): ClothingSlot | null {
  // Интересуют только верхние прикрывающие слои (платье в top или низ в bottom),
  // под которыми есть более глубокий слот (layer > removingSlot.layer, напр. underwear).
  const item = wornItem(c, removingSlot.slot);
  if (!item) return null;
  const coversLowerBody =
    removingSlot.slot === "bottom" ||
    (removingSlot.slot === "top" && DRESS_LIKE_RE.test(item) && !wornItem(c, "bottom"));
  if (!coversLowerBody) return null;

  for (const inner of slots) {
    if (inner.layer <= removingSlot.layer) continue;
    // Если нижний слой уже пуст (снят), а в текущем месте обнажать его нельзя — блокируем!
    if (wornItem(c, inner.slot) != null) continue;
    const allowedInner = inner.undressPlaces.map((p) => p.trim().toLowerCase());
    if (allowedInner.length > 0 && !allowedInner.includes(placeLower)) {
      return inner;
    }
  }
  return null;
}

/** Снятие: скрытое под платьем/юбкой ИЛИ место -> порядок слоёв -> эффекты -> верификация. */
export function executeUndress(input: {
  sceneId: number;
  turn: number;
  actor: Character;
  participants: Character[];
  args: Record<string, unknown>;
}): ClothingActionResult {
  const { actor, args } = input;
  const slots = listClothingSlots();
  if (slots.length === 0) return fail("В этом мире одежда не моделируется.");

  const slotName = String(args.slot ?? "").trim().toLowerCase();
  const slot = slots.find((s) => s.slot.toLowerCase() === slotName);
  if (!slot) {
    return fail(`Неизвестный слот «${slotName}». Доступны: ${slots.map((s) => s.slot).join(", ")}.`);
  }

  // Свежий state из БД: другие тулы той же итерации уже могли менять состояние
  const fresh = getCharacter(actor.id) ?? actor;
  const current: Character = { ...actor, state: fresh.state };
  const item = wornName(fresh.state, slot.slot);
  if (!item) return fail(`На тебе ничего не надето в слоте ${slot.slot}.`);

  const place = (getScene(input.sceneId)?.config.place ?? "").trim().toLowerCase();

  // Особый реалистичный случай: снятие белья (layer >= 2) под платьем или юбкой.
  // Персонаж НЕ обнажается на публике, поэтому ограничение локации и верхнего слоя не мешает,
  // а само действие происходит незаметно для окружающих (audience: "self").
  const concealingCover = findConcealingOuterwear(current, slots, slot);

  if (!concealingCover) {
    // Место: слот можно обнажить только там, где это уместно (пусто = где угодно).
    // Сравнение без учёта регистра — реестр мест хранит имена с заглавных.
    const allowed = slot.undressPlaces.map((p) => p.trim().toLowerCase());
    if (allowed.length > 0 && !allowed.includes(place)) {
      return fail(
        `Здесь так не делают: обнажить ${slot.slot} можно только в ${slot.undressPlaces.join(", ")}` +
          (place ? `, а вы — «${place}»` : "")
      );
    }

    // Защита от публичного обнажения: нельзя снять платье/юбку/низ в не-приватном месте,
    // если под ними уже нет белья (иначе персонаж окажется полностью обнажён на людях).
    const exposedInner = findPublicExposureBlock(current, slots, slot, place);
    if (exposedInner) {
      return fail(
        `Под «${item}» сейчас нет белья (${exposedInner.slot}) — полностью обнажаться здесь` +
          (place ? ` («${place}»)` : "") +
          ` нельзя, это уместно только в: ${exposedInner.undressPlaces.join(", ")}.`
      );
    }

    // Порядок слоёв: нижнее не снимается поверх надетого верхнего (брюки/джинсы и т.д.)
    const outer = slots.filter(
      (s) => s.slot !== slot.slot && s.layer < slot.layer && wornItem(current, s.slot) != null
    );
    if (outer.length > 0) {
      return fail(
        `Сначала сними верхнее: мешает ${outer.map((s) => `${s.slot} (${wornItem(current, s.slot)})`).join(", ")}.`
      );
    }
  }

  // Снятие: слот пустеет, предмет — в руках (carried). Эффекты (предмет −1,
  // пустой слот +1) сливаются в ту же запись state — один write на персонажа.
  const before = fresh.state;
  const garment = findOwnedGarmentByName(actor.id, item);
  let state: Record<string, unknown> = {
    ...before,
    [WORN_PREFIX + slot.slot]: "",
    [CARRIED_PREFIX + slot.slot]: item,
  };
  state = applyWearEffects({ ...actor, state }, garment, slot, false).state;
  updateCharacter(actor.id, { state });

  // Верификация: при обычном снятии скрытые характеристики, которые прикрывал
  // этот слот (и все прикрывающие слоты пусты), проверяются для присутствующих.
  // При скрытом снятии под платьем/юбкой окружающие ничего не видят — не раскрываем!
  const actorAfter: Character = { ...actor, state };
  const defs = listAttributes();
  const observers = input.participants.filter((p) => p.id !== actor.id);
  const verifiedNotices: string[] = [];
  if (!concealingCover) {
    for (const def of defs) {
      if (def.visibility !== "hidden") continue;
      if (!def.coveredBy.includes(slot.slot)) continue;
      const stillCovered = def.coveredBy.some((cs) => wornItem(actorAfter, cs) != null);
      if (stillCovered) continue;
      const trueValue = actorAfter.state[def.key];
      if (trueValue === undefined || trueValue === null) continue;
      for (const o of observers) {
        verifyForKeyObservers({
          sceneId: input.sceneId,
          turn: input.turn,
          subject: actorAfter,
          observers: [o],
          key: def.key,
        });
      }
      verifiedNotices.push(`${def.label}: ${String(trueValue)}`);
    }
  }

  const stateChanges = diffState(actor.id, before, state);
  if (concealingCover) {
    const observation = `${actor.name} незаметно снимает под одеждой (${concealingCover}): ${item}`;
    const result =
      `Ты незаметно снял(а) под одеждой (${concealingCover}): ${item} (слот ${slot.slot}). ` +
      `Окружающие этого не заметили, пока верхняя одежда на тебе. Предмет при тебе — вернёшь через ${WEAR_TOOL_NAME}.` +
      wearEffectsText(stateChanges);
    return {
      ok: true,
      result,
      observation,
      audience: "none",
      stateChanges,
    };
  }

  const observation = `${actor.name} снимает: ${item}`;
  let result = `Снято: ${item} (слот ${slot.slot}). Предмет при тебе — вернёшь его инструментом ${WEAR_TOOL_NAME}.`;
  if (verifiedNotices.length > 0) {
    result += ` Присутствующие теперь видят: ${verifiedNotices.join(", ")}.`;
  }
  result += wearEffectsText(stateChanges);
  return {
    ok: true,
    result,
    observation,
    audience: "all",
    stateChanges,
  };
}

/** Хвост tool-ответа про самочувствие: только ключи эффектов, не worn/carried. */
function wearEffectsText(stateChanges: ClothingActionResult["stateChanges"]): string {
  const eff = stateChanges.filter(
    (c) => !c.key.startsWith(WORN_PREFIX) && !c.key.startsWith(CARRIED_PREFIX)
  );
  if (eff.length === 0) return "";
  return ` Самочувствие: ${eff.map((c) => `${c.key}=${JSON.stringify(c.value)}`).join(", ")}.`;
}

/** Надевание обратно: предмет из carried возвращается в слот. */
export function executeWear(input: {
  actor: Character;
  args: Record<string, unknown>;
}): ClothingActionResult {
  const { actor, args } = input;
  const slots = listClothingSlots();
  if (slots.length === 0) return fail("В этом мире одежда не моделируется.");

  const slotName = String(args.slot ?? "").trim().toLowerCase();
  const slot = slots.find((s) => s.slot.toLowerCase() === slotName);
  if (!slot) {
    return fail(`Неизвестный слот «${slotName}». Доступны: ${slots.map((s) => s.slot).join(", ")}.`);
  }
  // Свежий state из БД: другие тулы той же итерации уже могли менять состояние
  const fresh = getCharacter(actor.id) ?? actor;
  const current: Character = { ...actor, state: fresh.state };
  if (wornItem(current, slot.slot)) {
    return fail(`В слоте ${slot.slot} уже надето: ${wornItem(current, slot.slot)}.`);
  }
  const carried = current.state[CARRIED_PREFIX + slot.slot];
  if (typeof carried !== "string" || carried.trim() === "") {
    return fail(`У тебя нет снятого предмета для слота ${slot.slot}.`);
  }

  // Надевание: предмет возвращается в слот. Эффекты (предмет +1, пустой слот
  // −1) сливаются в ту же запись state — один write на персонажа.
  const before = fresh.state;
  const garment = findOwnedGarmentByName(actor.id, carried);
  let state: Record<string, unknown> = {
    ...before,
    [WORN_PREFIX + slot.slot]: carried,
    [CARRIED_PREFIX + slot.slot]: "",
  };
  state = applyWearEffects({ ...actor, state }, garment, slot, true).state;
  updateCharacter(actor.id, { state });

  const stateChanges = diffState(actor.id, before, state);
  const observation = `${actor.name} надевает: ${carried}`;
  const result = `Надето: ${carried} (слот ${slot.slot}).${wearEffectsText(stateChanges)}`;
  return {
    ok: true,
    result,
    observation,
    audience: "all",
    stateChanges,
  };
}

/** Ключи state для формы редактора: по слоту — worn и carried. */
export function clothingStateKeys(): { slot: string; wornKey: string; carriedKey: string }[] {
  return listClothingSlots().map((s: ClothingSlot) => ({
    slot: s.slot,
    wornKey: WORN_PREFIX + s.slot,
    carriedKey: CARRIED_PREFIX + s.slot,
  }));
}
