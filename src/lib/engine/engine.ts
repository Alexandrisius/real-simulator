// Движок симуляции: управляет ходами сцены. Каждый ход — один персонаж:
// сборка его личного контекста -> вызов его модели с инструментами ->
// исполнение tool-вызовов -> продолжение итераций (модель может сказать
// реплику после действия), затем ход следующего.

import type {
  ActionCall,
  Audience,
  Character,
  ControlAction,
  InjectKind,
  SceneStatus,
  SimEvent,
  ToolSpec,
} from "@/lib/types";
import {
  appendApiLog,
  appendEvent,
  blockedIdsFor,
  expireOffersForScene,
  getCharacter,
  getProvider,
  getScene,
  getSceneGoals,
  getSceneLeftIds,
  getSceneParticipants,
  getToolsByIds,
  getVisibleEventsStable,
  incrementSceneSpend,
  isPairBlocked,
  knowledgeOf,
  listAttributes,
  listCharacterGarments,
  listClothingSlots,
  listCombos,
  listGarments,
  listPendingOffersForCharacter,
  listPendingOffersForScene,
  listPlaces,
  listRelationsOf,
  listSceneBlocks,
  listSkills,
  listTools,
  setOfferStatus,
  setSceneCursor,
  setSceneStatus,
} from "@/db/queries";
import { getDb } from "@/db";
import { chatWithFallback, type FallbackProviderConfig } from "@/lib/fallback";
import { buildMessages } from "@/lib/prompt";
import { executeTool, outcomeHintText, parseToolArguments, resolveTargetByName } from "@/lib/tools";
import { handleToolRequestCall, REQUEST_TOOL_SPEC } from "@/lib/toolRequests";
import { buildCatalogText, executeShopBuy, SHOP_BROWSE_SPEC, SHOP_BUY_SPEC } from "@/lib/shop";
import {
  executeReveal,
  REVEAL_TOOL_SPEC,
} from "@/lib/knowledge";
import {
  executeUndress,
  executeWear,
  UNDRESS_SPEC,
  WEAR_SPEC,
} from "@/lib/clothing";
import { executeGoTo, executeInvite, GO_SPEC, INVITE_SPEC, placeListText } from "@/lib/places";
import { listProducts } from "@/db/queries";
import {
  BLOCK_TOOL_NAME,
  GO_TOOL_NAME,
  INVITE_TOOL_NAME,
  LEAVE_SCENE_TOOL_NAME,
  REVEAL_TOOL_NAME,
  REQUEST_TOOL_NAME,
  RESPOND_TOOL_NAME,
  SAY_TOOL_NAME,
  SHOP_BROWSE_TOOL,
  SHOP_BUY_TOOL,
  TEXT_TOOL_NAME,
  UNDRESS_TOOL_NAME,
  WARDROBE_BROWSE_TOOL_NAME,
  WEAR_GARMENT_TOOL_NAME,
  WEAR_TOOL_NAME,
  WHISPER_TOOL_NAME,
} from "@/lib/types";
import { RESPOND_TOOL_SPEC, executeRespond } from "@/lib/offers";
import { BLOCK_SPEC, LEAVE_SPEC, executeBlock, executeLeave } from "@/lib/stops";
import {
  executeSay,
  executeTextMessage,
  executeWhisper,
  SAY_SPEC,
  TEXT_SPEC,
  WHISPER_SPEC,
} from "@/lib/chat";
import {
  wearOwnedGarment,
  wardrobeTextFor,
  WARDROBE_BROWSE_SPEC,
  WEAR_GARMENT_SPEC,
} from "@/lib/wardrobe";
import { checkCombos } from "@/lib/combos";
import { finishConditionsSatisfied } from "@/lib/finish";
import { getHub, type StatusPayload } from "./hub";

interface RunState {  sceneId: number;
  status: "running" | "paused";
  charIds: number[];
  index: number;
  turn: number;
  /** Метка поколения цикла: инкремент при start/resume, чтобы старые циклы умирали */
  epoch: number;
  abort: AbortController | null;
  wake: (() => void) | null;
  /** Счётчик подряд идущих неудачных ходов (для авто-паузы) */
  errors: number;
  /** Ход, на котором впервые выполнились условия завершения сцены (null = ещё нет) */
  finishMetAtTurn: number | null;
}

/** Таймаут одного вызова модели: локальные модели бывают медленными. */
const MODEL_TIMEOUT_MS = 180_000;
/** Сколько ошибок подряд допустимо до авто-паузы сцены. */
const MAX_CONSECUTIVE_ERRORS = 5;
/** Пауза между итерациями внутри одного хода, мс (анти-спам). */
const ITER_DELAY_MS = 600;
/** Сколько одинаковых действий подряд считается спамом. */
const REPEAT_SPAM_THRESHOLD = 3;

/** Информационные тулы (только чтение): после них агенту всегда нужна ещё итерация для действия. */
const READ_ONLY_TOOLS = new Set<string>([SHOP_BROWSE_TOOL, WARDROBE_BROWSE_TOOL_NAME]);
/** Инструменты общения: после их успешного вызова (без ошибок и browse) ход логично завершён. */
const SPEECH_TOOLS = new Set<string>([SAY_TOOL_NAME, WHISPER_TOOL_NAME, TEXT_TOOL_NAME]);
/** Стоп-инструменты: завершают участие персонажа сразу. */
const STOP_TOOLS = new Set<string>([LEAVE_SCENE_TOOL_NAME, BLOCK_TOOL_NAME]);

export class Engine {
  private runs = new Map<number, RunState>();

  constructor() {
    // Если сервер перезапустили во время симуляции — сцены замирают в paused.
    try {
      const db = getDb();
      db.prepare("UPDATE scenes SET status = 'paused' WHERE status = 'running'").run();
    } catch {
      // БД может быть ещё не создана при первом обращении — не критично.
    }
  }

  getRuntime(sceneId: number): {
    status: SceneStatus;
    turn: number;
    nextCharacterId: number | null;
    spentApiCalls: number;
    spentTokens: number;
    spentPromptTokens: number;
    spentCachedTokens: number;
    spentCostUsd: number;
  } {
    const scene = getScene(sceneId);
    const run = this.runs.get(sceneId);
    const charIds = run?.charIds ?? aiParticipantIds(sceneId);
    const turn = run?.turn ?? scene?.cursor ?? 0;
    let nextCharacterId: number | null = null;
    if (charIds.length > 0 && scene) {
      const idx = (run ? run.index : scene.cursor) % charIds.length;
      nextCharacterId = charIds[idx] ?? null;
    }
    return {
      status: run?.status ?? scene?.status ?? "idle",
      turn,
      nextCharacterId,
      spentApiCalls: scene?.spentApiCalls ?? 0,
      spentTokens: scene?.spentTokens ?? 0,
      spentPromptTokens: scene?.spentPromptTokens ?? 0,
      spentCachedTokens: scene?.spentCachedTokens ?? 0,
      spentCostUsd: scene?.spentCostUsd ?? 0,
    };
  }

  async control(sceneId: number, action: ControlAction): Promise<StatusPayload> {
    switch (action) {
      case "start":
        return this.start(sceneId);
      case "resume":
        return this.resume(sceneId);
      case "pause":
        return this.pause(sceneId);
      case "stop":
        return this.stop(sceneId);
      case "step":
        return this.step(sceneId);
    }
  }

  private ensureRun(sceneId: number): RunState {
    let run = this.runs.get(sceneId);
    if (!run) {
      const scene = getScene(sceneId)!;
      const charIds = aiParticipantIds(sceneId);
      run = {
        sceneId,
        status: "paused",
        charIds,
        index: scene.cursor % Math.max(charIds.length, 1),
        turn: scene.cursor,
        epoch: 0,
        abort: null,
        wake: null,
        errors: 0,
        finishMetAtTurn: null,
      };
      this.runs.set(sceneId, run);
    }
    return run;
  }

  private validate(sceneId: number): { charIds: number[] } {
    const scene = getScene(sceneId);
    if (!scene) throw new Error("Сцена не найдена");
    const left = new Set(getSceneLeftIds(sceneId));
    const participants = getSceneParticipants(sceneId)
      .filter((id) => !left.has(id))
      .map((id) => getCharacter(id))
      .filter((c): c is Character => c !== null);
    if (participants.length === 0)
      throw new Error("Все участники покинули сцену — начните новую или сбросьте сцену");
    const aiChars = participants.filter((c) => !c.isHuman);
    if (aiChars.length === 0)
      throw new Error("В сцене нет ИИ-персонажей — людям движок не нужен, общайтесь вручную");
    for (const c of aiChars) {
      const p = c.providerId != null ? getProvider(c.providerId) : null;
      if (!p) throw new Error(`У персонажа "${c.name}" не задан провайдер`);
      if (p.kind !== "mock" && !c.model.trim())
        throw new Error(`У персонажа "${c.name}" не указана модель`);
    }
    return { charIds: aiChars.map((c) => c.id) };
  }

