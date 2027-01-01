"use client";

import { Fragment, use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowDown,
  ArrowLeft,
  Check,
  Clapperboard,
  Eye,
  EyeOff,
  Gamepad2,
  Inbox,
  MapPin,
  Megaphone,
  MessageSquare,
  Pause,
  Play,
  RotateCcw,
  Send,
  Settings2,
  SkipForward,
  Smartphone,
  Square,
  Trophy,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import { Badge, Btn, ErrorText, Field, IconBtn, Input, StatusBadge, Textarea } from "@/components/ui";
import { confirmDialog } from "@/components/ConfirmHost";
import { Dropdown } from "@/components/Dropdown";
import { api, apiPatch, apiPost } from "@/components/api";
import { EventFeedItem, type SceneParticipant } from "@/components/scene/EventFeedItem";
import { ParticipantSidebar } from "@/components/scene/ParticipantSidebar";
import { ApiInspectorDrawer } from "@/components/scene/ApiInspectorDrawer";
import type {
  ApiLog,
  AttributeDef,
  Audience,
  CharacterScore,
  ClothingSlot,
  FinishCondition,
  Garment,
  Place,
  Scene,
  SceneStatus,
  ShopProduct,
  SimEvent,
  StreamMessage,
  Tool,
  ToolRequest,
} from "@/lib/types";

interface RequestRow extends ToolRequest {
  characterName: string;
  characterEmoji: string;
  sceneName: string;
}

/** Активное предложение сцены (GET /api/scenes/:id/offers). */
interface SceneOffer {
  id: number;
  toolName: string;
  toolTitle: string;
  fromId: number;
  fromName: string;
  fromEmoji: string;
  toId: number;
  toName: string;
  toEmoji: string;
  args: Record<string, unknown>;
}

/** Канал речевого ввода от имени персонажа в нижней панели. */
type SpeechChannel = "say" | "whisper" | "text_message" | "thought";

/** Пресеты паузы между ходами агентов (мс). */
const DELAY_PRESETS = [0, 1000, 2000, 5000, 10000, 15000, 30000];
const delayLabel = (ms: number) => (ms === 0 ? "пауза: выкл" : `пауза: ${ms / 1000} с`);

const placeOptionsOf = (places: Place[]) => [
  { value: "", label: "— не задано —" },
  ...places.map((p) => ({ value: p.name, label: p.name })),
];

function makeCondition(type: FinishCondition["type"], characterId?: number): FinishCondition {
  const base: FinishCondition =
    type === "toolCall"
      ? { type, toolName: "" }
      : type === "outcome"
        ? { type, toolName: "", outcomeId: "" }
        : { type, key: "", op: ">=", value: 0 };
  return characterId == null ? base : { ...base, characterId };
}

function patchCondition(c: FinishCondition, patch: Record<string, unknown>): FinishCondition {
  const next = { ...c } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  return next as FinishCondition;
}

const PALETTE = [
  "text-violet-300",
  "text-rose-300",
  "text-sky-300",
  "text-emerald-300",
  "text-amber-300",
  "text-cyan-300",
  "text-fuchsia-300",
  "text-orange-300",
];

interface SceneData {
  scene: Scene;
  participants: SceneParticipant[];
  relations?: { fromId: number; toId: number; value: number }[];
  runtime: {
    status: SceneStatus;
    turn: number;
    nextCharacterId: number | null;
    spentApiCalls: number;
    spentTokens: number;
    spentPromptTokens?: number;
    spentCachedTokens?: number;
    spentCostUsd?: number;
  };
}

/** Видимость события персонажу (зеркало серверной модели). */
function visibleForCharacter(ev: SimEvent, cid: number): boolean {
  if (ev.type === "speech") return ev.actorId === cid;
  if (ev.actorId === cid) return true;
  if (ev.audience === "all") return true;
  if (ev.audience === "none") return false;
  return Array.isArray(ev.audience) && ev.audience.includes(cid);
}

export default function SceneRoomPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const sid = Number(id);

  const [data, setData] = useState<SceneData | null>(null);
  const [events, setEvents] = useState<SimEvent[]>([]);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState("");
  const [inputText, setInputText] = useState("");
  const [directorTarget, setDirectorTarget] = useState<string>("all");
  /** Тип личной инъекции Архитектора: мягкая мысль (thought) или безумное желание (impulse). */
  const [directorKind, setDirectorKind] = useState<"thought" | "impulse">("thought");
  /** Режим ввода: "director" | id персонажа */
  const [mode, setMode] = useState<string>("director");
  /** Канал общения персонажа: вслух (say) | шёпот (whisper) | телефон (text_message) | мысль */
  const [speechChannel, setSpeechChannel] = useState<SpeechChannel>("say");
  /** Кому адресована реплика/шёпот/сообщение ("" = всем для say) */
  const [speechTo, setSpeechTo] = useState<string>("");
  /** Чья лента: "architect" (всё) | id персонажа (игровой режим без спойлеров). */
  const [feedView, setFeedView] = useState<string>("architect");
  /** Показывать ли внутренние мысли (💭) в режиме Архитектора. */
  const [showThoughts, setShowThoughts] = useState(true);
  /** Идёт ли отправка реплики/сообщения из нижней панели. */
  const [sending, setSending] = useState(false);
  /** Текст ответной реплики при принятии/отклонении предложения из баннера игрока. */
  const [offerWords, setOfferWords] = useState<Record<number, string>>({});

  const [tools, setTools] = useState<Tool[]>([]);
  const [showActions, setShowActions] = useState(false);
  const [actionToolId, setActionToolId] = useState<number | null>(null);
  const [actionValues, setActionValues] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [actionSearch, setActionSearch] = useState("");
  /** Если true — в модалке действий выполнить действие, но не передавать ход ИИ сразу. */
  const [keepTurnAfterAction, setKeepTurnAfterAction] = useState(false);

  const [apiQuery, setApiQuery] = useState<{ characterId: number; turn: number } | null>(null);
  const [apiLogs, setApiLogs] = useState<ApiLog[] | null>(null);
  const [showScores, setShowScores] = useState(false);
  const [scores, setScores] = useState<CharacterScore[] | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsForm, setSettingsForm] = useState({
    setting: "",
    rulesExtra: "",
    turnDelayMs: 2500,
    maxTurns: 40,
    contextEvents: 100,
    pauseForHumans: false,
    maxApiCallsPerScene: 300,
    maxTokensPerScene: 1000000,
    allowToolRequests: false,
    allowAgentStops: true,
    place: "",
  });
  const [goalDrafts, setGoalDrafts] = useState<Record<string, string>>({});
  const [settingsSaved, setSettingsSaved] = useState(false);
  const [finishOn, setFinishOn] = useState(false);
  const [finishConditions, setFinishConditions] = useState<FinishCondition[]>([]);
  const [finishDelay, setFinishDelay] = useState(2);
  const [showRequests, setShowRequests] = useState(false);
  const [requests, setRequests] = useState<RequestRow[] | null>(null);
  const [requestReasons, setRequestReasons] = useState<Record<number, string>>({});
  const [requestBusy, setRequestBusy] = useState(0);
  const [offerBusy, setOfferBusy] = useState<number | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const lastIdRef = useRef(0);
  const [newCount, setNewCount] = useState(0);
  /** Фиксируем, выбрал ли пользователь режим ввода / вид ленты вручную. */
  const modeTouchedRef = useRef(false);
  const viewTouchedRef = useRef(false);

  const mergeEvents = useCallback((incoming: SimEvent[]) => {
    setEvents((prev) => {
      const byId = new Map<number, SimEvent>();
      for (const e of [...prev, ...incoming]) if (!byId.has(e.id)) byId.set(e.id, e);
      const merged = [...byId.values()].sort((a, b) => a.id - b.id);
      lastIdRef.current = merged.length > 0 ? merged[merged.length - 1].id : 0;
      return merged;
    });
  }, []);

  const charById = useMemo(() => {
    const m = new Map<number, SceneParticipant>();
    data?.participants.forEach((p) => m.set(p.id, p));
    return m;
  }, [data]);

  const toolByName = useMemo(() => {
    const m = new Map<string, Tool>();
    tools.forEach((t) => m.set(t.name, t));
    return m;
  }, [tools]);

  const colorOf = useCallback(
    (cid: number | null) => {
      if (!data || cid == null) return "text-muted";
      const i = data.participants.findIndex((p) => p.id === cid);
      return PALETTE[Math.max(0, i) % PALETTE.length];
    },
    [data]
  );

  const loadScene = useCallback(async () => {
    try {
      const d = await api<SceneData>(`/api/scenes/${sid}`);
      setData(d);
      setSettingsForm({
        setting: d.scene.setting,
        rulesExtra: d.scene.config.rulesExtra ?? "",
        turnDelayMs: d.scene.config.turnDelayMs,
        maxTurns: d.scene.config.maxTurns ?? 0,
        contextEvents: d.scene.config.contextEvents,
        pauseForHumans: d.scene.config.pauseForHumans ?? false,
        maxApiCallsPerScene: d.scene.config.maxApiCallsPerScene ?? 300,
        maxTokensPerScene: d.scene.config.maxTokensPerScene ?? 1000000,
        allowToolRequests: d.scene.config.allowToolRequests ?? false,
        allowAgentStops: d.scene.config.allowAgentStops ?? true,
        place: d.scene.config.place ?? "",
      });
      setFinishOn(d.scene.config.finish != null);
      setFinishConditions(d.scene.config.finish?.conditions ?? []);
      setFinishDelay(d.scene.config.finish?.delayTurns ?? 2);
      setGoalDrafts(
        Object.fromEntries(d.participants.map((p) => [String(p.id), p.goal ?? ""]))
      );
      const human = d.participants.find((p) => p.isHuman);
      // Если в сцене есть игрок-человек:
      // 1) по умолчанию вводим от его лица;
      // 2) по умолчанию включаем Игровой режим (глазами игрока, без спойлеров чужих целей и мыслей!).
      if (!modeTouchedRef.current && human) {
        setMode(String(human.id));
      }
      if (!viewTouchedRef.current && human) {
        setFeedView(String(human.id));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [sid]);

  useEffect(() => {
    loadScene();
    api<SimEvent[]>(`/api/scenes/${sid}/events`)
      .then((initial) => {
        setEvents((prev) => {
          if (prev.length === 0) {
            const sorted = [...initial].sort((a, b) => a.id - b.id);
            lastIdRef.current = sorted.length > 0 ? sorted[sorted.length - 1].id : 0;
            return sorted;
          }
          return prev;
        });
        mergeEvents([]);
      })
      .catch((e) => setError(e.message));
    api<Tool[]>("/api/tools").then(setTools).catch(() => {});
  }, [sid, loadScene, mergeEvents]);

  const reloadEvents = useCallback(async () => {
    try {
      const fresh = await api<SimEvent[]>(`/api/scenes/${sid}/events`);
      const sorted = [...fresh].sort((a, b) => a.id - b.id);
      lastIdRef.current = sorted.length > 0 ? sorted[sorted.length - 1].id : 0;
      setEvents(sorted);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [sid]);

  const loadRequests = useCallback(async () => {
    try {
      setRequests(await api<RequestRow[]>(`/api/tool-requests?sceneId=${sid}`));
    } catch {
      /* не критично */
    }
  }, [sid]);

  const [products, setProducts] = useState<ShopProduct[]>([]);
  const [garments, setGarments] = useState<Garment[]>([]);
  const [ownedGarments, setOwnedGarments] = useState<Garment[]>([]);
  const [hasHiddenAttrs, setHasHiddenAttrs] = useState(false);
  const [clothingSlots, setClothingSlots] = useState<ClothingSlot[]>([]);
  const hasClothing = clothingSlots.length > 0;
  const [places, setPlaces] = useState<Place[]>([]);
  const [attrs, setAttrs] = useState<AttributeDef[]>([]);
  const [offers, setOffers] = useState<SceneOffer[]>([]);

  const attrByKey = useMemo(() => {
    const m = new Map<string, AttributeDef>();
    attrs.forEach((a) => m.set(a.key, a));
    return m;
  }, [attrs]);

  const loadOffers = useCallback(async () => {
    try {
      setOffers(await api<SceneOffer[]>(`/api/scenes/${sid}/offers`));
    } catch {
      /* не критично */
    }
  }, [sid]);

  useEffect(() => {
    loadRequests();
    api<ShopProduct[]>("/api/products").then(setProducts).catch(() => {});
    api<Garment[]>("/api/garments").then(setGarments).catch(() => {});
    api<AttributeDef[]>("/api/attributes")
      .then((list) => {
        setAttrs(list);
        setHasHiddenAttrs(list.some((a) => a.visibility === "hidden"));
      })
      .catch(() => {});
    api<ClothingSlot[]>("/api/clothing-slots").then(setClothingSlots).catch(() => {});
    api<Place[]>("/api/places").then(setPlaces).catch(() => {});
    loadOffers();
  }, [loadRequests, loadOffers]);

  useEffect(() => {
    if (mode === "director") {
      setOwnedGarments([]);
      return;
    }
    api<{ owned: Garment[] }>(`/api/characters/${mode}/wardrobe`)
      .then((w) => setOwnedGarments(w.owned ?? []))
      .catch(() => setOwnedGarments([]));
  }, [mode]);

  // SSE подписка
  useEffect(() => {
    const es = new EventSource(`/api/stream?sceneId=${sid}`);
    es.onopen = () => {
      setConnected(true);
      if (lastIdRef.current > 0) {
        api<SimEvent[]>(`/api/scenes/${sid}/events?after=${lastIdRef.current}`)
          .then(mergeEvents)
          .catch(() => {});
      }
    };
    es.onerror = () => setConnected(false);
    es.onmessage = (m) => {
      let msg: StreamMessage;
      try {
        msg = JSON.parse(m.data) as StreamMessage;
      } catch {
        return;
      }
      if (msg.type === "event") {
        mergeEvents([msg.event]);
        if (!stickRef.current) setNewCount((n) => n + 1);
        loadOffers();
      } else if (msg.type === "status") {
        setData((d) =>
          d
            ? {
                ...d,
                runtime: {
                  status: msg.status,
                  turn: msg.turn,
                  nextCharacterId: msg.nextCharacterId,
                  spentApiCalls: msg.spentApiCalls ?? d.runtime.spentApiCalls,
                  spentTokens: msg.spentTokens ?? d.runtime.spentTokens,
                  spentPromptTokens: msg.spentPromptTokens ?? d.runtime.spentPromptTokens,
                  spentCachedTokens: msg.spentCachedTokens ?? d.runtime.spentCachedTokens,
                  spentCostUsd: msg.spentCostUsd ?? d.runtime.spentCostUsd,
                },
              }
            : d
        );
      } else if (msg.type === "participants") {
        loadScene();
      } else if (msg.type === "tool-requests") {
        loadRequests();
      }
    };
    return () => es.close();
  }, [sid, loadScene, mergeEvents, loadRequests, loadOffers]);

  useEffect(() => {
    if (stickRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [events, feedView, showThoughts]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    if (stickRef.current) setNewCount(0);
  };

  const jumpDown = () => {
    stickRef.current = true;
    setNewCount(0);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const control = async (action: string) => {
    setBusy(action);
    setError("");
    try {
      await apiPost(`/api/scenes/${sid}/control`, { action });
      await loadScene();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const restartDialogue = async () => {
    const ok = await confirmDialog({
      title: "Начать сцену заново?",
      message:
        "История диалога сотрётся, а состояния и отношения участников вернутся к стартовому снимку сцены.",
      confirmLabel: "Начать заново",
      cancelLabel: "Отмена",
      tone: "danger",
    });
    if (!ok) return;
    setBusy("resetFull");
    setError("");
    try {
      await apiPost(`/api/scenes/${sid}/reset`, { full: true });
      await loadScene();
      await reloadEvents();
      await loadOffers();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const modeChar = mode !== "director" ? charById.get(Number(mode)) ?? null : null;
  const otherParticipants = useMemo(
    () => (data?.participants ?? []).filter((p) => p.id !== modeChar?.id && !p.leftScene),
    [data, modeChar]
  );

  // Автоподстановка адресата для приватных каналов (whisper / text_message)
  useEffect(() => {
    if (
      (speechChannel === "whisper" || speechChannel === "text_message") &&
      !otherParticipants.some((p) => p.name === speechTo) &&
      otherParticipants.length > 0
    ) {
      setSpeechTo(otherParticipants[0].name);
    }
  }, [speechChannel, otherParticipants, speechTo]);

  /**
   * Отправка из главной строки ввода:
   * - В режиме Архитектора → /inject (событие мира или мысль в голову);
   * - В режиме Персонажа → say (вслух всем!), whisper (шёпот одному), text_message (телефон)
   *   или thought (личная мысль через /say). Теперь речь человека ГАРАНТИРОВАННО слышна ИИ!
   */
  const send = async () => {
    const text = inputText.trim();
    if (!text || sending) return;
    setError("");
    setSending(true);
    try {
      if (mode === "director") {
        const audience: Audience =
          directorTarget === "all" ? "all" : [Number(directorTarget)];
        await apiPost(`/api/scenes/${sid}/inject`, {
          text,
          audience,
          kind: directorTarget === "all" ? "thought" : directorKind,
        });
      } else if (modeChar) {
        if (speechChannel === "thought") {
          await apiPost(`/api/scenes/${sid}/say`, { characterId: modeChar.id, text });
        } else if (speechChannel === "say") {
          const args: Record<string, unknown> = { phrase: text };
          if (speechTo) args.to = speechTo;
          await apiPost(`/api/scenes/${sid}/act`, {
            characterId: modeChar.id,
            toolName: "say",
            args,
          });
        } else if (speechChannel === "whisper") {
          if (!speechTo) throw new Error("Выберите, кому шепнуть");
          await apiPost(`/api/scenes/${sid}/act`, {
            characterId: modeChar.id,
            toolName: "whisper",
            args: { to: speechTo, phrase: text },
          });
        } else if (speechChannel === "text_message") {
          if (!speechTo) throw new Error("Выберите получателя сообщения");
          await apiPost(`/api/scenes/${sid}/act`, {
            characterId: modeChar.id,
            toolName: "text_message",
            args: { to: speechTo, text },
          });
        }
      }
      setInputText("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const placeOptions = placeOptionsOf(places);
  const settingsPlaceOptions =
    settingsForm.place && !placeOptions.some((o) => o.value === settingsForm.place)
      ? [
          ...placeOptions,
          { value: settingsForm.place, label: `${settingsForm.place} (нет в реестре)` },
        ]
      : placeOptions;
  const toolOptions = tools.map((t) => ({
    value: t.name,
    label: t.title ? `${t.title} · ${t.name}` : t.name,
  }));

  const shopItems = [
    ...products.map((p) => ({ name: p.name, emoji: p.emoji, price: p.price })),
    ...garments.filter((g) => g.price > 0).map((g) => ({ name: g.name, emoji: g.emoji, price: g.price })),
  ];

  // Виртуальные тулы для модалки действий и быстрых чипов
  const shopPseudoTools: Tool[] =
    shopItems.length > 0
      ? [
          {
            id: -1,
            name: "shop_browse",
            title: "Заглянуть в магазин",
            description: "Посмотреть ассортимент и цены. Бесплатно (ход не сгорает).",
            parametersSchema: { type: "object", properties: {} },
            audience: "self",
            targetParam: null,
            observationTemplate: "",
            effects: [],
            cost: 0,
            origin: "manual",
            createdBy: null,
            trainsSkill: "",
            outcomes: [],
            createdAt: "",
          },
          {
            id: -2,
            name: "shop_buy",
            title: "Купить / подарить",
            description: `Купить товар или сделать подарок. В наличии: ${shopItems
              .slice(0, 12)
              .map((p) => `${p.name} ($${p.price})`)
              .join(", ")}`,
            parametersSchema: {
              type: "object",
              properties: {
                item: { type: "string", description: "Название товара" },
                for: { type: "string", description: "Кому подарить (необязательно)" },
              },
              required: ["item"],
            },
            audience: "all",
            targetParam: null,
            observationTemplate: "{name} покупает {item}",
            effects: [],
            cost: 0,
            origin: "manual",
            createdBy: null,
            trainsSkill: "",
            outcomes: [],
            createdAt: "",
          },
        ]
      : [];

  const virtualPseudoTools: Tool[] = [];
  if (hasHiddenAttrs) {
    virtualPseudoTools.push({
      id: -3,
      name: "reveal_attribute",
      title: "Заявить о характеристике",
      description:
        "Сообщить о своей скрытой характеристике — правду или блеф. При проверке ложь вскроется.",
      parametersSchema: {
        type: "object",
        properties: {
          attribute: { type: "string", description: "Характеристика" },
          value: { type: "string", description: "Заявленное значение" },
          to: { type: "string", description: "Кому говоришь (пусто = все)" },
        },
        required: ["attribute", "value"],
      },
      audience: "all",
      targetParam: null,
      observationTemplate: "{name} заявляет о себе",
      effects: [],
      cost: 0,
      origin: "manual",
      createdBy: null,
      trainsSkill: "",
      outcomes: [],
      createdAt: "",
    });
  }
  if (hasClothing) {
    virtualPseudoTools.push(
      {
        id: -4,
        name: "undress",
        title: "Снять одежду",
        description: "Снять предмет со слота (зависит от места и слоёв).",
        parametersSchema: {
          type: "object",
          properties: { slot: { type: "string", description: "Слот одежды" } },
          required: ["slot"],
        },
        audience: "all",
        targetParam: null,
        observationTemplate: "{name} снимает одежду",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      },
      {
        id: -5,
        name: "wear",
        title: "Надеть обратно",
        description: "Надеть ранее снятый предмет обратно.",
        parametersSchema: {
          type: "object",
          properties: { slot: { type: "string", description: "Слот одежды" } },
          required: ["slot"],
        },
        audience: "all",
        targetParam: null,
        observationTemplate: "{name} надевает одежду",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      }
    );
  }
  if (places.length > 0) {
    const placeList = places.map((p) => `«${p.name}»`).join(", ");
    virtualPseudoTools.push(
      {
        id: -6,
        name: "go_to",
        title: "Перейти в место",
        description: `Сменить локацию сцены. Доступно: ${placeList}.`,
        parametersSchema: {
          type: "object",
          properties: { place: { type: "string", description: "Название места" } },
          required: ["place"],
        },
        audience: "all",
        targetParam: null,
        observationTemplate: "{name} отправляется: {place}",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      },
      {
        id: -7,
        name: "invite",
        title: "Пригласить в место",
        description: `Лично пригласить персонажа перейти в другое место. Доступно: ${placeList}.`,
        parametersSchema: {
          type: "object",
          properties: {
            to: { type: "string", description: "Имя персонажа" },
            place: { type: "string", description: "Название места" },
            say: { type: "string", description: "Что сказать (необязательно)" },
          },
          required: ["to", "place"],
        },
        audience: "target",
        targetParam: "to",
        observationTemplate: "{name} приглашает {to}: {place}",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      }
    );
  }

  const myPendingOffers = offers.filter((o) => o.toId === modeChar?.id);
  if (myPendingOffers.length > 0) {
    virtualPseudoTools.push({
      id: -8,
      name: "respond_to_offer",
      title: "Ответить на предложение",
      description: "Принять или отклонить входящее предложение.",
      parametersSchema: {
        type: "object",
        properties: {
          offer: { type: "string", description: "id предложения" },
          decision: { type: "string", description: "accept или decline" },
          words: { type: "string", description: "Что сказать (необязательно)" },
        },
        required: ["offer", "decision"],
      },
      audience: "all",
      targetParam: null,
      observationTemplate: "{name} отвечает на предложение",
      effects: [],
      cost: 0,
      origin: "manual",
      createdBy: null,
      trainsSkill: "",
      outcomes: [],
      createdAt: "",
    });
  }

  if (data?.scene.config.allowAgentStops ?? true) {
    virtualPseudoTools.push(
      {
        id: -9,
        name: "leave_scene",
        title: "Уйти из сцены",
        description: "Покинуть сцену навсегда.",
        parametersSchema: { type: "object", properties: {} },
        audience: "all",
        targetParam: null,
        observationTemplate: "{name} уходит из сцены",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      },
      {
        id: -10,
        name: "block_character",
        title: "Заблокировать",
        description: "Разорвать всякий контакт с участником.",
        parametersSchema: {
          type: "object",
          properties: { target: { type: "string", description: "Имя участника" } },
          required: ["target"],
        },
        audience: "all",
        targetParam: "target",
        observationTemplate: "{name} блокирует {target}",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      }
    );
  }

  if ((data?.participants.length ?? 0) > 1) {
    virtualPseudoTools.push(
      {
        id: -11,
        name: "say",
        title: "Сказать вслух",
        description: "Сказать вслух — слышат ВСЕ в сцене.",
        parametersSchema: {
          type: "object",
          properties: {
            phrase: { type: "string", description: "Что сказать" },
            to: { type: "string", description: "К кому обращаешься (необязательно)" },
          },
          required: ["phrase"],
        },
        audience: "all",
        targetParam: "to",
        observationTemplate: "{name} говорит: «…»",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      },
      {
        id: -15,
        name: "whisper",
        title: "Шепнуть на ухо",
        description: "Сказать наедине/шёпотом — слышит только адресат.",
        parametersSchema: {
          type: "object",
          properties: {
            to: { type: "string", description: "Кому шепнуть" },
            phrase: { type: "string", description: "Что шепнуть" },
          },
          required: ["to", "phrase"],
        },
        audience: "target",
        targetParam: "to",
        observationTemplate: "🤫 {name} шепчет {to}: «…»",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      },
      {
        id: -12,
        name: "text_message",
        title: "Написать в телефон",
        description: "Личное сообщение в мессенджер — видит только получатель.",
        parametersSchema: {
          type: "object",
          properties: {
            text: { type: "string", description: "Текст сообщения" },
            to: { type: "string", description: "Имя получателя" },
          },
          required: ["text", "to"],
        },
        audience: "target",
        targetParam: "to",
        observationTemplate: "📱 {name} пишет {to}: «…»",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      }
    );
  }

  if (hasClothing) {
    virtualPseudoTools.push(
      {
        id: -13,
        name: "wardrobe_browse",
        title: "Мой гардероб",
        description: "Посмотреть свой шкаф (бесплатно, ход не сгорает).",
        parametersSchema: { type: "object", properties: {} },
        audience: "self",
        targetParam: null,
        observationTemplate: "{name} смотрит в гардероб",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      },
      {
        id: -14,
        name: "wear_garment",
        title: "Переодеться из шкафа",
        description: "Надеть предмет из своего гардероба.",
        parametersSchema: {
          type: "object",
          properties: { garment: { type: "string", description: "Название предмета" } },
          required: ["garment"],
        },
        audience: "all",
        targetParam: null,
        observationTemplate: "{name} переодевается",
        effects: [],
        cost: 0,
        origin: "manual",
        createdBy: null,
        trainsSkill: "",
        outcomes: [],
        createdAt: "",
      }
    );
  }

  const charOwnTools = modeChar ? tools.filter((t) => modeChar.toolIds.includes(t.id)) : [];
  const modeTools = modeChar
    ? [...charOwnTools, ...shopPseudoTools, ...virtualPseudoTools]
    : [];
  const selectedTool = modeTools.find((t) => t.id === actionToolId) ?? null;

  /** Быстрые чипы действий над полем ввода игрока (самые частые действия + магазин/места). */
  const quickTools = useMemo(() => {
    if (!modeChar) return [];
    const featured = charOwnTools.slice(0, 6);
    const extras = [
      shopPseudoTools.find((t) => t.name === "shop_buy"),
      virtualPseudoTools.find((t) => t.name === "invite"),
      virtualPseudoTools.find((t) => t.name === "go_to"),
      virtualPseudoTools.find((t) => t.name === "undress"),
    ].filter((t): t is Tool => Boolean(t));
    return [...featured, ...extras];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modeChar?.id, tools, products.length, places.length, hasClothing]);

  const filteredTools = (() => {
    const q = actionSearch.trim().toLowerCase();
    if (!q) return modeTools;
    return modeTools.filter((t) =>
      [t.name, t.title, t.description].some((s) => s.toLowerCase().includes(q))
    );
  })();

  const closeActions = () => {
    setShowActions(false);
    setActionToolId(null);
    setActionError("");
  };

  useEffect(() => {
    if (!showActions) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (actionToolId != null) setActionToolId(null);
      else closeActions();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [showActions, actionToolId]);

  const paramPickOptions = (
    tool: Tool,
    key: string,
    prop: { type?: string; description?: string; enum?: unknown[]; "x-entity"?: string }
  ): { value: string; label: string; title?: string }[] | null => {
    const others = (data?.participants ?? []).filter((p) => p.id !== modeChar?.id);
    const charOpts = others.map((p) => ({ value: p.name, label: `${p.emoji} ${p.name}` }));
    const shopOpts = shopItems.map((i) => ({
      value: i.name,
      label: `${i.emoji} ${i.name} — $${i.price}`,
    }));
    if (
      Array.isArray(prop.enum) &&
      prop.enum.length > 0 &&
      prop.enum.every((v) => typeof v === "string")
    )
      return (prop.enum as string[]).map((v) => ({ value: v, label: v }));
    const ent = prop["x-entity"];
    if (ent === "character" || (ent == null && tool.targetParam === key))
      return charOpts.length > 0 ? charOpts : null;
    if (ent === "place")
      return places.map((p) => ({ value: p.name, label: p.name, title: p.description }));
    if (ent === "product" || ent === "garment") return shopOpts;
    if (ent === "slot") return clothingSlots.map((s) => ({ value: s.slot, label: s.slot }));
    if (ent === "attribute")
      return attrs.map((a) => ({ value: a.key, label: `${a.emoji} ${a.label}`, title: a.key }));
    if (tool.name === "respond_to_offer" && key === "offer")
      return myPendingOffers.map((o) => ({
        value: String(o.id),
        label: `#${o.id} «${o.toolTitle}» — от ${o.fromName}`,
        title: `аргументы: ${JSON.stringify(o.args)}`,
      }));
    if (tool.name === "shop_buy" && key === "item") return shopOpts;
    if (tool.name === "reveal_attribute" && key === "attribute")
      return attrs
        .filter((a) => a.visibility === "hidden")
        .map((a) => ({ value: a.key, label: `${a.emoji} ${a.label}`, title: a.key }));
    if ((tool.name === "undress" || tool.name === "wear") && key === "slot") {
      const wornOf = (slot: string) => String(modeChar?.state[`worn_${slot}`] ?? "");
      const carriedOf = (slot: string) => String(modeChar?.state[`carried_${slot}`] ?? "");
      return clothingSlots.map((s) => {
        if (tool.name === "undress") {
          const w = wornOf(s.slot);
          return { value: s.slot, label: w ? `${s.slot} — надето: ${w}` : `${s.slot} — пусто` };
        }
        const c = carriedOf(s.slot);
        return { value: s.slot, label: c ? `${s.slot} — при тебе: ${c}` : `${s.slot} — ничего` };
      });
    }
    if (tool.name === "wear_garment" && key === "garment")
      return ownedGarments.map((g) => ({ value: g.name, label: `${g.emoji || "👕"} ${g.name}` }));
    return null;
  };

  const openAction = (toolId: number) => {
    setShowActions(true);
    setActionToolId(toolId);
    const tool = modeTools.find((t) => t.id === toolId);
    const others = (data?.participants ?? []).filter((p) => p.id !== modeChar?.id);
    const preset: Record<string, string> = {};
    if (tool && modeChar) {
      const props = (tool.parametersSchema?.properties ?? {}) as Record<
        string,
        { type?: string; description?: string; enum?: unknown[] }
      >;
      for (const [key, p] of Object.entries(props)) {
        if (
          others.length === 1 &&
          (p.type === "string" || !p.type) &&
          (/^(to|who|for|target|recipient)$/i.test(key) ||
            /персонаж|получател|кому/i.test(p.description ?? ""))
        ) {
          preset[key] = others[0].name;
        } else if (Array.isArray(p.enum) && p.enum.length > 0 && typeof p.enum[0] === "string") {
          preset[key] = p.enum[0];
        }
      }
      if (tool.name === "respond_to_offer") {
        const mine = offers.filter((o) => o.toId === modeChar.id);
        if (mine.length === 1 && !preset.offer) preset.offer = String(mine[0].id);
        if (!preset.decision) preset.decision = "accept";
      }
    }
    setActionValues(preset);
    setActionError("");
  };

  const runAction = async () => {
    if (!selectedTool || !modeChar) return;
    setActionError("");
    const props = (selectedTool.parametersSchema?.properties ?? {}) as Record<
      string,
      { type?: string }
    >;
    const args: Record<string, unknown> = {};
    for (const [k, p] of Object.entries(props)) {
      const v = actionValues[k];
      if (v === undefined || v === "") continue;
      if (p.type === "number") {
        const n = Number(v);
        if (Number.isNaN(n)) {
          setActionError(`«${k}» должно быть числом`);
          return;
        }
        args[k] = n;
      } else if (p.type === "boolean") {
        args[k] = v === "true";
      } else if (v.trim().startsWith("{") || v.trim().startsWith("[")) {
        try {
          args[k] = JSON.parse(v);
        } catch {
          setActionError(`«${k}» — невалидный JSON`);
          return;
        }
      } else {
        args[k] = v;
      }
    }
    for (const r of (selectedTool.parametersSchema?.required ?? []) as string[]) {
      if (args[r] === undefined) {
        setActionError(`Заполните обязательное поле «${r}»`);
        return;
      }
    }
    setActionBusy(true);
    try {
      await apiPost(`/api/scenes/${sid}/act`, {
        characterId: modeChar.id,
        toolName: selectedTool.name,
        args,
        noAutoResume: keepTurnAfterAction,
      });
      setShowActions(false);
      setActionToolId(null);
      loadOffers();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionBusy(false);
    }
  };

  const openApi = async (characterId: number, turn: number) => {
    setApiQuery({ characterId, turn });
    setApiLogs(null);
    try {
      setApiLogs(
        await api<ApiLog[]>(`/api/scenes/${sid}/apilogs?characterId=${characterId}&turn=${turn}`)
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const saveSettings = async () => {
    setError("");
    setSettingsSaved(false);
    try {
      await apiPatch(`/api/scenes/${sid}`, {
        setting: settingsForm.setting,
        config: {
          rulesExtra: settingsForm.rulesExtra,
          turnDelayMs: settingsForm.turnDelayMs,
          maxTurns: settingsForm.maxTurns,
          contextEvents: settingsForm.contextEvents,
          pauseForHumans: settingsForm.pauseForHumans,
          maxApiCallsPerScene: settingsForm.maxApiCallsPerScene,
          maxTokensPerScene: settingsForm.maxTokensPerScene,
          allowToolRequests: settingsForm.allowToolRequests,
          allowAgentStops: settingsForm.allowAgentStops,
          place: settingsForm.place,
          finish: finishOn ? { conditions: finishConditions, delayTurns: finishDelay } : null,
        },
        goals: goalDrafts,
      });
      setSettingsSaved(true);
      loadScene();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const openScores = async () => {
    setShowScores(true);
    setScores(null);
    try {
      setScores(await api<CharacterScore[]>(`/api/scenes/${sid}/scores`));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const attrName = (key: string) => {
    const a = attrs.find((x) => x.key === key);
    return a ? `${a.emoji ? a.emoji + " " : ""}${a.label}` : key;
  };
  const pendingCount = requests?.filter((r) => r.status === "pending").length ?? 0;

  const decide = async (reqId: number, action: "approve" | "reject") => {
    setRequestBusy(reqId);
    setError("");
    try {
      await apiPost(`/api/tool-requests/${reqId}/decision`, {
        action,
        reason: requestReasons[reqId] ?? "",
      });
      setRequestReasons((s) => {
        const next = { ...s };
        delete next[reqId];
        return next;
      });
      await loadRequests();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRequestBusy(0);
    }
  };

  const respondOffer = async (
    offerId: number,
    toId: number,
    decision: "accept" | "decline",
    words?: string
  ) => {
    setOfferBusy(offerId);
    setError("");
    try {
      const args: Record<string, unknown> = { offer: String(offerId), decision };
      if (words?.trim()) args.words = words.trim();
      await apiPost(`/api/scenes/${sid}/act`, {
        characterId: toId,
        toolName: "respond_to_offer",
        args,
      });
      setOfferWords((s) => {
        const next = { ...s };
        delete next[offerId];
        return next;
      });
      await loadOffers();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setOfferBusy(null);
    }
  };

  if (!data) {
    return (
      <div className="mx-auto max-w-6xl px-8 py-10">
        <ErrorText>{error || "Загрузка сцены…"}</ErrorText>
      </div>
    );
  }

  const { scene, participants, runtime } = data;
  const relations = data.relations ?? [];
  const nextChar = runtime.nextCharacterId != null ? charById.get(runtime.nextCharacterId) : null;
  const humanChar = participants.find((p) => p.isHuman) ?? null;
  const viewerCharId = feedView === "architect" ? null : Number(feedView);
  const isArchitectView = viewerCharId === null;

  const feedViewOptions = [
    ...(humanChar
      ? [{ value: String(humanChar.id), label: `🎮 Игрок: ${humanChar.emoji} ${humanChar.name}` }]
      : []),
    { value: "architect", label: "👁 Архитектор (всё)" },
    ...participants
      .filter((p) => p.id !== humanChar?.id)
      .map((p) => ({ value: String(p.id), label: `Глазами: ${p.emoji} ${p.name}` })),
  ];

  const shownEvents = events.filter((ev) => {
    if (viewerCharId !== null) {
      if (!visibleForCharacter(ev, viewerCharId)) return false;
      // В режиме Игрока показываем свои мысли только если showThoughts вкл
      if (ev.type === "speech" && !showThoughts) return false;
      return true;
    }
    if (ev.type === "speech" && !showThoughts) return false;
    return true;
  });

  const curDelay = scene.config.turnDelayMs ?? 2500;
  const delayOptions = [
    ...(!DELAY_PRESETS.includes(curDelay)
      ? [{ value: String(curDelay), label: `${delayLabel(curDelay)} (свой)` }]
      : []),
    ...DELAY_PRESETS.map((ms) => ({ value: String(ms), label: delayLabel(ms) })),
  ];
  const setDelay = async (ms: number) => {
    try {
      await apiPatch(`/api/scenes/${sid}`, { config: { turnDelayMs: ms } });
      loadScene();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /**
   * Удобный контрол лимита ходов прямо в шапке сцены:
   * показывает текущий прогресс/лимит, позволяет на лету добавить +10/+20/+40 ходов,
   * выбрать фиксированный лимит или включить режим «Без лимита (∞)».
   */
  const curMaxTurns = scene.config.maxTurns ?? 0;
  const turnLimitReached = curMaxTurns > 0 && runtime.turn >= curMaxTurns;
  const turnLimitCurrentLabel =
    curMaxTurns === 0
      ? "лимит: ∞"
      : turnLimitReached
        ? `лимит: ${runtime.turn}/${curMaxTurns} ⚠`
        : `лимит: ${curMaxTurns} ход.`;
  const turnLimitOptions = [
    { value: `cur:${curMaxTurns}`, label: turnLimitCurrentLabel },
    { value: `set:${runtime.turn + 10}`, label: `+10 ходов (до ${runtime.turn + 10})` },
    { value: `set:${runtime.turn + 20}`, label: `+20 ходов (до ${runtime.turn + 20})` },
    { value: `set:${runtime.turn + 40}`, label: `+40 ходов (до ${runtime.turn + 40})` },
    ...[24, 48, 100]
      .filter((n) => n > runtime.turn && n !== curMaxTurns)
      .map((n) => ({ value: `set:${n}`, label: `Всего ${n} ходов` })),
    ...(curMaxTurns !== 0 ? [{ value: "set:0", label: "Без лимита (∞)" }] : []),
  ];

  /** Обновляет maxTurns в конфиге сцены на лету (опционально сразу стартует сцену). */
  const setMaxTurns = async (nextMax: number, andStart = false) => {
    setError("");
    if (andStart) setBusy("start");
    try {
      await apiPatch(`/api/scenes/${sid}`, { config: { maxTurns: nextMax } });
      if (andStart) {
        await apiPost(`/api/scenes/${sid}/control`, { action: "start" });
      }
      await loadScene();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (andStart) setBusy("");
    }
  };

  const spentPrompt = runtime.spentPromptTokens ?? scene.spentPromptTokens ?? 0;
  const spentCached = runtime.spentCachedTokens ?? scene.spentCachedTokens ?? 0;
  const spentCost = runtime.spentCostUsd ?? scene.spentCostUsd ?? 0;
  const cachePct = spentPrompt > 0 ? Math.round((spentCached / spentPrompt) * 100) : null;
  const waitingForHuman =
    Boolean(humanChar) && runtime.status === "paused" && scene.config.pauseForHumans;

  return (
    <div className="flex h-screen flex-col">
      {/* Шапка комнаты */}
      <header className="relative z-20 flex flex-wrap items-center gap-2.5 border-b border-line bg-panel/70 px-5 py-3 backdrop-blur">
        <Link href="/scenes" className="text-muted transition-colors hover:text-fg">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-semibold">{scene.name}</span>
            <StatusBadge status={runtime.status} />
            {scene.config.place && (
              <Badge color="accent">
                <MapPin className="h-3 w-3" /> {scene.config.place}
              </Badge>
            )}
            <Badge>ход {runtime.turn + (runtime.status === "running" ? 1 : 0)}</Badge>
            {runtime.status === "running" && nextChar && (
              <Badge color="ok">
                <Zap className="h-3 w-3" /> ходит: {nextChar.emoji} {nextChar.name}
              </Badge>
            )}
            {isArchitectView && (
              <>
                <Badge>API: {runtime.spentApiCalls}</Badge>
                <Badge>{runtime.spentTokens.toLocaleString("ru-RU")} ток.</Badge>
                {cachePct != null && (
                  <Badge color={cachePct >= 50 ? "ok" : cachePct > 0 ? "warn" : "muted"}>
                    ⚡ кэш {cachePct}%
                  </Badge>
                )}
                {spentCost > 0 && <Badge color="ok">${spentCost.toFixed(4)}</Badge>}
              </>
            )}
            <span
              className={`h-1.5 w-1.5 rounded-full ${connected ? "bg-ok" : "bg-err"}`}
              title={connected ? "SSE подключен" : "нет соединения"}
            />
          </div>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="w-36 shrink-0" title="Пауза между ходами ИИ">
            <Dropdown
              size="md"
              value={String(curDelay)}
              options={delayOptions}
              onChange={(v) => setDelay(Number(v))}
            />
          </div>
          <div
            className="w-40 shrink-0"
            title="Ограничитель ходов сцены — можно менять на лету"
          >
            <Dropdown
              size="md"
              value={`cur:${curMaxTurns}`}
              options={turnLimitOptions}
              onChange={(v) => {
                if (v.startsWith("set:")) void setMaxTurns(Number(v.slice(4)), false);
              }}
            />
          </div>
          {runtime.status !== "running" && (
            <Btn
              onClick={restartDialogue}
              loading={busy === "resetFull"}
              title="Начать сцену с чистого листа (состояния и стартовые отношения восстановятся)"
            >
              <RotateCcw className="h-4 w-4" /> Заново
            </Btn>
          )}
          {(runtime.status === "idle" || runtime.status === "finished") &&
            (turnLimitReached ? (
              <Btn
                variant="primary"
                onClick={() => setMaxTurns(runtime.turn + 20, true)}
                loading={busy === "start"}
                title={`Лимит ${curMaxTurns} ходов исчерпан — увеличить до ${runtime.turn + 20} и продолжить`}
              >
                <Play className="h-4 w-4" /> +20 ходов и Старт
              </Btn>
            ) : (
              <Btn variant="primary" onClick={() => control("start")} loading={busy === "start"}>
                <Play className="h-4 w-4" /> Старт
              </Btn>
            ))}
          {runtime.status === "paused" && (
            <Btn variant="primary" onClick={() => control("resume")} loading={busy === "resume"}>
              <Play className="h-4 w-4" /> {waitingForHuman ? "Передать ход ИИ" : "Продолжить"}
            </Btn>
          )}
          {runtime.status === "running" && (
            <Btn onClick={() => control("pause")} loading={busy === "pause"}>
              <Pause className="h-4 w-4" /> Пауза
            </Btn>
          )}
          {(runtime.status === "paused" || runtime.status === "idle") && (
            <Btn onClick={() => control("step")} loading={busy === "step"} title="Один ход ИИ и пауза">
              <SkipForward className="h-4 w-4" /> Шаг
            </Btn>
          )}
          {(runtime.status === "running" || runtime.status === "paused") && (
            <Btn variant="danger" onClick={() => control("stop")} loading={busy === "stop"}>
              <Square className="h-4 w-4" /> Стоп
            </Btn>
          )}
          {isArchitectView && (
            <>
              <div className="relative">
                <IconBtn
                  variant={showRequests ? "outline" : "ghost"}
                  label="Заявки агентов на инструменты"
                  onClick={() => {
                    setShowRequests((v) => !v);
                    loadRequests();
                  }}
                  className={pendingCount > 0 ? "text-warn" : ""}
                >
                  <Inbox className="h-[18px] w-[18px]" />
                </IconBtn>
                {pendingCount > 0 && (
                  <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-warn px-1 text-[10px] font-bold text-black">
                    {pendingCount}
                  </span>
                )}
              </div>
              <IconBtn
                variant={showScores ? "outline" : "ghost"}
                label="Оценка участников по схемам"
                onClick={openScores}
                className={participants.some((p) => p.validationSchemaId != null) ? "text-warn" : ""}
              >
                <Trophy className="h-[18px] w-[18px]" />
              </IconBtn>
              <IconBtn
                variant={showSettings ? "outline" : "ghost"}
                label="Настройки сцены"
                onClick={() => setShowSettings((v) => !v)}
              >
                <Settings2 className="h-[18px] w-[18px]" />
              </IconBtn>
            </>
          )}
        </div>
      </header>

      {/* Панель настроек (доступна в режиме Архитектора) */}
      {showSettings && isArchitectView && (
        <div className="max-h-[55vh] overflow-y-auto border-b border-line bg-panel/70 px-6 py-4">
          <div className="grid gap-3 lg:grid-cols-2">
            <Field label="Обстановка сцены">
              <Textarea
                rows={2}
                value={settingsForm.setting}
                onChange={(e) => setSettingsForm({ ...settingsForm, setting: e.target.value })}
              />
            </Field>
            <Field label="Место действия">
              <Dropdown
                value={settingsForm.place}
                options={settingsPlaceOptions}
                onChange={(v) => setSettingsForm({ ...settingsForm, place: v })}
                disabled={places.length === 0}
              />
            </Field>
            <Field label="Дополнительные правила (всем персонажам)">
              <Textarea
                rows={2}
                value={settingsForm.rulesExtra}
                onChange={(e) => setSettingsForm({ ...settingsForm, rulesExtra: e.target.value })}
              />
            </Field>
            <div className="grid grid-cols-3 gap-3">
              <Field label="Пауза между ходами, мс">
                <Input
                  type="number"
                  min={0}
                  step={100}
                  value={settingsForm.turnDelayMs}
                  onChange={(e) =>
                    setSettingsForm({ ...settingsForm, turnDelayMs: Number(e.target.value) })
                  }
                />
              </Field>
              <Field label="Макс. ходов (0 = ∞)">
                <Input
                  type="number"
                  min={0}
                  step={5}
                  value={settingsForm.maxTurns}
                  onChange={(e) =>
                    setSettingsForm({ ...settingsForm, maxTurns: Number(e.target.value) })
                  }
                />
              </Field>
              <Field label="Событий в контексте">
                <Input
                  type="number"
                  min={10}
                  value={settingsForm.contextEvents}
                  onChange={(e) =>
                    setSettingsForm({ ...settingsForm, contextEvents: Number(e.target.value) })
                  }
                />
              </Field>
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={settingsForm.pauseForHumans}
                onChange={(e) =>
                  setSettingsForm({ ...settingsForm, pauseForHumans: e.target.checked })
                }
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
              <span className="text-muted">Пауза для человека после каждого круга ИИ</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={settingsForm.allowToolRequests}
                onChange={(e) =>
                  setSettingsForm({ ...settingsForm, allowToolRequests: e.target.checked })
                }
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
              <span className="text-muted">Разрешить агентам просить новые инструменты</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={settingsForm.allowAgentStops}
                onChange={(e) =>
                  setSettingsForm({ ...settingsForm, allowAgentStops: e.target.checked })
                }
                className="h-4 w-4 accent-[var(--color-accent)]"
              />
              <span className="text-muted">Стоп-инструменты агентов (уйти / заблокировать)</span>
            </label>

            <div className="lg:col-span-2">
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={finishOn}
                  onChange={(e) => setFinishOn(e.target.checked)}
                  className="h-4 w-4 accent-[var(--color-accent)]"
                />
                <span className="text-muted">Завершать сцену автоматически по условиям</span>
              </label>
              {finishOn && (
                <div className="mt-3 rounded-xl border border-line bg-black/20 p-3">
                  <div className="flex flex-col gap-2">
                    {finishConditions.map((cond, i) => {
                      const cid = cond.characterId;
                      const charOptions = [
                        { value: "", label: "любой участник" },
                        ...participants.map((p) => ({
                          value: String(p.id),
                          label: `${p.emoji} ${p.name}`,
                        })),
                      ];
                      return (
                        <div
                          key={i}
                          className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-panel-2/40 p-2"
                        >
                          <div className="w-44 shrink-0">
                            <Dropdown
                              value={cond.type}
                              options={[
                                { value: "toolCall", label: "вызов инструмента" },
                                { value: "outcome", label: "исход инструмента" },
                                { value: "state", label: "характеристика" },
                              ]}
                              onChange={(v) =>
                                setFinishConditions((cs) =>
                                  cs.map((x, j) =>
                                    j === i ? makeCondition(v as FinishCondition["type"], cid) : x
                                  )
                                )
                              }
                            />
                          </div>
                          {cond.type === "state" ? (
                            <>
                              <div className="w-48 shrink-0">
                                <Dropdown
                                  value={cond.key}
                                  options={attrs.map((a) => ({
                                    value: a.key,
                                    label: `${a.emoji} ${a.label}`,
                                  }))}
                                  onChange={(v) =>
                                    setFinishConditions((cs) =>
                                      cs.map((x, j) => (j === i ? patchCondition(x, { key: v }) : x))
                                    )
                                  }
                                />
                              </div>
                              <div className="w-20 shrink-0">
                                <Dropdown
                                  value={cond.op}
                                  options={[
                                    { value: ">=", label: "≥" },
                                    { value: "<", label: "<" },
                                    { value: "=", label: "=" },
                                  ]}
                                  onChange={(v) =>
                                    setFinishConditions((cs) =>
                                      cs.map((x, j) => (j === i ? patchCondition(x, { op: v }) : x))
                                    )
                                  }
                                />
                              </div>
                              <Input
                                type="number"
                                value={String(cond.value)}
                                onChange={(e) =>
                                  setFinishConditions((cs) =>
                                    cs.map((x, j) =>
                                      j === i ? patchCondition(x, { value: Number(e.target.value) }) : x
                                    )
                                  )
                                }
                                className="w-24"
                              />
                            </>
                          ) : (
                            <>
                              <div className="w-56 shrink-0">
                                <Dropdown
                                  value={cond.toolName}
                                  options={toolOptions}
                                  onChange={(v) =>
                                    setFinishConditions((cs) =>
                                      cs.map((x, j) =>
                                        j === i
                                          ? patchCondition(
                                              x,
                                              cond.type === "outcome"
                                                ? { toolName: v, outcomeId: "" }
                                                : { toolName: v }
                                            )
                                          : x
                                      )
                                    )
                                  }
                                />
                              </div>
                              {cond.type === "outcome" && (
                                <div className="w-48 shrink-0">
                                  <Dropdown
                                    value={cond.outcomeId}
                                    options={(
                                      tools.find((t) => t.name === cond.toolName)?.outcomes ?? []
                                    ).map((o) => ({ value: o.id, label: o.title || o.id }))}
                                    onChange={(v) =>
                                      setFinishConditions((cs) =>
                                        cs.map((x, j) =>
                                          j === i ? patchCondition(x, { outcomeId: v }) : x
                                        )
                                      )
                                    }
                                  />
                                </div>
                              )}
                            </>
                          )}
                          <div className="w-40 shrink-0">
                            <Dropdown
                              value={cid != null ? String(cid) : ""}
                              options={charOptions}
                              onChange={(v) =>
                                setFinishConditions((cs) =>
                                  cs.map((x, j) =>
                                    j === i
                                      ? patchCondition(x, {
                                          characterId: v === "" ? undefined : Number(v),
                                        })
                                      : x
                                  )
                                )
                              }
                            />
                          </div>
                          <button
                            type="button"
                            className="ml-auto px-1 text-muted hover:text-err"
                            onClick={() => setFinishConditions((cs) => cs.filter((_, j) => j !== i))}
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-3 flex flex-wrap items-end gap-3">
                    <Btn
                      variant="outline"
                      onClick={() =>
                        setFinishConditions((cs) => [...cs, { type: "toolCall", toolName: "" }])
                      }
                    >
                      + условие
                    </Btn>
                    <Field label="Доиграть ходов после" className="w-44">
                      <Input
                        type="number"
                        min={0}
                        max={1000}
                        value={finishDelay}
                        onChange={(e) => setFinishDelay(Number(e.target.value))}
                      />
                    </Field>
                  </div>
                </div>
              )}
            </div>

            <div className="lg:col-span-2">
              <div className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted">
                Личные цели участников (видны только самому персонажу)
              </div>
              <div className="flex flex-col gap-2">
                {participants.map((p) => (
                  <div key={p.id} className="flex items-center gap-2">
                    <span className="w-24 shrink-0 truncate text-xs">
                      {p.emoji} {p.name}
                    </span>
                    <Input
                      value={goalDrafts[String(p.id)] ?? ""}
                      onChange={(e) =>
                        setGoalDrafts((g) => ({ ...g, [String(p.id)]: e.target.value }))
                      }
                      placeholder="Личная цель в этой сцене…"
                      className="text-xs"
                    />
                  </div>
                ))}
              </div>
            </div>

            <Field label="Лимит вызовов API (0 = нет)">
              <Input
                type="number"
                min={0}
                value={settingsForm.maxApiCallsPerScene}
                onChange={(e) =>
                  setSettingsForm({ ...settingsForm, maxApiCallsPerScene: Number(e.target.value) })
                }
              />
            </Field>
            <Field label="Лимит токенов (0 = нет)">
              <Input
                type="number"
                min={0}
                value={settingsForm.maxTokensPerScene}
                onChange={(e) =>
                  setSettingsForm({ ...settingsForm, maxTokensPerScene: Number(e.target.value) })
                }
              />
            </Field>
          </div>
          <div className="mt-3 flex items-center gap-3">
            <Btn variant="primary" onClick={saveSettings}>
              Сохранить настройки
            </Btn>
            {settingsSaved && (
              <span className="text-xs text-ok">сохранено — применится со следующего хода</span>
            )}
          </div>
        </div>
      )}

      <ErrorText>{error}</ErrorText>

      {/* Основная область: лента + правая панель */}
      <div className="flex min-h-0 flex-1">
        <div className="relative flex min-w-0 flex-1 flex-col">
          {/* Верхняя панель перспективы: Игрок (без спойлеров) ↔ Архитектор (всё) */}
          <div className="flex flex-wrap items-center gap-2.5 border-b border-line bg-panel/40 px-5 py-2">
            <div className="w-56 shrink-0">
              <Dropdown
                size="md"
                value={feedView}
                onChange={(v) => {
                  viewTouchedRef.current = true;
                  setFeedView(v);
                }}
                title="Перспектива просмотра: Игрок (без спойлеров чужих тайн) или Архитектор (видит всё)"
                options={feedViewOptions}
              />
            </div>

            {humanChar && (
              <div className="flex items-center gap-1 rounded-lg border border-line bg-black/25 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    viewTouchedRef.current = true;
                    setFeedView(String(humanChar.id));
                  }}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors ${
                    !isArchitectView
                      ? "bg-accent text-white"
                      : "text-muted hover:text-fg"
                  }`}
                >
                  <Gamepad2 className="h-3.5 w-3.5" /> Режим игрока
                </button>
                <button
                  type="button"
                  onClick={() => {
                    viewTouchedRef.current = true;
                    setFeedView("architect");
                  }}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors ${
                    isArchitectView
                      ? "bg-warn/20 text-warn"
                      : "text-muted hover:text-fg"
                  }`}
                >
                  <Eye className="h-3.5 w-3.5" /> Архитектор
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowThoughts((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                showThoughts
                  ? "border-accent/40 bg-accent/10 text-fg"
                  : "border-line bg-panel-2/40 text-muted hover:text-fg"
              }`}
              title="Показать или скрыть внутренние мысли 💭"
            >
              💭 Мысли: {showThoughts ? "вкл" : "скрыты"}
            </button>

            <span className="ml-auto hidden text-[11px] text-muted/80 xl:inline">
              {isArchitectView
                ? "Режим Архитектора: видны тайные цели, скрытые статы, мысли и инспектор промптов {}"
                : "Игровой режим: вы видите и слышите только то, что знает ваш персонаж"}
            </span>
          </div>

          {/* Прокручиваемая лента событий */}
          <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-5 py-5">
            <div className="mx-auto flex max-w-3xl flex-col gap-3.5">
              {scene.setting && (
                <div className="mb-1 rounded-2xl border border-line bg-gradient-to-br from-panel/90 to-panel-2/60 p-4 text-sm leading-relaxed text-fg/85">
                  <div className="mb-1 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-accent">
                    <Clapperboard className="h-3.5 w-3.5" /> Обстановка сцены
                    {scene.config.place && (
                      <span className="ml-auto font-normal normal-case text-muted">
                        📍 {scene.config.place}
                      </span>
                    )}
                  </div>
                  {scene.setting}
                </div>
              )}

              {events.length === 0 && (
                <div className="rounded-2xl border border-dashed border-line py-14 text-center">
                  <p className="text-sm font-medium text-fg/90">Сцена готова к началу</p>
                  <p className="mt-1 text-xs text-muted">
                    {humanChar
                      ? `Напишите первую фразу от лица ${humanChar.name} внизу или нажмите «Старт», чтобы первыми заговорили ИИ-персонажи.`
                      : "Нажмите «Старт» в шапке — персонажи начнут действовать по очереди."}
                  </p>
                </div>
              )}

              {shownEvents.map((ev) => {
                const calls = ev.type === "action" ? ev.payload.calls ?? [] : [];
                const offerCalls = calls.filter(
                  (c) =>
                    c.offered &&
                    c.offerId != null &&
                    (isArchitectView ||
                      ev.actorId === viewerCharId ||
                      c.targetId === viewerCharId)
                );
                const reqCall = isArchitectView
                  ? calls.find((c) => c.toolName === "request_tool" && c.ok)
                  : undefined;
                const hasPlainCalls =
                  calls.length === 0 ||
                  calls.some((c) => !c.offered && c.toolName !== "request_tool");

                return (
                  <Fragment key={ev.id}>
                    {hasPlainCalls && (
                      <EventFeedItem
                        ev={ev}
                        charById={charById}
                        toolByName={toolByName}
                        attrByKey={attrByKey}
                        colorOf={colorOf}
                        viewerCharId={viewerCharId}
                        onOpenApi={openApi}
                      />
                    )}
                    {offerCalls.map((c, i) => {
                      const live = offers.find((o) => o.id === c.offerId) ?? null;
                      const from = charById.get(ev.actorId ?? -1) ?? null;
                      const to = live
                        ? charById.get(live.toId) ?? null
                        : charById.get(c.targetId ?? -1) ?? null;
                      const canRespond =
                        Boolean(live) && (isArchitectView || live?.toId === viewerCharId);
                      return (
                        <OfferCard
                          key={`offer-${ev.id}-${i}`}
                          live={live}
                          canRespond={canRespond}
                          title={live?.toolTitle ?? toolByName.get(c.toolName)?.title ?? c.toolName}
                          fromName={live?.fromName ?? from?.name ?? "?"}
                          fromEmoji={live?.fromEmoji ?? from?.emoji ?? "❓"}
                          toName={live?.toName ?? to?.name ?? "?"}
                          toId={live?.toId ?? to?.id ?? -1}
                          offerId={c.offerId!}
                          args={c.args}
                          busy={offerBusy === c.offerId}
                          onRespond={(oid, tid, dec) => respondOffer(oid, tid, dec)}
                        />
                      );
                    })}
                    {reqCall &&
                      (() => {
                        const draftName =
                          typeof reqCall.args?.name === "string" ? reqCall.args.name : "";
                        const actor = charById.get(ev.actorId ?? -1) ?? null;
                        const req =
                          requests?.find(
                            (r) =>
                              r.status === "pending" &&
                              r.characterId === ev.actorId &&
                              r.toolName === draftName
                          ) ?? null;
                        return (
                          <RequestCard
                            key={`req-${ev.id}`}
                            req={req}
                            draftName={draftName}
                            actorName={actor?.name ?? "?"}
                            actorEmoji={actor?.emoji ?? "❓"}
                            reason={req?.reason ?? String(reqCall.args?.reason ?? "")}
                            busy={requestBusy}
                            reasons={requestReasons}
                            onReason={(rid, v) =>
                              setRequestReasons((s) => ({ ...s, [rid]: v }))
                            }
                            onDecide={decide}
                          />
                        );
                      })()}
                  </Fragment>
                );
              })}
            </div>
          </div>

          {newCount > 0 && (
            <button
              onClick={jumpDown}
              className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-accent/40 bg-accent/25 px-4 py-1.5 text-xs text-fg shadow-lg backdrop-blur"
            >
              <ArrowDown className="h-3.5 w-3.5" /> {newCount} новых событий
            </button>
          )}
        </div>

        {/* Правая панель участников */}
        <ParticipantSidebar
          participants={participants}
          relations={relations}
          attrs={attrs}
          place={scene.config.place ?? ""}
          nextCharacterId={runtime.nextCharacterId}
          isRunning={runtime.status === "running"}
          viewerCharId={viewerCharId}
          colorOf={colorOf}
        />
      </div>

      {/* Нижняя панель ввода и управления ходом игрока */}
      <footer className="border-t border-line bg-panel/80 px-5 py-3 backdrop-blur">
        <div className="mx-auto max-w-3xl space-y-2">
          {/* Входящие предложения прямо для текущего персонажа */}
          {modeChar && myPendingOffers.length > 0 && (
            <div className="space-y-1.5">
              {myPendingOffers.map((o) => (
                <div
                  key={o.id}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-warn/50 bg-warn/10 px-3.5 py-2 text-xs"
                >
                  <span className="font-medium text-warn">
                    💍 {o.fromEmoji} {o.fromName} предлагает: «{o.toolTitle}»
                  </span>
                  <Input
                    value={offerWords[o.id] ?? ""}
                    onChange={(e) =>
                      setOfferWords((w) => ({ ...w, [o.id]: e.target.value }))
                    }
                    placeholder="Короткие слова в ответ (необязательно)…"
                    className="h-8 min-w-44 flex-1 text-xs"
                  />
                  <Btn
                    variant="primary"
                    className="h-8 px-3 text-xs"
                    loading={offerBusy === o.id}
                    onClick={() => respondOffer(o.id, o.toId, "accept", offerWords[o.id])}
                  >
                    <Check className="h-3.5 w-3.5" /> Принять
                  </Btn>
                  <Btn
                    variant="danger"
                    className="h-8 px-3 text-xs"
                    loading={offerBusy === o.id}
                    onClick={() => respondOffer(o.id, o.toId, "decline", offerWords[o.id])}
                  >
                    <X className="h-3.5 w-3.5" /> Отклонить
                  </Btn>
                </div>
              ))}
            </div>
          )}

          {/* Баннер «Твой ход» при pauseForHumans */}
          {waitingForHuman && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ok/40 bg-ok/10 px-3.5 py-2 text-xs">
              <span className="font-medium text-ok">
                ✨ Твой ход, {humanChar?.name}! Скажи фразу или выбери действие — после этого ИИ ответят.
              </span>
              <Btn
                variant="outline"
                className="h-7 px-2.5 text-xs"
                loading={busy === "resume"}
                onClick={() => control("resume")}
              >
                <Play className="h-3 w-3" /> Передать ход ИИ
              </Btn>
            </div>
          )}

          {/* Строка 1: кто говорит + быстрые чипы действий */}
          <div className="flex flex-wrap items-center gap-1.5">
            {isArchitectView && (
              <button
                type="button"
                onClick={() => {
                  modeTouchedRef.current = true;
                  setMode("director");
                  setShowActions(false);
                }}
                className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors ${
                  mode === "director"
                    ? "border-warn/50 bg-warn/15 text-warn"
                    : "border-line bg-panel-2/50 text-muted hover:text-fg"
                }`}
              >
                <Megaphone className="h-3 w-3" /> Архитектор
              </button>
            )}
            {(isArchitectView ? participants : participants.filter((p) => p.isHuman || String(p.id) === mode)).map(
              (p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    modeTouchedRef.current = true;
                    setMode(String(p.id));
                    setShowActions(false);
                  }}
                  className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors ${
                    mode === String(p.id)
                      ? "border-accent/60 bg-accent/20 text-fg"
                      : "border-line bg-panel-2/50 text-muted hover:text-fg"
                  }`}
                >
                  <span>{p.emoji}</span>
                  {p.name}
                  {p.isHuman && <span className="text-[10px] text-warn">вы</span>}
                </button>
              )
            )}

            {/* Тип личной инъекции Архитектора: мягкая мысль vs безумное желание */}
            {mode === "director" && directorTarget !== "all" && (
              <div className="ml-auto flex items-center gap-1 rounded-lg border border-line bg-black/30 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setDirectorKind("thought")}
                  title="Мягкая мысль: персонаж сам решает по характеру, поддаться ей или отмахнуться"
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors ${
                    directorKind === "thought"
                      ? "bg-warn/20 text-warn"
                      : "text-muted hover:text-fg"
                  }`}
                >
                  💭 Мысль
                </button>
                <button
                  type="button"
                  onClick={() => setDirectorKind("impulse")}
                  title="Безумное желание: мощный внутренний порыв, который персонаж принимает и отыгрывает"
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors ${
                    directorKind === "impulse"
                      ? "bg-rose-500/25 text-rose-200"
                      : "text-muted hover:text-fg"
                  }`}
                >
                  🔥 Желание
                </button>
              </div>
            )}

            {/* Канал общения для персонажа */}
            {mode !== "director" && modeChar && (
              <div className="ml-auto flex flex-wrap items-center gap-1 rounded-lg border border-line bg-black/30 p-0.5 text-[11px]">
                {(
                  [
                    { id: "say", label: "Вслух", icon: Volume2 },
                    { id: "whisper", label: "Шепнуть", icon: EyeOff },
                    { id: "text_message", label: "Телефон", icon: Smartphone },
                    { id: "thought", label: "Мысль", icon: MessageSquare },
                  ] as const
                ).map(({ id: ch, label, icon: Icon }) => (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => setSpeechChannel(ch)}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 transition-colors ${
                      speechChannel === ch
                        ? ch === "whisper"
                          ? "bg-rose-500/25 text-rose-200"
                          : ch === "text_message"
                            ? "bg-sky-500/25 text-sky-200"
                            : ch === "thought"
                              ? "bg-panel-3 text-muted"
                              : "bg-accent text-white"
                        : "text-muted hover:text-fg"
                    }`}
                  >
                    <Icon className="h-3 w-3" /> {label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Строка 2: быстрые действия персонажа в 1 клик */}
          {mode !== "director" && modeChar && quickTools.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] font-medium uppercase tracking-wider text-muted/60">
                Действия:
              </span>
              {quickTools.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => openAction(t.id)}
                  className="rounded-lg border border-line bg-panel-2/50 px-2.5 py-1 text-[11px] text-fg/85 transition-colors hover:border-accent/50 hover:bg-accent/10 hover:text-fg"
                  title={t.description}
                >
                  {t.title || t.name}
                  {t.requiresConsent ? " 💍" : ""}
                  {t.cost > 0 ? ` $${t.cost}` : ""}
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  setShowActions(true);
                  setActionToolId(null);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-[11px] font-medium text-accent transition-colors hover:bg-accent/20"
              >
                <Zap className="h-3 w-3" /> Все ({modeTools.length})
              </button>
            </div>
          )}

          {/* Строка 3: поле ввода + адресат + отправка */}
          <div className="flex items-center gap-2">
            {mode === "director" ? (
              <Megaphone className="h-4 w-4 shrink-0 text-warn" />
            ) : (
              <span className="shrink-0 text-lg leading-none">{modeChar?.emoji}</span>
            )}

            {mode !== "director" && speechChannel !== "thought" && otherParticipants.length > 0 && (
              <div className="w-36 shrink-0">
                <Dropdown
                  direction="up"
                  value={speechTo}
                  onChange={setSpeechTo}
                  title={
                    speechChannel === "say"
                      ? "К кому обратиться (слышат всё равно все в комнате)"
                      : "Кому адресовано лично"
                  }
                  options={[
                    ...(speechChannel === "say" ? [{ value: "", label: "всем вслух" }] : []),
                    ...otherParticipants.map((p) => ({
                      value: p.name,
                      label: `${p.emoji} ${p.name}`,
                    })),
                  ]}
                />
              </div>
            )}

            <Input
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && send()}
              placeholder={
                mode === "director"
                  ? directorTarget === "all"
                    ? "Событие мира для всех участников сцены…"
                    : directorKind === "impulse"
                      ? "Описать сильное, безумное желание, которое накроет персонажа…"
                      : "Вложить мягкую мысль в голову персонажа…"
                  : speechChannel === "say"
                    ? `Сказать вслух от лица ${modeChar?.name ?? "персонажа"}…`
                    : speechChannel === "whisper"
                      ? `Шепнуть на ухо ${speechTo || "…"} (остальные не услышат)…`
                      : speechChannel === "text_message"
                        ? `Написать в телефон ${speechTo || "…"}…`
                        : `Внутренняя мысль ${modeChar?.name ?? ""} (никто не услышит)…`
              }
              className="flex-1"
            />

            {mode === "director" && (
              <div className="w-48 shrink-0">
                <Dropdown
                  direction="up"
                  value={directorTarget}
                  onChange={setDirectorTarget}
                  options={[
                    { value: "all", label: "всем (событие мира)" },
                    ...participants.map((p) => ({
                      value: String(p.id),
                      label: `лично: ${p.name}`,
                    })),
                  ]}
                />
              </div>
            )}

            <Btn
              variant={mode === "director" ? "outline" : "primary"}
              onClick={send}
              loading={sending}
              disabled={!inputText.trim()}
            >
              <Send className="h-4 w-4" />
              {mode === "director"
                ? "Отправить"
                : speechChannel === "say"
                  ? "Сказать"
                  : speechChannel === "whisper"
                    ? "Шепнуть"
                    : speechChannel === "text_message"
                      ? "Написать"
                      : "Подумать"}
            </Btn>
          </div>
        </div>
      </footer>

      {/* Диалог выбора и выполнения действия */}
      {showActions && mode !== "director" && modeChar && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-6 backdrop-blur-sm"
          onClick={closeActions}
        >
          <div
            className="flex max-h-[84vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2.5 border-b border-line px-5 py-3.5">
              <Zap className="h-4 w-4 text-accent" />
              <span className="text-sm font-medium">
                Действия: {modeChar.emoji} {modeChar.name}
              </span>
              <button className="ml-auto text-muted hover:text-fg" onClick={closeActions}>
                <X className="h-4 w-4" />
              </button>
            </div>

            {!selectedTool ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="border-b border-line px-5 py-3">
                  <input
                    autoFocus
                    value={actionSearch}
                    onChange={(e) => setActionSearch(e.target.value)}
                    placeholder={`Поиск среди ${modeTools.length} действий…`}
                    className="w-full rounded-lg border border-line bg-black/30 px-3 py-2 text-sm text-fg outline-none placeholder:text-muted/50 focus:border-accent/60"
                  />
                </div>
                <div className="flex-1 overflow-y-auto p-4">
                  {filteredTools.length === 0 ? (
                    <p className="py-10 text-center text-sm text-muted">Ничего не найдено</p>
                  ) : (
                    <div className="grid gap-2 sm:grid-cols-2">
                      {filteredTools.map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => openAction(t.id)}
                          className="rounded-xl border border-line bg-panel-2/40 p-3.5 text-left transition-colors hover:border-accent/50 hover:bg-panel-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-sm font-medium">
                              {t.title || t.name}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              {t.requiresConsent && <Badge color="warn">согласие</Badge>}
                              {t.cost > 0 && <Badge color="ok">${t.cost}</Badge>}
                            </div>
                          </div>
                          {t.description && (
                            <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-muted">
                              {t.description}
                            </p>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="border-b border-line px-5 py-3">
                  <button
                    className="mb-2 text-xs text-muted transition-colors hover:text-fg"
                    onClick={() => setActionToolId(null)}
                  >
                    ← все действия
                  </button>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">
                      {selectedTool.title || selectedTool.name}
                    </span>
                    {selectedTool.requiresConsent && (
                      <Badge color="warn">💍 требует согласия партнёра</Badge>
                    )}
                    {selectedTool.cost > 0 && <Badge color="ok">цена: ${selectedTool.cost}</Badge>}
                  </div>
                  {selectedTool.description && (
                    <p className="mt-1 text-xs leading-relaxed text-muted">
                      {selectedTool.description}
                    </p>
                  )}
                </div>
                <div className="flex-1 overflow-y-auto p-5">
                  {Object.keys(
                    (selectedTool.parametersSchema?.properties ?? {}) as Record<string, unknown>
                  ).length === 0 ? (
                    <p className="text-sm text-muted">Дополнительных параметров не требуется.</p>
                  ) : (
                    <div className="grid gap-4 sm:grid-cols-2">
                      {Object.entries(
                        (selectedTool.parametersSchema?.properties ?? {}) as Record<
                          string,
                          { type?: string; description?: string; enum?: unknown[]; "x-entity"?: string }
                        >
                      ).map(([key, p]) => {
                        const required = (
                          (selectedTool.parametersSchema?.required ?? []) as string[]
                        ).includes(key);
                        const isBool = p.type === "boolean";
                        const isNum = p.type === "number";
                        const isStr = p.type === "string" || !p.type;
                        const isComplex = !isBool && !isNum && !isStr;
                        const isPlaceParam =
                          isStr && (key === "place" || /место/i.test(p.description ?? ""));
                        const isCharParam =
                          isStr &&
                          !isPlaceParam &&
                          (/^(to|who|for|target|recipient)$/i.test(key) ||
                            /персонаж|получател|кому/i.test(p.description ?? ""));
                        const isDecision =
                          selectedTool.name === "respond_to_offer" && key === "decision";
                        const pickOptions =
                          (isDecision ? null : paramPickOptions(selectedTool, key, p)) ??
                          (isCharParam
                            ? participants
                                .filter((pt) => pt.id !== modeChar.id)
                                .map((pt) => ({ value: pt.name, label: `${pt.emoji} ${pt.name}` }))
                            : isPlaceParam
                              ? places.map((pl) => ({
                                  value: pl.name,
                                  label: pl.name,
                                  title: pl.description,
                                }))
                              : null);
                        const curVal = actionValues[key] ?? "";
                        return (
                          <Field
                            key={key}
                            label={`${key}${required ? " *" : ""}`}
                            hint={p.description}
                            className={isStr || isComplex ? "sm:col-span-2" : ""}
                          >
                            {isBool ? (
                              <Dropdown
                                direction="down"
                                value={actionValues[key] ?? "true"}
                                onChange={(v) => setActionValues((s) => ({ ...s, [key]: v }))}
                                options={[
                                  { value: "true", label: "да" },
                                  { value: "false", label: "нет" },
                                ]}
                              />
                            ) : isDecision ? (
                              <Dropdown
                                direction="down"
                                value={actionValues[key] ?? "accept"}
                                onChange={(v) => setActionValues((s) => ({ ...s, [key]: v }))}
                                options={[
                                  { value: "accept", label: "принять (accept)" },
                                  { value: "decline", label: "отклонить (decline)" },
                                ]}
                              />
                            ) : pickOptions ? (
                              pickOptions.length === 0 ? (
                                <p className="text-xs text-muted">Нет доступных вариантов.</p>
                              ) : (
                                <ChipChoices
                                  options={pickOptions}
                                  value={curVal}
                                  allowEmpty={!required}
                                  emptyLabel={isCharParam ? "всем / не указывать" : "не указывать"}
                                  onPick={(v) => setActionValues((s) => ({ ...s, [key]: v }))}
                                />
                              )
                            ) : isStr ? (
                              <Textarea
                                rows={2}
                                value={actionValues[key] ?? ""}
                                onChange={(e) =>
                                  setActionValues((v) => ({ ...v, [key]: e.target.value }))
                                }
                              />
                            ) : isComplex ? (
                              <Textarea
                                rows={3}
                                value={actionValues[key] ?? ""}
                                onChange={(e) =>
                                  setActionValues((v) => ({ ...v, [key]: e.target.value }))
                                }
                                placeholder="JSON"
                                className="font-mono text-xs"
                                spellCheck={false}
                              />
                            ) : (
                              <Input
                                type="number"
                                value={actionValues[key] ?? ""}
                                onChange={(e) =>
                                  setActionValues((v) => ({ ...v, [key]: e.target.value }))
                                }
                              />
                            )}
                          </Field>
                        );
                      })}
                    </div>
                  )}
                  <ErrorText>{actionError}</ErrorText>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-3">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
                    <input
                      type="checkbox"
                      checked={keepTurnAfterAction}
                      onChange={(e) => setKeepTurnAfterAction(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                    />
                    Оставить ход за собой (чтобы ещё сказать фразу)
                  </label>
                  <div className="flex gap-2">
                    <Btn variant="ghost" onClick={closeActions}>
                      Отмена
                    </Btn>
                    <Btn variant="primary" onClick={runAction} loading={actionBusy}>
                      <Zap className="h-4 w-4" /> Выполнить
                    </Btn>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Панель оценки по схемам */}
      {showScores && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/50"
          onClick={() => setShowScores(false)}
        >
          <div
            className="flex h-full w-[520px] max-w-[90vw] flex-col border-l border-line bg-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-line px-4 py-3">
              <Trophy className="h-4 w-4 text-warn" />
              <span className="text-sm font-medium">Оценка участников</span>
              <button
                className="ml-auto text-muted hover:text-fg"
                onClick={() => setShowScores(false)}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              {!scores && <p className="text-xs text-muted">Загрузка…</p>}
              {scores && scores.length === 0 && (
                <p className="text-xs leading-relaxed text-muted">
                  Ни к одному участнику сцены не привязана схема валидации.
                </p>
              )}
              {scores?.map((sc) => {
                const p = charById.get(sc.characterId);
                return (
                  <div key={sc.characterId} className="mb-4 rounded-xl border border-line">
                    <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2.5">
                      <span className={`text-lg ${colorOf(sc.characterId)}`}>{p?.emoji ?? "❓"}</span>
                      <span className="text-sm font-medium">{p?.name ?? "?"}</span>
                      <Badge>{sc.schemaName}</Badge>
                      <span className="ml-auto text-sm font-semibold tabular-nums">
                        <span className={sc.score >= 0 ? "text-ok" : "text-err"}>{sc.score}</span>
                        <span className="text-muted"> / {sc.maxScore}</span>
                      </span>
                    </div>
                    <div className="px-3 py-2.5">
                      <div className="mb-2 h-1.5 overflow-hidden rounded-full bg-black/40">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-accent to-accent-2"
                          style={{ width: `${sc.completionPct}%` }}
                        />
                      </div>
                      <div className="mb-1 text-[11px] text-muted">
                        обязательные шаги: {sc.completionPct}%
                      </div>
                      {sc.steps.map((st, i) => (
                        <div key={i} className="flex items-center gap-2 py-0.5 text-xs">
                          <span className="w-4 text-center text-muted/50">{i + 1}</span>
                          {st.satisfied ? (
                            <span className="text-ok">✓</span>
                          ) : st.required ? (
                            <span className="text-err">✗</span>
                          ) : (
                            <span className="text-muted/50">○</span>
                          )}
                          <span className="font-mono">{st.toolName}</span>
                          {st.firstMatchTurn != null && (
                            <span className="text-[10px] text-muted/50">ход {st.firstMatchTurn}</span>
                          )}
                          <span
                            className={`ml-auto tabular-nums ${st.earned > 0 ? "text-ok" : "text-muted/50"}`}
                          >
                            {st.earned > 0 ? `+${st.earned}` : `(${st.points})`}
                          </span>
                        </div>
                      ))}
                      {sc.violations.length > 0 && (
                        <div className="mt-2 rounded-lg border border-err/30 bg-err/5 p-2">
                          {sc.violations.map((v, i) => (
                            <div key={i} className="text-[11px] leading-relaxed text-err">
                              − {v.toolName} (ход {v.turn}): {v.reason}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
              {scores && scores.length > 0 && (
                <Btn className="w-full" onClick={openScores}>
                  Пересчитать
                </Btn>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Панель заявок на инструменты */}
      {showRequests && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/50"
          onClick={() => setShowRequests(false)}
        >
          <div
            className="flex h-full w-[520px] max-w-[90vw] flex-col border-l border-line bg-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-line px-4 py-3">
              <Inbox className="h-4 w-4 text-warn" />
              <span className="text-sm font-medium">Заявки на инструменты</span>
              {pendingCount > 0 && <Badge color="warn">{pendingCount} на рассмотрении</Badge>}
              <button
                className="ml-auto text-muted hover:text-fg"
                onClick={() => setShowRequests(false)}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              {!requests && <p className="text-xs text-muted">Загрузка…</p>}
              {requests && requests.length === 0 && (
                <p className="text-xs leading-relaxed text-muted">Заявок пока нет.</p>
              )}
              {requests?.map((r) => (
                <div key={r.id} className="mb-4 rounded-xl border border-line">
                  <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2.5">
                    <span className="text-lg">{r.characterEmoji}</span>
                    <span className="text-sm font-medium">{r.characterName}</span>
                    <span className="font-mono text-xs text-accent/80">{r.draft.name}</span>
                    {r.status === "pending" && <Badge color="warn">на рассмотрении</Badge>}
                    {r.status === "approved" && <Badge color="ok">одобрен</Badge>}
                    {r.status === "rejected" && <Badge color="err">отклонён</Badge>}
                  </div>
                  <div className="px-3 py-2.5 text-xs leading-relaxed">
                    {r.reason && (
                      <p className="mb-2 rounded-lg border border-accent/20 bg-accent/5 px-2.5 py-1.5 text-muted">
                        «{r.reason}»
                      </p>
                    )}
                    <div className="grid gap-1 text-muted">
                      <span>ярлык: {r.draft.title || "—"}</span>
                      <span>описание: {r.draft.description || "—"}</span>
                      {r.draft.effects.length > 0 && (
                        <span>
                          эффекты:{" "}
                          {r.draft.effects
                            .map((e) => `${attrName(e.key)} ${e.op === "add" ? "+=" : "="} ${e.value}`)
                            .join("; ")}
                        </span>
                      )}
                    </div>
                    {r.status === "pending" && (
                      <div className="mt-3 flex flex-col gap-2">
                        <Input
                          value={requestReasons[r.id] ?? ""}
                          onChange={(e) =>
                            setRequestReasons((s) => ({ ...s, [r.id]: e.target.value }))
                          }
                          placeholder="Комментарий (необязательно)"
                          className="text-xs"
                        />
                        <div className="flex gap-2">
                          <Btn
                            className="h-8 flex-1"
                            onClick={() => decide(r.id, "approve")}
                            loading={requestBusy === r.id}
                          >
                            <Check className="h-4 w-4" /> Одобрить
                          </Btn>
                          <Btn
                            variant="danger"
                            className="h-8 flex-1"
                            onClick={() => decide(r.id, "reject")}
                            loading={requestBusy === r.id}
                          >
                            <X className="h-4 w-4" /> Отклонить
                          </Btn>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Инспектор промптов, KV-кэша и размышлений */}
      {apiQuery && (
        <ApiInspectorDrawer
          characterName={charById.get(apiQuery.characterId)?.name ?? "?"}
          turn={apiQuery.turn}
          logs={apiLogs}
          onClose={() => setApiQuery(null)}
        />
      )}
    </div>
  );
}

const chipCls = (active: boolean) =>
  `rounded-full border px-3 py-1 text-xs transition-colors ${
    active
      ? "border-accent/60 bg-accent/20 text-fg"
      : "border-line bg-panel-2/50 text-muted hover:text-fg"
  }`;

function ChipChoices({
  options,
  value,
  allowEmpty,
  emptyLabel = "не указывать",
  onPick,
}: {
  options: { value: string; label: string; title?: string }[];
  value: string;
  allowEmpty: boolean;
  emptyLabel?: string;
  onPick: (v: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {allowEmpty && (
        <button type="button" onClick={() => onPick("")} className={chipCls(value === "")}>
          {emptyLabel}
        </button>
      )}
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          title={o.title}
          onClick={() => onPick(o.value)}
          className={chipCls(value === o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function OfferCard({
  live,
  canRespond,
  title,
  fromName,
  fromEmoji,
  toName,
  toId,
  offerId,
  args,
  busy,
  onRespond,
}: {
  live: SceneOffer | null;
  canRespond: boolean;
  title: string;
  fromName: string;
  fromEmoji: string;
  toName: string;
  toId: number;
  offerId: number;
  args: Record<string, unknown>;
  busy: boolean;
  onRespond: (offerId: number, toId: number, decision: "accept" | "decline") => void;
}) {
  return (
    <div
      className={`anim-in rounded-xl border px-4 py-3 text-sm ${
        live ? "border-warn/40 bg-warn/10" : "border-line bg-panel/40 opacity-70"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span>💍</span>
        <span className="font-medium">
          {fromEmoji} {fromName}
        </span>
        <span className="text-muted">предлагает {toName}:</span>
        <span className="font-medium text-fg">«{title}»</span>
        {live && canRespond ? (
          <>
            <Btn
              variant="primary"
              className="ml-2 h-8"
              onClick={() => onRespond(offerId, toId, "accept")}
              loading={busy}
            >
              <Check className="h-4 w-4" /> Принять
            </Btn>
            <Btn
              variant="danger"
              className="h-8"
              onClick={() => onRespond(offerId, toId, "decline")}
              loading={busy}
            >
              <X className="h-4 w-4" /> Отклонить
            </Btn>
          </>
        ) : live ? (
          <span className="text-xs text-warn">ждёт ответа {toName}</span>
        ) : (
          <span className="text-xs text-muted">— предложение закрыто</span>
        )}
      </div>
      {Object.keys(args).filter((k) => k !== "to").length > 0 && (
        <div className="mt-1.5 text-xs text-muted">
          {Object.entries(args)
            .filter(([k]) => k !== "to")
            .map(([k, v]) => `${k}: ${String(v)}`)
            .join(" · ")}
        </div>
      )}
    </div>
  );
}

function RequestCard({
  req,
  draftName,
  actorName,
  actorEmoji,
  reason,
  busy,
  reasons,
  onReason,
  onDecide,
}: {
  req: RequestRow | null;
  draftName: string;
  actorName: string;
  actorEmoji: string;
  reason: string;
  busy: number;
  reasons: Record<number, string>;
  onReason: (id: number, v: string) => void;
  onDecide: (id: number, action: "approve" | "reject") => void;
}) {
  const draft = req?.draft ?? null;
  return (
    <div
      className={`anim-in rounded-xl border px-4 py-3 text-sm ${
        req ? "border-warn/40 bg-warn/5" : "border-line bg-panel/40 opacity-70"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span>🛠</span>
        <span className="font-medium">
          {actorEmoji} {actorName}
        </span>
        <span className="text-muted">просит инструмент:</span>
        <span className="font-medium">«{draft?.title || draftName || "?"}»</span>
        {req ? <Badge color="warn">на рассмотрении</Badge> : <span className="text-xs text-muted">— решена</span>}
      </div>
      {reason && <p className="mt-1.5 text-xs text-muted">«{reason}»</p>}
      {req && (
        <div className="mt-2.5 flex flex-col gap-2">
          <Input
            value={reasons[req.id] ?? ""}
            onChange={(e) => onReason(req.id, e.target.value)}
            placeholder="Комментарий (необязательно)"
            className="text-xs"
          />
          <div className="flex gap-2">
            <Btn
              className="h-8 flex-1"
              onClick={() => onDecide(req.id, "approve")}
              loading={busy === req.id}
            >
              <Check className="h-4 w-4" /> Одобрить
            </Btn>
            <Btn
              variant="danger"
              className="h-8 flex-1"
              onClick={() => onDecide(req.id, "reject")}
              loading={busy === req.id}
            >
              <X className="h-4 w-4" /> Отклонить
            </Btn>
          </div>
        </div>
      )}
    </div>
  );
}