  private start(sceneId: number): StatusPayload {
    const existing = this.runs.get(sceneId);
    if (existing?.status === "running") return this.emitStatus(sceneId);
    const { charIds } = this.validate(sceneId);
    const dead = this.conversationDeadReason(sceneId);
    if (dead) throw new Error(`Сцена не может продолжиться: ${dead}. Сбросьте сцену или начните новую.`);
    const run = this.ensureRun(sceneId);
    // Если лимит ходов уже исчерпан — не проигрываем 1 багованный ход с мгновенным обрывом,
    // а явно просим увеличить лимит (или выбрать «Без лимита») в шапке сцены.
    const sc = getScene(sceneId);
    if (sc && sc.config.maxTurns > 0 && run.turn >= sc.config.maxTurns) {
      throw new Error(
        `Достигнут лимит ходов (${sc.config.maxTurns}). Увеличьте лимит в шапке сцены (например, +20 ходов или «Без лимита»), чтобы продолжить.`
      );
    }
    run.charIds = charIds;
    run.status = "running";
    run.errors = 0;
    run.epoch += 1;
    setSceneStatus(sceneId, "running");
    const payload = this.emitStatus(sceneId);
    void this.loop(sceneId, run.epoch);
    return payload;
  }

  private resume(sceneId: number): StatusPayload {
    const scene = getScene(sceneId);
    if (!scene) throw new Error("Сцена не найдена");
    const existing = this.runs.get(sceneId);
    if (existing?.status === "running") return this.emitStatus(sceneId);
    if (!existing && scene.status !== "paused") throw new Error("Сцена не на паузе");
    const { charIds } = this.validate(sceneId);
    const dead = this.conversationDeadReason(sceneId);
    if (dead) throw new Error(`Сцена не может продолжиться: ${dead}. Сбросьте сцену или начните новую.`);
    const run = this.ensureRun(sceneId);
    run.charIds = charIds; // состав могли поменять, пока сцена стояла на паузе
    run.status = "running";
    run.errors = 0;
    run.epoch += 1;
    setSceneStatus(sceneId, "running");
    const payload = this.emitStatus(sceneId);
    void this.loop(sceneId, run.epoch);
    return payload;
  }

  private pause(sceneId: number): StatusPayload {
    const run = this.runs.get(sceneId);
    if (run) {
      run.status = "paused";
      run.abort?.abort();
      run.wake?.();
    } else {
      const scene = getScene(sceneId);
      if (!scene || scene.status !== "running") throw new Error("Сцена не запущена");
    }
    setSceneStatus(sceneId, "paused");
    return this.emitStatus(sceneId);
  }

  private stop(sceneId: number): StatusPayload {
    const run = this.runs.get(sceneId);
    if (run) {
      run.status = "paused"; // чтобы цикл завершился
      run.abort?.abort();
      run.wake?.();
      this.runs.delete(sceneId);
    }
    setSceneStatus(sceneId, "finished");
    return this.emitStatus(sceneId);
  }

  private async step(sceneId: number): Promise<StatusPayload> {
    const rt = this.getRuntime(sceneId);
    if (rt.status === "running") throw new Error("Сцена уже запущена — сначала пауза");
    if (rt.status === "finished") throw new Error("Сцена завершена — нажмите «Старт», чтобы продолжить");
    this.validate(sceneId);
    const run = this.ensureRun(sceneId);
    setSceneStatus(sceneId, "paused");
    // stepMode: ход должен отыграться полностью (действие + реплика),
    // как и в running-режиме, несмотря на статус paused у run.
    const result = await this.takeTurn(sceneId, run, true);
    if (result === "aborted") return this.emitStatus(sceneId);
    this.advance(sceneId, run);
    return this.emitStatus(sceneId);
  }

  /** Мягко забыть in-memory run сцены (без смены статуса в БД). */
  forget(sceneId: number): void {
    const run = this.runs.get(sceneId);
    if (run) {
      run.status = "paused";
      run.abort?.abort();
      run.wake?.();
      this.runs.delete(sceneId);
    }
  }

  /** Один шаг вперёд: следующий персонаж, счётчик ходов, курсор в БД. */
  private advance(sceneId: number, run: RunState): void {
    if (run.charIds.length === 0) {
      this.runs.delete(sceneId);
      setSceneStatus(sceneId, "finished");
      return;
    }
    run.index = (run.index + 1) % run.charIds.length;
    run.turn += 1;
    setSceneCursor(sceneId, run.turn);
    const scene = getScene(sceneId);
    if (scene && scene.config.maxTurns > 0 && run.turn >= scene.config.maxTurns) {
      this.runs.delete(sceneId);
      setSceneStatus(sceneId, "finished");
      getHub().emitEvent(
        appendEvent(getDb(), sceneId, run.turn, "system", null, "all", {
          message: `Достигнут лимит ходов (${scene.config.maxTurns}). Выберите новый лимит в шапке сцены (например, +20 ходов или «Без лимита»), чтобы продолжить.`,
        })
      );
    }
  }

  private emitStatus(sceneId: number): StatusPayload {
    const rt = this.getRuntime(sceneId);
    const payload = { sceneId, ...rt };
    getHub().emitStatus(payload);
    return payload;
  }

  private async loop(sceneId: number, epoch: number): Promise<void> {
    for (;;) {
      const run = this.runs.get(sceneId);
      if (!run || run.epoch !== epoch || run.status !== "running") return;
      const scene = getScene(sceneId);
      if (!scene) {
        this.runs.delete(sceneId);
        return;
      }
      const result = await this.takeTurn(sceneId, run);
      const after = this.runs.get(sceneId);
      if (!after || after.epoch !== epoch || after.status !== "running") return;

      if (result === "error") {
        run.errors += 1;
        if (run.errors >= MAX_CONSECUTIVE_ERRORS) {
          run.status = "paused";
          run.abort?.abort();
          this.runs.delete(sceneId);
          setSceneStatus(sceneId, "paused");
          getHub().emitEvent(
            appendEvent(getDb(), sceneId, run.turn + 1, "system", null, "all", {
              message: `Сцена автоматически поставлена на паузу: ${MAX_CONSECUTIVE_ERRORS} неудачных ходов подряд.`,
            })
          );
          this.emitStatus(sceneId);
          return;
        }
      } else {
        run.errors = 0;
      }

      this.advance(sceneId, run);
      this.emitStatus(sceneId);

      // Машиночитаемое завершение: все условия выполнены → сцена доигрывает
      // ещё delayTurns ходов (пусть «процесс» случится) и завершается сама.
      const sceneFin = getScene(sceneId);
      const finCfg = sceneFin?.config.finish ?? null;
      if (finCfg && finCfg.conditions.length > 0 && this.runs.get(sceneId) === run && run.status === "running") {
        if (run.finishMetAtTurn == null && finishConditionsSatisfied(sceneId, finCfg)) {
          run.finishMetAtTurn = run.turn;
          getHub().emitEvent(
            appendEvent(getDb(), sceneId, run.turn, "system", null, "all", {
              message: `Условия завершения сцены достигнуты — сцена доигрывается ещё ${finCfg.delayTurns} ход(ов) и завершится.`,
            })
          );
        }
        if (
          run.finishMetAtTurn != null &&
          run.turn - run.finishMetAtTurn >= finCfg.delayTurns
        ) {
          run.status = "paused";
          run.abort?.abort();
          this.runs.delete(sceneId);
          setSceneStatus(sceneId, "finished");
          getHub().emitEvent(
            appendEvent(getDb(), sceneId, run.turn, "system", null, "all", {
              message: "Сцена завершена: условия завершения выполнены.",
            })
          );
          this.emitStatus(sceneId);
          return;
        }
      }

      // Опция «пауза для человека»: после полного круга ИИ ждём хода
      // режиссёра/игрока (реплика, действие или указание).
      const sceneNow = getScene(sceneId);
      if (sceneNow?.config.pauseForHumans && run.charIds.length > 0 && run.turn % run.charIds.length === 0) {
        run.status = "paused";
        run.abort?.abort();
        setSceneStatus(sceneId, "paused");
          getHub().emitEvent(
            appendEvent(getDb(), sceneId, run.turn, "system", null, "all", {
              message:
                "Круг завершён — пауза. Напишите за персонажа-человека: сцена продолжится сама. Или нажмите «Продолжить», если ИИ должен ходить без вас.",
            })
          );
        this.emitStatus(sceneId);
        return;
      }

      const delay = getScene(sceneId)?.config.turnDelayMs ?? 5000;
      await this.sleep(delay, run);
    }
  }

  private sleep(ms: number, run: RunState): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        run.wake = null;
        resolve();
      }, ms);
      run.wake = () => {
        clearTimeout(t);
        run.wake = null;
        resolve();
      };
    });
  }

  /**
   * Ход одного персонажа: может состоять из нескольких итераций (действие + реплика).
   * stepMode — ход выполняется полностью, даже если run стоит на паузе (ручной «Шаг»).
   * Возвращает "ok" | "error" | "aborted".
   */
  private async takeTurn(
    sceneId: number,
    run: RunState,
    stepMode = false
  ): Promise<"ok" | "error" | "aborted"> {
    const db = getDb();
    const turnNo = run.turn + 1;
    const runEpoch = run.epoch;
    const alive = () => {
      const r = this.runs.get(sceneId);
      if (r !== run || r.epoch !== runEpoch) return false;
      return stepMode || r.status === "running";
    };

    const charId = run.charIds[run.index];
    if (charId === undefined) return "ok"; // все ИИ-участники ушли: advance() завершит сцену
    const character = getCharacter(charId);
    if (!character) {
      appendEvent(db, sceneId, turnNo, "system", null, "all", {
        message: `Персонаж #${charId} не найден, ход пропущен`,
      });
      return "error";
    }
    const provider = character.providerId != null ? getProvider(character.providerId) : null;
    if (!provider) {
      appendEvent(db, sceneId, turnNo, "system", character.id, "all", {
        message: `У персонажа "${character.name}" нет провайдера — ход пропущен`,
      });
      return "error";
    }

    const scene = getScene(sceneId)!;
    const participantIds = getSceneParticipants(sceneId);
    const participants = participantIds
      .map((id) => getCharacter(id))
      .filter((c): c is Character => c !== null);

    // Просроченные предложения сгорают: молчание цели — тоже ответ.
    expireOffersForScene(sceneId, turnNo);

    const tools = getToolsByIds(character.toolIds);
    // Подсказка об исходах: незасекреченные требования дописываются в описание,
    // скрытые исходы модель узнаёт по факту (эпистемика сохраняется).
    const skillDefs = listSkills();
    const attrDefs = listAttributes();
    const allTools = listTools();

    // Списки существующих сущностей для enum-ов в схемах тулов: агент выбирает
    // из реальных имён/ключей, а не гадает (ошибка = список допустимых).
    // Для 90%+ попадания в KV-кэш состав и порядок toolSpecs держим максимально
    // СТАБИЛЬНЫМИ на всю сцену: не переписываем enum на id офферов и не
    // добавляем/убираем respond_to_offer или wear_garment на лету.
    const otherNames = participants.filter((p) => p.id !== character.id).map((p) => p.name);
    const placeNames = listPlaces().map((p) => p.name);
    const slotNames = listClothingSlots().map((s) => s.slot);
    const hiddenAttrKeys = attrDefs.filter((a) => a.visibility === "hidden").map((a) => a.key);
    const attrKeys = attrDefs.map((a) => a.key);
    const products = listProducts();
    const garments = listGarments();
    const shopItemNames = [
      ...products.map((p) => p.name),
      ...garments.filter((g) => g.price > 0).map((g) => g.name),
    ];
    const enumCtx = {
      participants: otherNames,
      places: placeNames,
      products: shopItemNames,
      slots: slotNames,
      attributes: attrKeys,
    };

    const toolSpecs: ToolSpec[] = tools.map((t) => ({
      name: t.name,
      description:
        (t.cost > 0
          ? `${t.description || t.title || t.name} (цена: $${t.cost})`
          : t.description || t.title || t.name) +
        outcomeHintText(t, skillDefs, attrDefs) +
        (t.requiresConsent
          ? " [ПРЕДЛОЖЕНИЕ: партнёр должен согласиться — вызов лишь отправляет предложение, действие произойдёт после согласия]"
          : ""),
      parameters: t.parametersSchema?.type
        ? withEntityEnums(t.parametersSchema, t.targetParam, enumCtx)
        : { type: "object", properties: {} },
    }));
    // Виртуальный инструмент заявок: добавляется к тулам персонажа, не хранится в БД.
    if (scene.config.allowToolRequests) {
      toolSpecs.push({ ...REQUEST_TOOL_SPEC, parameters: cloneParams(REQUEST_TOOL_SPEC.parameters) });
    }
    // Заявление о скрытой характеристике: доступно, когда в мире есть скрытое.
    const hiddenPresent = hiddenAttrKeys.length > 0;
    if (hiddenPresent) {
      toolSpecs.push(withSpecEnum(REVEAL_TOOL_SPEC, "attribute", hiddenAttrKeys));
    }
    // Одежда: доступна, когда в реестре есть слоты.
    const clothingPresent = slotNames.length > 0;
    if (clothingPresent) {
      toolSpecs.push(
        withSpecEnum(UNDRESS_SPEC, "slot", slotNames),
        withSpecEnum(WEAR_SPEC, "slot", slotNames)
      );
    }
    // Места: go_to/invite доступны, когда в реестре есть хоть одно место.
    if (placeNames.length > 0) {
      const listText = placeListText();
      toolSpecs.push(
        withSpecEnum(
          {
            ...GO_SPEC,
            description: `Отправиться в другое место — сцена продолжится там. Доступные места: ${listText}. Учти: другие участники отправляются вместе со сценой только своим согласием (своим go_to).`,
          },
          "place",
          placeNames
        ),
        withSpecEnum(
          withSpecEnum(
            {
              ...INVITE_SPEC,
              description: `Пригласить персонажа в место — вежливая форма «поехали со мной». Приглашение доставляется лично; поедет ли человек, решает он (своим go_to). Доступные места: ${listText}`,
            },
            "to",
            otherNames
          ),
          "place",
          placeNames
        )
      );
    }
    // Виртуальные тулы магазина: появляются, когда в магазине есть товары или одежда.
    const shopAvailable = shopItemNames.length > 0;
    if (shopAvailable) {
      toolSpecs.push(
        { ...SHOP_BROWSE_SPEC, parameters: cloneParams(SHOP_BROWSE_SPEC.parameters) },
        withSpecEnum(withSpecEnum(SHOP_BUY_SPEC, "item", shopItemNames), "for", otherNames)
      );
    }
    // Предложения и согласие: держим respond_to_offer СТАБИЛЬНО в toolSpecs на всю
    // сцену (если у кого-то из участников есть consent-тул или уже есть офферы),
    // БЕЗ переписывания enum на меняющиеся id офферов — иначе кэш пробивается на 100%!
    const pendingIncoming = listPendingOffersForCharacter(sceneId, character.id);
    const outgoing = listPendingOffersForScene(sceneId).filter((o) => o.fromId === character.id);
    const sceneHasConsent =
      participants.some((p) =>
        p.toolIds.some((tid) => allTools.find((t) => t.id === tid)?.requiresConsent)
      ) ||
      pendingIncoming.length > 0 ||
      outgoing.length > 0;
    if (sceneHasConsent) {
      toolSpecs.push({ ...RESPOND_TOOL_SPEC, parameters: cloneParams(RESPOND_TOOL_SPEC.parameters) });
    }
    // Стоп-инструменты: персонаж сам может прекратить общение (экономия токенов).
    const stopsAllowed = scene.config.allowAgentStops !== false && participants.length > 1;
    if (stopsAllowed) {
      toolSpecs.push(
        { ...LEAVE_SPEC, parameters: cloneParams(LEAVE_SPEC.parameters) },
        withSpecEnum(BLOCK_SPEC, "target", otherNames)
      );
    }
    // Общение — только тулами: say (вслух всем), whisper (шёпот одному), text_message (телефон).
    if (otherNames.length > 0) {
      toolSpecs.push(
        withSpecEnum(SAY_SPEC, "to", otherNames),
        withSpecEnum(WHISPER_SPEC, "to", otherNames),
        withSpecEnum(TEXT_SPEC, "to", otherNames)
      );
    }
    // Личный гардероб: включаем стабильно при наличии одежды в мире (вещи шкафа
    // передаются в динамическом HUD хода — без пробития кэша при покупках).
    const ownedGarments = listCharacterGarments(character.id);
    if (clothingPresent && garments.length > 0) {
      toolSpecs.push(
        { ...WARDROBE_BROWSE_SPEC, parameters: cloneParams(WARDROBE_BROWSE_SPEC.parameters) },
        { ...WEAR_GARMENT_SPEC, parameters: cloneParams(WEAR_GARMENT_SPEC.parameters) }
      );
    }
    // Детерминированный порядок тулов — инвариант префикса KV-кэша.
    toolSpecs.sort((a, b) => a.name.localeCompare(b.name));

    // Чанковая выборка видимых событий (с фильтрацией блокировок ДО обрезки) —
    // держит префикс истории стабильным 30 ходов подряд.
    const blockedIds = blockedIdsFor(sceneId, character.id);
    const leftIds = getSceneLeftIds(sceneId);
    const {
      events: visible,
      droppedCount,
      droppedSummary,
    } = getVisibleEventsStable(sceneId, character.id, scene.config.contextEvents, blockedIds);
    const goals = getSceneGoals(sceneId);
    const nameOf = (id: number) => participants.find((p) => p.id === id)?.name ?? `#${id}`;
    const titleOfTool = (name: string) => allTools.find((t) => t.name === name)?.title || name;
    const messages = buildMessages({
      character,
      scene,
      participants,
      events: visible,
      turn: turnNo,
      goal: goals[character.id] ?? null,
      hasPricedTools:
        tools.some((t) => t.cost > 0) || typeof character.state.money === "number",
      hasShop: shopAvailable,
      attributeDefs: attrDefs,
      relations: listRelationsOf(character.id).map((r) => ({ ...r, name: nameOf(r.toId) })),
      knowledge: knowledgeOf(character.id),
      hasHiddenAttributes: hiddenPresent,
      hasClothing: clothingPresent,
      hasConsentTools: sceneHasConsent,
      allowStops: stopsAllowed,
      pendingOffers: pendingIncoming.map((o) => ({
        id: o.id,
        toolTitle: titleOfTool(o.toolName),
        fromName: nameOf(o.fromId),
      })),
      outgoingOffers: outgoing.map((o) => ({
        id: o.id,
        toolTitle: titleOfTool(o.toolName),
        toName: nameOf(o.toId),
      })),
      blockedNames: blockedIds.map((id) => nameOf(id)),
      leftIds,
      ownedGarmentNames: ownedGarments.map((g) => g.name),
      droppedCount,
      droppedSummary,
      comboSecrets: listCombos()
        .filter((c) => c.knowers.includes(character.id))
        .map((c) => ({
          title: c.title,
          description: c.description,
          steps: c.steps.map((s) =>
            s.toolName +
            (s.targetName ? ` → ${s.targetName}` : "") +
            (s.actorName ? ` (${s.actorName})` : "")
          ),
        })),
    });

    run.abort = new AbortController();
    const maxIter = Math.max(1, scene.config.maxIterPerTurn);
    let iteration = 0;
    let callSeq = 0;
    const genCallId = () => `call_${Date.now().toString(36)}_${turnNo}_${callSeq++}`;

    // Страховочная модель персонажа: подхватывает ход, когда основная модель
    // отказывается (цензура) или её ответ обрывается. Настраивается в редакторе
    // персонажа; нет настройки — хода идут как раньше, без переноса.
    const fallbackProvider =
      character.fallbackProviderId != null ? getProvider(character.fallbackProviderId) : null;
    const fallbackConfig: FallbackProviderConfig | null =
      fallbackProvider && (fallbackProvider.kind === "mock" || character.fallbackModel.trim())
        ? { provider: fallbackProvider, model: character.fallbackModel || "mock-actor" }
        : null;
    const primaryLabel = `${provider.name}:${character.model}`;
    const fallbackLabel = fallbackConfig
      ? `${fallbackConfig.provider.name}:${fallbackConfig.model}`
      : primaryLabel;

    while (iteration < maxIter) {
      if (iteration > 0 && !alive()) break;

      // Бюджет сцены: не даём агентам жечь токены без присмотра.
      const budgetScene = getScene(sceneId);
      if (budgetScene) {
        const { maxApiCallsPerScene, maxTokensPerScene } = budgetScene.config;
        if (
          (maxApiCallsPerScene > 0 && budgetScene.spentApiCalls >= maxApiCallsPerScene) ||
          (maxTokensPerScene > 0 && budgetScene.spentTokens >= maxTokensPerScene)
        ) {
          const what =
            maxApiCallsPerScene > 0 && budgetScene.spentApiCalls >= maxApiCallsPerScene
              ? `вызовов API (${budgetScene.spentApiCalls}/${maxApiCallsPerScene})`
              : `токенов (${budgetScene.spentTokens}/${maxTokensPerScene})`;
          run.status = "paused";
          run.abort?.abort();
          this.runs.delete(sceneId);
          setSceneStatus(sceneId, "paused");
          getHub().emitEvent(
            appendEvent(db, sceneId, turnNo, "system", null, "all", {
              message: `Бюджет сцены исчерпан: ${what}. Сцена на паузе — поднимите лимиты в настройках, чтобы продолжить.`,
            })
          );
          this.emitStatus(sceneId);
          return "aborted";
        }
      }

      let completion;
      let usedFallback = false;
      const started = Date.now();
      const requestJson = JSON.stringify({ model: character.model, messages, tools: toolSpecs });
      try {
        const outcome = await chatWithFallback(
          {
            provider,
            model: character.model || "mock-actor",
            messages,
            tools: toolSpecs.length > 0 ? toolSpecs : undefined,
            temperature: character.temperature,
            maxTokens: character.maxTokens,
            signal: AbortSignal.any([run.abort.signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]),
            // Стабильная «беседа» для OpenCode и sticky KV-cache ключ для OpenRouter.
            sessionId: `char-${character.id}`,
            cacheKey: `sim-s${sceneId}-c${character.id}`,
            mockContext: {
              actor: character.name,
              others: participants.filter((p) => p.id !== character.id).map((p) => p.name),
              tools: toolSpecs.map((t) => t.name),
              shopItems: products.map((p) => p.name),
            },
          },
          fallbackConfig,
          MODEL_TIMEOUT_MS,
          iteration > 0
        );
        completion = outcome.completion;
        usedFallback = outcome.usedFallback;
        // Отказ основной модели зафиксировать стоит отдельно: событие для
        // архитектора (system не реконструируется в промпты) + лог + расход,
        // чтобы бюджет считал обе попытки. Отказ в сцену не попадает.
        if (usedFallback && outcome.primary) {
          const p = outcome.primary;
          appendApiLog(db, {
            sceneId,
            characterId: character.id,
            turn: turnNo,
            iteration,
            model: primaryLabel,
            requestJson,
            responseJson: p.responseRaw == null ? null : JSON.stringify(p.responseRaw),
            error: `отказ/обрыв основной модели: ${p.reason} → ход перенаправлен на ${fallbackLabel}`,
            latencyMs: p.latencyMs,
          });
          incrementSceneSpend(sceneId, 1, p.usageTokens);
          getHub().emitEvent(
            appendEvent(db, sceneId, turnNo, "system", character.id, "all", {
              message: `Страховочная модель: ${primaryLabel} — ${p.reason}. Ход ${character.name} выполнен через ${fallbackLabel}.`,
            })
          );
        }
        const usage = completion.usage;
        const promptTokens = usage?.prompt_tokens ?? 0;
        const completionTokens = usage?.completion_tokens ?? 0;
        const cachedTokens = usage?.cachedTokens ?? 0;
        const reasoningTokens = usage?.reasoningTokens ?? 0;
        const costUsd = usage?.costUsd ?? 0;
        appendApiLog(db, {
          sceneId,
          characterId: character.id,
          turn: turnNo,
          iteration,
          model: usedFallback ? fallbackLabel : primaryLabel,
          requestJson,
          responseJson: JSON.stringify(completion.raw),
          error: null,
          latencyMs: Date.now() - started,
          promptTokens: usage?.prompt_tokens ?? null,
          cachedTokens: usage ? cachedTokens : null,
          completionTokens: usage?.completion_tokens ?? null,
          reasoningTokens: usage ? reasoningTokens : null,
          costUsd: usage && costUsd > 0 ? costUsd : null,
        });
        // Учёт расхода: +1 вызов, +токены, +кэш и стоимость USD
        incrementSceneSpend(
          sceneId,
          1,
          promptTokens + completionTokens,
          promptTokens,
          cachedTokens,
          costUsd
        );
      } catch (e) {
        // Пользовательский abort (пауза/стоп) — это не ошибка; таймаут — ошибка.
        const aborted = run.abort.signal.aborted;
        appendApiLog(db, {
          sceneId,
          characterId: character.id,
          turn: turnNo,
          iteration,
          model: usedFallback ? fallbackLabel : primaryLabel,
          requestJson,
          responseJson: null,
          error: e instanceof Error ? e.message : String(e),
          latencyMs: Date.now() - started,
        });
        if (!aborted) {
          getHub().emitEvent(
            appendEvent(db, sceneId, turnNo, "system", character.id, "all", {
              message: `Ошибка вызова модели (${character.name}): ${
                e instanceof Error ? e.message : String(e)
              }`.slice(0, 2000),
            })
          );
        }
        return aborted ? "aborted" : "error";
      }

      const msg = completion.message;
      const content = typeof msg.content === "string" ? msg.content.trim() : "";

      // Битые tool_calls (без function/name) отбрасываем — протокол важнее.
      const rawCalls = Array.isArray(msg.tool_calls)
        ? msg.tool_calls.filter(
            (tc) => tc && typeof tc.function?.name === "string" && tc.function.name
          )
        : [];
      if (Array.isArray(msg.tool_calls) && rawCalls.length < msg.tool_calls.length) {
        getHub().emitEvent(
          appendEvent(db, sceneId, turnNo, "system", character.id, "all", {
            message: `Отброшено некорректных tool_calls: ${msg.tool_calls.length - rawCalls.length}`,
          })
        );
      }

      // Аргументы парсим заранее: модели часто дублируют — одна и та же фраза
      // и репликой (content), и аргументом тула (напр. text у send_message).
      // Реплику-дубль не записываем: текст уже доставлен наблюдением тула,
      // иначе он попадал бы в контекст дважды (и актёру, и наблюдателям).
      const parsedCalls = rawCalls.map((tc) => ({
        tc,
        parsed: parseToolArguments(tc.function.arguments ?? ""),
      }));
      const norm = (s: string) => s.replace(/\s+/g, " ").trim();
      const dupInCall =
        content.length >= 20 &&
        parsedCalls.some(({ parsed }) =>
          Object.values(parsed.args).some(
            (v) => typeof v === "string" && v.length >= 20 && norm(v) === norm(content)
          )
        );

      if (content && !dupInCall) {
        getHub().emitEvent(
          appendEvent(db, sceneId, turnNo, "speech", character.id, "all", { text: content })
        );
      }

      if (rawCalls.length > 0) {
        const executed: ActionCall[] = [];
        const stateChanges: { characterId: number; key: string; value: unknown }[] = [];
        const relationChanges: { fromId: number; toId: number; value: number }[] = [];

        for (const { tc, parsed } of parsedCalls) {
          const callId = (tc.id && String(tc.id).trim()) || genCallId();
          const toolName = tc.function.name;
          const tool = tools.find((t) => t.name === toolName);
          const { args, error } = parsed;
          let callResult: ActionCall;
          if (toolName === REQUEST_TOOL_NAME) {
            // Заявка на новый инструмент: скрытое действие, очередь на одобрение.
            const handled = handleToolRequestCall({
              sceneId,
              characterId: character.id,
              callId,
              args,
            });
            callResult = handled.call;
            if (handled.created) getHub().emitToolRequests(sceneId);
          } else if (
            toolName === RESPOND_TOOL_NAME ||
            toolName === LEAVE_SCENE_TOOL_NAME ||
            toolName === BLOCK_TOOL_NAME
          ) {
            // Управляющие тулы сцены (ответ на предложение / уход / блокировка).
            const fresh = getCharacter(character.id) ?? character;
            const res = this.runSceneControlTool(sceneId, turnNo, fresh, participants, toolName, args);
            callResult = res.call;
            stateChanges.push(...res.stateChanges);
            relationChanges.push(...res.relationChanges);
            if (res.sceneEnded) {
              // Сцена завершена прямо в этом ходу: фиксируем событие и выходим.
              getHub().emitEvent(
                appendEvent(db, sceneId, turnNo, "action", character.id, callResult.audience, {
                  iteration,
                  calls: [callResult],
                  stateChanges: stateChanges.length > 0 ? stateChanges : undefined,
                  relationChanges: relationChanges.length > 0 ? relationChanges : undefined,
                })
              );
              this.emitStatus(sceneId);
              return "aborted";
            }
          } else if (
            toolName === SHOP_BROWSE_TOOL ||
            toolName === SHOP_BUY_TOOL ||
            toolName === REVEAL_TOOL_NAME ||
            toolName === UNDRESS_TOOL_NAME ||
            toolName === WEAR_TOOL_NAME ||
            toolName === GO_TOOL_NAME ||
            toolName === INVITE_TOOL_NAME ||
            toolName === SAY_TOOL_NAME ||
            toolName === WHISPER_TOOL_NAME ||
            toolName === TEXT_TOOL_NAME ||
            toolName === WARDROBE_BROWSE_TOOL_NAME ||
            toolName === WEAR_GARMENT_TOOL_NAME
          ) {
            // Виртуальные тулы (магазин/заявления/одежда/общение): не хранятся в БД.
            const fresh = getCharacter(character.id) ?? character;
            const vir = this.runVirtualTool(sceneId, turnNo, fresh, participants, toolName, args);
            callResult = { ...vir.call, callId };
            stateChanges.push(...vir.stateChanges);
            relationChanges.push(...vir.relationChanges);
          } else if (!tool) {
            const available = tools.map((t) => t.name).join(", ") || "(нет)";
            callResult = {
              callId,
              toolName,
              args,
              ok: false,
              result: `Неизвестный инструмент "${toolName}". Доступны: ${available}`,
              observation: "",
              audience: "none",
            };
          } else if (error) {
            callResult = {
              callId,
              toolName,
              args,
              ok: false,
              result: `Ошибка в аргументах: ${error}`,
              observation: "",
              audience: "none",
            };
          } else {
            const freshChar = getCharacter(character.id) ?? character;
            // Валидируем args против схемы с enum-ами (та же, что видела модель):
            // агент, проигнорировавший список, получит ошибку с допустимыми значениями.
            const liveSpec = toolSpecs.find((s) => s.name === toolName);
            const ex = executeTool({
              tool: liveSpec ? { ...tool, parametersSchema: liveSpec.parameters } : tool,
              actor: freshChar,
              participants,
              args,
              scene,
              turn: turnNo,
            });
            relationChanges.push(...ex.relationChanges);
            // Анти-спам: то же действие те же параметры несколько раз подряд.
            const repeatKey = `${toolName}|${JSON.stringify(args)}`;
            const repeats = recentRepeatCount(db, sceneId, character.id, repeatKey);
            let result = ex.result;
            if (repeats >= 1) {
              result += " (Внимание: ты уже делал ровно это только что — не повторяй одно и то же действие, разнообразь ход.)";
            }
            callResult = {
              callId,
              toolName,
              args,
              ok: ex.ok,
              result,
              observation: ex.observation,
              audience: ex.audience,
              outcome: ex.outcome?.outcomeId,
              targetId: ex.targetId,
              offered: ex.offered || undefined,
              offerId: ex.offered ? ex.offerId : undefined,
            };
            stateChanges.push(...ex.stateChanges);
            // Комбо: точная последовательность успешных действий может дать
            // скрытый результат (секрет знают только те, кто в knowers).
            if (ex.ok && !ex.offered) {
              const comboTarget =
                tool.audience === "target" && tool.targetParam
                  ? resolveTargetByName(participants, args[tool.targetParam])
                  : null;
              const fired = checkCombos({
                sceneId,
                turn: turnNo,
                actor: freshChar,
                toolName,
                target: comboTarget,
              });
              for (const f of fired) {
                callResult = { ...callResult, result: callResult.result + f.resultNote };
                stateChanges.push(...f.stateChanges);
                relationChanges.push(...f.relationChanges);
              }
            }
            // Сработавший исход: заметка доставляется цели лично, от лица мира.
            if (ex.outcome) {
              getHub().emitEvent(
                appendEvent(db, sceneId, turnNo, "director", null, [ex.outcome.targetId], {
                  text: ex.outcome.noticeTarget,
                })
              );
            }
            // Рост навыка — событие лично актёру: уровень скрыт от партнёров.
            for (const up of ex.skillUps ?? []) {
              getHub().emitEvent(
                appendEvent(db, sceneId, turnNo, "system", character.id, [character.id], {
                  message: `Практика: навык «${up.label}» вырос до уровня ${up.toLevel}/${up.maxLevel} — ты чувствуешь, что начинает получаться лучше.`,
                })
              );
            }
            if (repeats + 1 >= REPEAT_SPAM_THRESHOLD) {
              // Спам: записываем действие, но глушим сцену.
              const audience0 = ex.audience;
              getHub().emitEvent(
                appendEvent(db, sceneId, turnNo, "action", character.id, audience0, {
                  iteration,
                  calls: [callResult],
                  stateChanges: stateChanges.length > 0 ? stateChanges : undefined,
                  relationChanges: relationChanges.length > 0 ? relationChanges : undefined,
                })
              );
              getHub().emitEvent(
                appendEvent(db, sceneId, turnNo, "system", null, "all", {
                  message: `Спам-защита: ${character.name} повторил одно и то же действие ${repeats + 1} раз подряд — сцена поставлена на паузу.`,
                })
              );
              run.status = "paused";
              run.abort?.abort();
              this.runs.delete(sceneId);
              setSceneStatus(sceneId, "paused");
              this.emitStatus(sceneId);
              return "aborted";
            }
          }
          // Фиксируем каноническую JSON-строку аргументов для 100% совпадения префикса KV-кэша
          callResult = { ...callResult, rawArgs: JSON.stringify(callResult.args) };
          executed.push(callResult);
        }

        const audience = mergeAudiences(executed.map((c) => c.audience));
        getHub().emitEvent(
          appendEvent(db, sceneId, turnNo, "action", character.id, audience, {
            iteration,
            calls: executed,
            stateChanges: stateChanges.length > 0 ? stateChanges : undefined,
            relationChanges: relationChanges.length > 0 ? relationChanges : undefined,
          })
        );
        if (
          stateChanges.length > 0 ||
          relationChanges.length > 0 ||
          executed.some((c) => c.toolName === GO_TOOL_NAME && c.ok)
        ) {
          getHub().emitParticipants(sceneId);
        }

        // Умное завершение итераций внутри хода:
        // лишние раундтрипы после успешного say/whisper/text_message жгли 2x API и
        // заставляли модели дописывать бесполезные монологи или спамить действиями.
        const hadStop = executed.some((c) => c.ok && STOP_TOOLS.has(c.toolName));
        const hadReadOnly = executed.some((c) => c.ok && READ_ONLY_TOOLS.has(c.toolName));
        const hadError = executed.some((c) => !c.ok);
        const hadSpeech = executed.some((c) => c.ok && SPEECH_TOOLS.has(c.toolName));

        if (hadStop) break;
        if (hadSpeech && !hadReadOnly && !hadError) break;
        if (!hadReadOnly && !hadError && iteration >= 1) break;
        if (iteration + 1 >= maxIter) break;

        // Протокол OpenAI: один assistant (content + tool_calls), затем tool-ответы
        // с теми же id и теми же каноническими rawArgs, что лягут в buildMessages.
        messages.push({
          role: "assistant",
          content: content && !dupInCall ? msg.content : null,
          tool_calls: executed.map((c) => ({
            id: c.callId,
            type: "function" as const,
            function: {
              name: c.toolName,
              arguments: c.rawArgs ?? JSON.stringify(c.args),
            },
          })),
        });
        for (const c of executed) {
          messages.push({
            role: "tool",
            tool_call_id: c.callId,
            name: c.toolName,
            content: c.result,
          });
        }
        // Точечная подсказка продолжения (без провоцирования галлюцинаций за других)
        const continuePrompt = hadError
          ? "(Один из вызовов не выполнился — учти причину: исправь действие, выбери другой путь или отреагируй словами. Другие участники ещё не ходили.)"
          : hadReadOnly
            ? "(Ты посмотрел(а) список. Теперь можешь совершить покупку/переодевание и/или сказать реплику. Другие участники ещё не ходили.)"
            : "(Действие выполнено. Другие участники ещё НЕ отвечали — их ход будет позже. Если хочешь добавить короткую реплику через say/whisper/text_message — сделай это сейчас, иначе заверши ход.)";
        messages.push({ role: "user", content: continuePrompt });
        iteration += 1;
        await this.sleep(ITER_DELAY_MS, run);
        continue;
      }

      if (!content && iteration === 0) {
        getHub().emitEvent(
          appendEvent(db, sceneId, turnNo, "system", character.id, "all", {
            message: `Модель ${character.name} вернула пустой ответ без действий.`,
          })
        );
      }
      break;
    }
    return "ok";
  }

  /** Вставка события от режиссёра (пользователя). */
  /**
   * Вброс Архитектора: событие мира (audience="all") либо личная мысль/желание.
   * kind="thought" — мягкая мысль; kind="impulse" — сильное/непреодолимое желание.
   */
  inject(
    sceneId: number,
    text: string,
    audience: Audience,
    kind: InjectKind = "thought"
  ): SimEvent {
    const rt = this.getRuntime(sceneId);
    const turn = rt.turn + (rt.status === "running" ? 1 : 0);
    const payload =
      kind === "impulse" && audience !== "all"
        ? { text, injectKind: "impulse" as const }
        : { text };
    const ev = appendEvent(getDb(), sceneId, turn, "director", null, audience, payload);
    getHub().emitEvent(ev);
    return ev;
  }

  /**
   * Реплика от лица персонажа, управляемого человеком
   * (или ручное управление ИИ-персонажем). Видна всем участникам.
   * Если сцена на паузе (пауза круга или ручная) — сама продолжается:
   * отправил сообщение — жди ответа, «Продолжить» давить не нужно.
   */
  say(sceneId: number, characterId: number, text: string): SimEvent {
    const character = requireSceneCharacter(sceneId, characterId);
    const rt = this.getRuntime(sceneId);
    const turn = rt.turn + (rt.status === "running" ? 1 : 0);
    const ev = appendEvent(
      getDb(),
      sceneId,
      turn,
      "speech",
      character.id,
      "all",
      { text }
    );
    getHub().emitEvent(ev);
    this.autoResume(sceneId);
    return ev;
  }

  /**
   * Автопродолжение после хода человека: пауза → resume, idle (ещё не
   * запускалась) → start, чтобы первое сообщение сразу получило ответ.
   * «finished» не трогаем — продолжение сверх лимита ходов остаётся
   * решением режиссёра. Ошибки (нет провайдера) гасим молча.
   */
  private autoResume(sceneId: number): void {
    const scene = getScene(sceneId);
    if (!scene) return;
    try {
      if (scene.status === "paused") this.resume(sceneId);
      else if (scene.status === "idle") this.start(sceneId);
    } catch {
      // нет провайдера/ИИ-участников — молча остаёмся на месте
    }
  }

  /**
   * Управляющие тулы сцены: ответ на предложение (respond_to_offer),
   * уход (leave_scene) и блокировка (block_character). Единый путь для
   * модельного вызова и ручного act(). События исполненного по согласию
   * действия и личные уведомления создаёт сам исполнитель (offers/stops).
   */
  private runSceneControlTool(
    sceneId: number,
    turn: number,
    character: Character,
    participants: Character[],
    toolName: string,
    args: Record<string, unknown>
  ): {
    call: ActionCall;
    stateChanges: { characterId: number; key: string; value: unknown }[];
    relationChanges: { fromId: number; toId: number; value: number }[];
    sceneEnded?: boolean;
  } {
    if (toolName === RESPOND_TOOL_NAME) {
      const scene = getScene(sceneId);
      const r = executeRespond({
        sceneId,
        turn,
        responder: character,
        participants,
        args,
        execTool: (tool, actor, toolArgs) =>
          executeTool({
            tool,
            actor,
            participants,
            args: toolArgs,
            scene,
            turn,
            skipConsent: true,
          }),
        // Комбо: исполнение по согласию — полноправный шаг цепочки.
        onExecuted: (tool, actor, ex) => {
          const target =
            ex.targetId != null ? (participants.find((p) => p.id === ex.targetId) ?? null) : null;
          const fired = checkCombos({ sceneId, turn, actor, toolName: tool.name, target });
          return {
            note: fired.map((f) => f.resultNote).join(""),
            stateChanges: fired.flatMap((f) => f.stateChanges),
            relationChanges: fired.flatMap((f) => f.relationChanges),
          };
        },
      });
      return { call: r.call, stateChanges: r.stateChanges, relationChanges: r.relationChanges };
    }
    if (toolName === LEAVE_SCENE_TOOL_NAME) {
      const r = executeLeave({ sceneId, turn, actor: character, participants, args });
      const sceneEnded = this.dropParticipantAndFinishIfLonely(sceneId, turn, r.leftCharId!);
      return {
        call: r.call,
        stateChanges: r.stateChanges,
        relationChanges: r.relationChanges,
        sceneEnded,
      };
    }
    if (toolName === BLOCK_TOOL_NAME) {
      const r = executeBlock({ sceneId, turn, actor: character, participants, args });
      const sceneEnded = r.blockedPair ? this.finishIfNoConversation(sceneId, turn) : false;
      return {
        call: r.call,
        stateChanges: r.stateChanges,
        relationChanges: r.relationChanges,
        sceneEnded,
      };
    }
    throw new Error(`Неизвестный управляющий инструмент ${toolName}`);
  }

  /**
   * Убрать ушедшего из ротации хода и сжечь его предложения. Если после
   * ухода (с учётом блокировок) общаться больше не с кем — сцена завершается.
   */
  private dropParticipantAndFinishIfLonely(
    sceneId: number,
    turn: number,
    charId: number
  ): boolean {
    const run = this.runs.get(sceneId);
    if (run) {
      const i = run.charIds.indexOf(charId);
      if (i >= 0) {
        run.charIds.splice(i, 1);
        // Индекс подводим так, чтобы advance() выдал ход следующему по порядку.
        if (i < run.index) run.index -= 1;
        else if (i === run.index && run.charIds.length > 0)
          run.index = (run.index - 1 + run.charIds.length) % run.charIds.length;
      }
    }
    for (const o of listPendingOffersForScene(sceneId)) {
      if (o.fromId === charId || o.toId === charId) setOfferStatus(o.id, "expired", null);
    }
    return this.finishIfNoConversation(sceneId, turn);
  }

  /**
   * Причина, почему общение в сцене невозможно (ушли или переблокировали всех),
   * или null, если разговор ещё жив. Свежая сольная сцена — не «мёртвая»:
   * смерти предшествует хотя бы один уход/блокировка.
   */
  private conversationDeadReason(sceneId: number): string | null {
    const leftIds = new Set(getSceneLeftIds(sceneId));
    const blocks = listSceneBlocks(sceneId);
    if (leftIds.size === 0 && blocks.length === 0) return null;
    const participants = getSceneParticipants(sceneId)
      .map((id) => getCharacter(id))
      .filter((c): c is Character => c !== null && !leftIds.has(c.id));
    if (participants.length < 2) return "участников меньше двух";
    for (let i = 0; i < participants.length; i++) {
      for (let j = i + 1; j < participants.length; j++) {
        if (!isPairBlocked(sceneId, participants[i].id, participants[j].id)) return null;
      }
    }
    return "общение прекратилось (уходы и блокировки)";
  }

  /**
   * Есть ли в сцене ещё живая (незаблокированная, не ушедшая) пара участников.
   * Если нет — генерация бессмысленна: сцена завершается, токены экономятся.
   */
  private finishIfNoConversation(sceneId: number, turn: number): boolean {
    const reason = this.conversationDeadReason(sceneId);
    if (reason == null) return false;
    const run = this.runs.get(sceneId);
    if (run) {
      run.status = "paused";
      run.abort?.abort();
      this.runs.delete(sceneId);
    }
    setSceneStatus(sceneId, "finished");
    getHub().emitEvent(
      appendEvent(getDb(), sceneId, turn, "system", null, "all", {
        message: `Сцена завершена: ${reason}.`,
      })
    );
    this.emitStatus(sceneId);
    return true;
  }

  /**
   * Виртуальные тулы (магазин/заявления/одежда): не хранятся в БД и доступны
   * всем участникам без привязки в toolIds. Единый путь для модельного
   * вызова и ручного act — правила денег/одежды/заявлений не обходятся.
   */
  private runVirtualTool(
    sceneId: number,
    turn: number,
    character: Character,
    participants: Character[],
    toolName: string,
    args: Record<string, unknown>
  ): {
    call: ActionCall;
    stateChanges: { characterId: number; key: string; value: unknown }[];
    relationChanges: { fromId: number; toId: number; value: number }[];
  } {
    const callId = `vt_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
    const none = { call: null as unknown as ActionCall, stateChanges: [], relationChanges: [] };

    if (toolName === SHOP_BROWSE_TOOL || toolName === SHOP_BUY_TOOL) {
      // Магазин существует, когда в нём есть товары ИЛИ продаваемая одежда (price > 0).
      const hasShopItems =
        listProducts().length > 0 || listGarments().some((g) => g.price > 0);
      if (!hasShopItems) {
        return {
          call: {
            callId,
            toolName,
            args,
            ok: false,
            result: "Магазина в этом мире нет — покупать нечего.",
            observation: "",
            audience: "none",
          },
          stateChanges: [],
          relationChanges: [],
        };
      }
    }
    if (toolName === SHOP_BROWSE_TOOL) {
      // Витрина магазина: только самому агенту.
      return {
        call: {
          callId,
          toolName,
          args,
          ok: true,
          result: buildCatalogText(character),
          observation: "",
          audience: [character.id],
        },
        stateChanges: [],
        relationChanges: [],
      };
    }
    if (toolName === SHOP_BUY_TOOL) {
      const ex = executeShopBuy({ actor: character, participants, args, sceneId });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.audience,
        },
        stateChanges: ex.stateChanges,
        relationChanges: ex.relationChanges,
      };
    }
    if (toolName === REVEAL_TOOL_NAME) {
      const ex = executeReveal({ actor: character, participants, args });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.audience,
        },
        stateChanges: [],
        relationChanges: [],
      };
    }
    if (toolName === UNDRESS_TOOL_NAME) {
      const ex = executeUndress({ sceneId, turn, actor: character, participants, args });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.audience,
        },
        stateChanges: ex.stateChanges,
        relationChanges: [],
      };
    }
    if (toolName === GO_TOOL_NAME) {
      const ex = executeGoTo({ sceneId, actor: character, args });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.audience,
        },
        stateChanges: [],
        relationChanges: [],
      };
    }
    if (toolName === INVITE_TOOL_NAME) {
      const ex = executeInvite({ sceneId, actor: character, participants, args });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.audience,
        },
        stateChanges: [],
        relationChanges: [],
      };
    }
    if (toolName === WEAR_TOOL_NAME) {
      const ex = executeWear({ actor: character, args });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.audience,
        },
        stateChanges: ex.stateChanges,
        relationChanges: [],
      };
    }
    if (toolName === SAY_TOOL_NAME) {
      const ex = executeSay({ actor: character, participants, args });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.audience,
          targetId: ex.targetId,
        },
        stateChanges: [],
        relationChanges: [],
      };
    }
    if (toolName === WHISPER_TOOL_NAME) {
      const ex = executeWhisper({ actor: character, participants, args });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.audience,
          targetId: ex.targetId,
        },
        stateChanges: [],
        relationChanges: [],
      };
    }
    if (toolName === TEXT_TOOL_NAME) {
      const ex = executeTextMessage({ actor: character, participants, args });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.audience,
          targetId: ex.targetId,
        },
        stateChanges: [],
        relationChanges: [],
      };
    }
    if (toolName === WARDROBE_BROWSE_TOOL_NAME) {
      return {
        call: {
          callId,
          toolName,
          args,
          ok: true,
          result: wardrobeTextFor(character),
          observation: "",
          audience: [character.id],
        },
        stateChanges: [],
        relationChanges: [],
      };
    }
    if (toolName === WEAR_GARMENT_TOOL_NAME) {
      const ex = wearOwnedGarment({ actor: character, args });
      return {
        call: {
          callId,
          toolName,
          args,
          ok: ex.ok,
          result: ex.result,
          observation: ex.observation,
          audience: ex.ok ? "all" : "none",
        },
        stateChanges: ex.stateChanges,
        relationChanges: [],
      };
    }
    return none;
  }

  /**
   * Ручной вызов инструмента от лица персонажа: те же валидация,
   * границы, эффекты на state и событие с аудиторией, что и у ИИ.
   * iteration = -1, чтобы реконструкция контекста не склеивала
   * ручные действия с модельными вызовами того же хода.
   */
  act(
    sceneId: number,
    characterId: number,
    toolName: string,
    args: Record<string, unknown>,
    opts?: { noAutoResume?: boolean }
  ): { event: SimEvent; ok: boolean; result: string } {
    const scene = getScene(sceneId);
    if (!scene) throw new Error("Сцена не найдена");
    const character = requireSceneCharacter(sceneId, characterId);
    const participants = getSceneParticipants(sceneId)
      .map((id) => getCharacter(id))
      .filter((c): c is Character => c !== null);
    const rt = this.getRuntime(sceneId);
    const turn = rt.turn + (rt.status === "running" ? 1 : 0);
    const shouldAutoResume = (ok: boolean) =>
      !opts?.noAutoResume && ok && !READ_ONLY_TOOLS.has(toolName);

    // Виртуальные тулы доступны всем и без привязки в toolIds.
    if (
      toolName === RESPOND_TOOL_NAME ||
      toolName === LEAVE_SCENE_TOOL_NAME ||
      toolName === BLOCK_TOOL_NAME
    ) {
      // Управляющие тулы сцены: тот же путь, что и у модели (единая механика).
      const res = this.runSceneControlTool(sceneId, turn, character, participants, toolName, args);
      const ev = appendEvent(getDb(), sceneId, turn, "action", character.id, res.call.audience, {
        iteration: -1,
        calls: [{ ...res.call, rawArgs: JSON.stringify(res.call.args) }],
        stateChanges: res.stateChanges.length > 0 ? res.stateChanges : undefined,
        relationChanges: res.relationChanges.length > 0 ? res.relationChanges : undefined,
      });
      getHub().emitEvent(ev);
      if (res.stateChanges.length > 0 || res.relationChanges.length > 0)
        getHub().emitParticipants(sceneId);
      if (!res.sceneEnded && shouldAutoResume(res.call.ok)) this.autoResume(sceneId);
      return { event: ev, ok: res.call.ok, result: res.call.result };
    }
    if (
      toolName === SHOP_BROWSE_TOOL ||
      toolName === SHOP_BUY_TOOL ||
      toolName === REVEAL_TOOL_NAME ||
      toolName === UNDRESS_TOOL_NAME ||
      toolName === WEAR_TOOL_NAME ||
      toolName === GO_TOOL_NAME ||
      toolName === INVITE_TOOL_NAME ||
      toolName === SAY_TOOL_NAME ||
      toolName === WHISPER_TOOL_NAME ||
      toolName === TEXT_TOOL_NAME ||
      toolName === WARDROBE_BROWSE_TOOL_NAME ||
      toolName === WEAR_GARMENT_TOOL_NAME
    ) {
      const vir = this.runVirtualTool(sceneId, turn, character, participants, toolName, args);
      const ev = appendEvent(getDb(), sceneId, turn, "action", character.id, vir.call.audience, {
        iteration: -1,
        calls: [{ ...vir.call, rawArgs: JSON.stringify(vir.call.args) }],
        stateChanges: vir.stateChanges.length > 0 ? vir.stateChanges : undefined,
        relationChanges: vir.relationChanges.length > 0 ? vir.relationChanges : undefined,
      });
      getHub().emitEvent(ev);
      if (
        vir.stateChanges.length > 0 ||
        vir.relationChanges.length > 0 ||
        (toolName === GO_TOOL_NAME && vir.call.ok)
      ) {
        getHub().emitParticipants(sceneId);
      }
      if (shouldAutoResume(vir.call.ok)) this.autoResume(sceneId);
      return { event: ev, ok: vir.call.ok, result: vir.call.result };
    }

    const tools = getToolsByIds(character.toolIds);
    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      const available = tools.map((t) => t.name).join(", ") || "(нет инструментов у персонажа)";
      throw new Error(`Инструмент "${toolName}" недоступен персонажу. Доступны: ${available}`);
    }

    // Единая валидация с enum-инъекцией, как у ИИ-агента
    const otherNames = participants.filter((p) => p.id !== character.id).map((p) => p.name);
    const enumSchema = tool.parametersSchema?.type
      ? withEntityEnums(tool.parametersSchema, tool.targetParam, {
          participants: otherNames,
          places: listPlaces().map((p) => p.name),
          products: [
            ...listProducts().map((p) => p.name),
            ...listGarments()
              .filter((g) => g.price > 0)
              .map((g) => g.name),
          ],
          slots: listClothingSlots().map((s) => s.slot),
          attributes: listAttributes().map((a) => a.key),
        })
      : tool.parametersSchema;

    const ex = executeTool({
      tool: { ...tool, parametersSchema: enumSchema },
      actor: character,
      participants,
      args,
      scene,
      turn,
    });
    let actResult = ex.result;
    const allStateChanges = [...ex.stateChanges];
    const allRelationChanges = [...ex.relationChanges];
    // Комбо при ручном действии — тот же путь, что и у модели (сохраняя stateChanges/relationChanges!).
    if (ex.ok && !ex.offered) {
      const comboTarget =
        tool.audience === "target" && tool.targetParam
          ? resolveTargetByName(participants, args[tool.targetParam])
          : null;
      for (const f of checkCombos({ sceneId, turn, actor: character, toolName, target: comboTarget })) {
        actResult += f.resultNote;
        allStateChanges.push(...f.stateChanges);
        allRelationChanges.push(...f.relationChanges);
      }
    }
    const callId = `manual_${Date.now().toString(36)}`;
    const ev = appendEvent(getDb(), sceneId, turn, "action", character.id, ex.audience, {
      iteration: -1,
      calls: [
        {
          callId,
          toolName,
          args,
          rawArgs: JSON.stringify(args),
          ok: ex.ok,
          result: actResult,
          observation: ex.observation,
          audience: ex.audience,
          outcome: ex.outcome?.outcomeId,
          targetId: ex.targetId,
          offered: ex.offered || undefined,
          offerId: ex.offered ? ex.offerId : undefined,
        },
      ],
      stateChanges: allStateChanges.length > 0 ? allStateChanges : undefined,
      relationChanges: allRelationChanges.length > 0 ? allRelationChanges : undefined,
    });
    getHub().emitEvent(ev);
    // Исход и рост навыка при ручном действии — те же личные уведомления, что и у ИИ.
    if (ex.outcome) {
      getHub().emitEvent(
        appendEvent(getDb(), sceneId, turn, "director", null, [ex.outcome.targetId], {
          text: ex.outcome.noticeTarget,
        })
      );
    }
    // Рост навыка при ручном действии — то же личное уведомление, что и у ИИ.
    for (const up of ex.skillUps ?? []) {
      getHub().emitEvent(
        appendEvent(getDb(), sceneId, turn, "system", character.id, [character.id], {
          message: `Практика: навык «${up.label}» вырос до уровня ${up.toLevel}/${up.maxLevel} — ты чувствуешь, что начинает получаться лучше.`,
        })
      );
    }
    if (allStateChanges.length > 0 || allRelationChanges.length > 0)
      getHub().emitParticipants(sceneId);
    if (shouldAutoResume(ex.ok)) this.autoResume(sceneId);
    return { event: ev, ok: ex.ok, result: actResult };
  }
}

function requireSceneCharacter(sceneId: number, characterId: number): Character {
  const scene = getScene(sceneId);
  if (!scene) throw new Error("Сцена не найдена");
  if (!getSceneParticipants(sceneId).includes(characterId))
    throw new Error("Персонаж не участвует в этой сцене");
  const character = getCharacter(characterId);
  if (!character) throw new Error("Персонаж не найден");
  return character;
}

/** id ИИ-персонажей сцены (люди и ушедшие через leave_scene в ротацию не попадают). */
function aiParticipantIds(sceneId: number): number[] {
  const left = new Set(getSceneLeftIds(sceneId));
  return getSceneParticipants(sceneId).filter((id) => {
    if (left.has(id)) return false;
    const c = getCharacter(id);
    return c != null && !c.isHuman;
  });
}

function mergeAudiences(list: Audience[]): Audience {
  const ids = new Set<number>();
  let sawAll = false;
  for (const a of list) {
    if (a === "all") sawAll = true;
    else if (Array.isArray(a)) a.forEach((id) => ids.add(id));
  }
  if (sawAll) return "all";
  if (ids.size === 0) return "none";
  return [...ids];
}

/** Глубокий клон JSON-схемы параметров (enum-ы пишем в клон, не в спецификацию). */
function cloneParams(p: Record<string, unknown> | undefined): Record<string, unknown> {
  return JSON.parse(JSON.stringify(p ?? { type: "object", properties: {} })) as Record<
    string,
    unknown
  >;
}

/** Клон спецификации с enum допустимых значений одного параметра. */
function withSpecEnum(spec: ToolSpec, param: string, values: string[]): ToolSpec {
  const parameters = cloneParams(spec.parameters);
  if (values.length > 0) {
    const props = (parameters.properties ?? (parameters.properties = {})) as Record<
      string,
      Record<string, unknown>
    >;
    props[param] = { ...(props[param] ?? { type: "string" }), enum: values };
  }
  return { ...spec, parameters };
}

interface EntityEnumCtx {
  participants: string[];
  places: string[];
  products: string[];
  slots: string[];
  attributes: string[];
}

/**
 * enum-ы для схемы DB-тула: получатель (targetParam) — имена участников;
 * свойства с x-entity ("character"|"place"|"product"|"slot"|"attribute")
 * получают списки существующих сущностей мира. Агент выбирает, а не гадает.
 */
function withEntityEnums(
  schema: Record<string, unknown>,
  targetParam: string | null,
  ctx: EntityEnumCtx
): Record<string, unknown> {
  const params = cloneParams(schema);
  const props = (params.properties ?? (params.properties = {})) as Record<
    string,
    Record<string, unknown>
  >;
  if (targetParam && props[targetParam] && ctx.participants.length > 0) {
    props[targetParam] = { ...props[targetParam], enum: ctx.participants };
  }
  for (const def of Object.values(props)) {
    const ref = def?.["x-entity"];
    if (typeof ref !== "string") continue;
    delete def["x-entity"];
    const values =
      ref === "character"
        ? ctx.participants
        : ref === "place"
          ? ctx.places
          : ref === "product" || ref === "garment"
            ? ctx.products
            : ref === "slot"
              ? ctx.slots
              : ref === "attribute"
                ? ctx.attributes
                : null;
    if (values && values.length > 0) def.enum = values;
  }
  return params;
}

/**
 * Сколько последних подряд идущих действий персонажа совпадают с ключом
 * `tool|args` — для анти-спам защиты.
 */
function recentRepeatCount(
  db: ReturnType<typeof getDb>,
  sceneId: number,
  actorId: number,
  key: string
): number {
  const rows = db
    .prepare(
      "SELECT payload FROM events WHERE scene_id = ? AND actor_id = ? AND type = 'action' ORDER BY id DESC LIMIT 8"
    )
    .all(sceneId, actorId) as unknown as { payload: string }[];
  let count = 0;
  for (const r of rows) {
    try {
      const payload = JSON.parse(r.payload) as { calls?: { toolName: string; args: unknown }[] };
      const matches = (payload.calls ?? []).some(
        (c) => `${c.toolName}|${JSON.stringify(c.args)}` === key
      );
      if (matches) count += 1;
      else break;
    } catch {
      break;
    }
  }
  return count;
}

const g = globalThis as unknown as { __simEngine?: Engine };

export function getEngine(): Engine {
  if (!g.__simEngine) g.__simEngine = new Engine();
  return g.__simEngine;
}
