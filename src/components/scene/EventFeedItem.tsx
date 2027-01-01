// Кинематографичный рендер одного события ленты сцены.
// Речевые инструменты (say, whisper, text_message) рисуются как чистые
// диалоговые пузыри, игровые действия — как карточки с человеческими названиями
// и цветными чипами изменений (с соблюдением эпистемики в режиме Игрока).

"use client";

import { Braces, EyeOff, Lock, MessageCircle, Smartphone, Sparkles, Volume2, Wrench } from "lucide-react";
import type { AttributeDef, Audience, Character, SimEvent, Tool } from "@/lib/types";

export interface SceneParticipant extends Character {
  providerName: string;
  providerKind: string;
  validationSchemaId: number | null;
  validationSchemaName: string | null;
  goal: string | null;
  leftScene?: boolean;
  knowledge?: {
    observerId: number;
    subjectId: number;
    key: string;
    status: "claimed" | "verified";
    value: string;
  }[];
}

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString("ru-RU", { hour12: false });
  } catch {
    return "";
  }
}

/** Отрисовка одного события ленты (мысль, речь, шёпот, сообщение, действие, мир, система). */
export function EventFeedItem({
  ev,
  charById,
  toolByName,
  attrByKey,
  colorOf,
  viewerCharId,
  onOpenApi,
}: {
  ev: SimEvent;
  charById: Map<number, SceneParticipant>;
  toolByName: Map<string, Tool>;
  attrByKey: Map<string, AttributeDef>;
  colorOf: (cid: number | null) => string;
  /** null = режим Архитектора (всё видно); number = игровой режим глазами этого персонажа */
  viewerCharId: number | null;
  onOpenApi: (characterId: number, turn: number) => void;
}) {
  const actor = ev.actorId != null ? charById.get(ev.actorId) : null;
  const color = colorOf(ev.actorId);
  const isArchitect = viewerCharId === null;

  const audienceLabel = (a: Audience) => {
    if (a === "all") return null;
    if (a === "none") return "только себе";
    if (Array.isArray(a)) {
      const names = a.map((x) => charById.get(x)?.name ?? "?").join(", ");
      return `видно: ${names}`;
    }
    return null;
  };

  // ---- Системная строка ----
  if (ev.type === "system") {
    return (
      <div className="anim-in py-1 text-center text-[11px] leading-relaxed text-muted/70">
        {ev.payload.message ?? ""}
      </div>
    );
  }

  // ---- Событие мира / личная мысль или сильное желание (director) ----
  if (ev.type === "director") {
    const isPersonal = Array.isArray(ev.audience);
    const isImpulse = isPersonal && ev.payload.injectKind === "impulse";
    const names = isPersonal
      ? (ev.audience as number[]).map((x) => charById.get(x)?.name ?? "?").join(", ")
      : "";
    const label = isPersonal
      ? isImpulse
        ? isArchitect
          ? `🔥 Желание → ${names}`
          : "🔥 Безумное желание"
        : isArchitect
          ? `💭 Мысль → ${names}`
          : "✨ Ощущение / мысль"
      : "✨ Событие мира";
    return (
      <div
        className={`anim-in rounded-xl border px-4 py-3 text-sm leading-relaxed ${
          isImpulse
            ? "border-rose-500/45 bg-gradient-to-r from-rose-500/15 via-rose-500/5 to-transparent"
            : "border-warn/30 bg-gradient-to-r from-warn/10 via-warn/5 to-transparent"
        }`}
      >
        <span
          className={`mr-2 inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide ${
            isImpulse ? "text-rose-300" : "text-warn"
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          {label}
        </span>
        <span className="text-fg/95">{ev.payload.text}</span>
      </div>
    );
  }

  // ---- Внутренние мысли персонажа (speech) ----
  if (ev.type === "speech") {
    return (
      <div className="anim-in group flex gap-3 opacity-80">
        <span
          className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-dashed border-line bg-panel-2/40 text-lg ${color}`}
        >
          {actor?.emoji ?? "❓"}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className={`text-xs font-semibold ${color}`}>{actor?.name ?? "Неизвестный"}</span>
            <span
              className="rounded-full border border-line/70 px-2 py-0.5 text-[10px] text-muted"
              title="Внутренний монолог — другие персонажи этого не слышат"
            >
              💭 мысли
            </span>
            <span className="text-[10px] text-muted/50">
              T{ev.turn} · {fmtTime(ev.createdAt)}
            </span>
            {isArchitect && ev.actorId && (
              <button
                className="ml-auto hidden text-muted/50 hover:text-accent group-hover:block"
                onClick={() => onOpenApi(ev.actorId!, ev.turn)}
                title="Открыть инспектор промптов и размышлений"
              >
                <Braces className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <div className="mt-1 whitespace-pre-wrap rounded-xl rounded-tl-sm border border-dashed border-line/70 bg-black/15 px-3.5 py-2 text-xs italic leading-relaxed text-muted">
            {ev.payload.text}
          </div>
        </div>
      </div>
    );
  }

  // ---- Действия и речевые инструменты (action) ----
  const calls = (ev.payload.calls ?? []).filter(
    (c) =>
      // В режиме Игрока показываем только те вызовы внутри события, которые он реально видит
      isArchitect ||
      ev.actorId === viewerCharId ||
      c.audience === "all" ||
      (Array.isArray(c.audience) && c.audience.includes(viewerCharId))
  );
  if (calls.length === 0) return null;

  // Отбираем безопасные для показа чипы изменений статов/отношений (без спойлеров скрытого чужого!)
  const visibleStateChanges = (ev.payload.stateChanges ?? []).filter((sc) => {
    if (isArchitect) return true;
    if (sc.characterId === viewerCharId) return true;
    const def = attrByKey.get(sc.key);
    return def?.visibility === "public" && sc.key !== "money";
  });
  const visibleRelationChanges = (ev.payload.relationChanges ?? []).filter((rc) => {
    if (isArchitect) return true;
    return rc.fromId === viewerCharId;
  });

  const isOwn = viewerCharId !== null && ev.actorId === viewerCharId;

  return (
    <div className={`anim-in group flex gap-3 ${isOwn ? "flex-row-reverse" : ""}`}>
      <span
        className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line bg-panel-2 text-lg shadow-sm ${color}`}
      >
        {actor?.emoji ?? "❓"}
      </span>
      <div className={`min-w-0 max-w-[88%] flex-1 ${isOwn ? "flex flex-col items-end" : ""}`}>
        <div className={`flex flex-wrap items-center gap-2 ${isOwn ? "flex-row-reverse" : ""}`}>
          <span className={`text-xs font-semibold ${color}`}>{actor?.name ?? "Неизвестный"}</span>
          <span className="text-[10px] text-muted/50">
            T{ev.turn} · {fmtTime(ev.createdAt)}
          </span>
          {isArchitect && ev.actorId && (
            <button
              className="hidden text-muted/50 hover:text-accent group-hover:block"
              onClick={() => onOpenApi(ev.actorId!, ev.turn)}
              title="Показать промпт, KV-кэш и размышления модели"
            >
              <Braces className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className={`mt-1.5 flex w-full flex-col gap-1.5 ${isOwn ? "items-end" : ""}`}>
          {calls.map((c, i) => {
            // 1. Сказать вслух (say) — полноценный диалоговый пузырь
            if (c.toolName === "say" && c.ok) {
              const phrase = typeof c.args.phrase === "string" ? c.args.phrase : c.observation;
              const toName = typeof c.args.to === "string" && c.args.to.trim() ? c.args.to.trim() : null;
              return (
                <div
                  key={c.callId + i}
                  className={`max-w-full rounded-2xl border px-4 py-2.5 text-sm leading-relaxed shadow-sm ${
                    isOwn
                      ? "rounded-tr-sm border-accent/40 bg-accent/15 text-fg"
                      : "rounded-tl-sm border-line-2/80 bg-panel-2/80 text-fg"
                  }`}
                >
                  {toName && (
                    <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-accent/90">
                      <Volume2 className="h-3 w-3" /> к {toName}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap">{phrase}</div>
                </div>
              );
            }

            // 2. Шёпот на ухо (whisper) — интимный приватный пузырь
            if (c.toolName === "whisper" && c.ok) {
              const phrase = typeof c.args.phrase === "string" ? c.args.phrase : c.observation;
              const toName = typeof c.args.to === "string" ? c.args.to : "";
              return (
                <div
                  key={c.callId + i}
                  className="max-w-full rounded-2xl rounded-tl-sm border border-rose-400/35 bg-rose-500/10 px-4 py-2.5 text-sm leading-relaxed"
                >
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-rose-300">
                    <EyeOff className="h-3 w-3" />
                    шёпотом на ухо {toName ? `→ ${toName}` : ""}
                    <span className="text-[10px] opacity-70">(приватно)</span>
                  </div>
                  <div className="whitespace-pre-wrap italic text-fg/95">«{phrase}»</div>
                </div>
              );
            }

            // 3. Личное сообщение в телефоне (text_message)
            if (c.toolName === "text_message" && c.ok) {
              const text = typeof c.args.text === "string" ? c.args.text : c.observation;
              const toName = typeof c.args.to === "string" ? c.args.to : "";
              return (
                <div
                  key={c.callId + i}
                  className="max-w-full rounded-2xl rounded-tl-sm border border-sky-400/35 bg-sky-500/10 px-4 py-2.5 text-sm leading-relaxed"
                >
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-sky-300">
                    <Smartphone className="h-3 w-3" />
                    сообщение {toName ? `→ ${toName}` : ""}
                    <span className="text-[10px] opacity-70">(лично)</span>
                  </div>
                  <div className="whitespace-pre-wrap text-fg/95">{text}</div>
                </div>
              );
            }

            // 4. Остальные игровые действия и системные тулы
            const toolMeta = toolByName.get(c.toolName);
            const title = toolMeta?.title || friendlyVirtualTitle(c.toolName);
            const aud = isArchitect ? audienceLabel(c.audience) : null;
            const showResultDirectly = !c.ok || !c.observation;

            return (
              <div
                key={c.callId + i}
                className={`w-full rounded-xl border px-3.5 py-2.5 text-sm ${
                  c.ok
                    ? "border-line bg-panel/80"
                    : "border-err/40 bg-err/10"
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Wrench className="h-3.5 w-3.5 shrink-0 text-accent/80" />
                  <span className="text-xs font-semibold text-accent/95">{title}</span>
                  {aud && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-line px-2 py-0.5 text-[10px] text-muted">
                      <Lock className="h-2.5 w-2.5" /> {aud}
                    </span>
                  )}
                  {c.outcome && (
                    <span className="rounded-full border border-warn/40 bg-warn/10 px-2 py-0.5 text-[10px] font-medium text-warn">
                      ✨ исход
                    </span>
                  )}
                </div>

                {c.observation && (
                  <p className="mt-1 text-sm leading-relaxed text-fg/90">{c.observation}</p>
                )}
                {showResultDirectly && (
                  <p className={`mt-1 whitespace-pre-wrap text-xs leading-relaxed ${c.ok ? "text-muted" : "text-err"}`}>
                    {c.result}
                  </p>
                )}

                {isArchitect && (
                  <details className="mt-1.5">
                    <summary className="cursor-pointer text-[10px] text-muted/60 hover:text-muted">
                      технические детали ({c.toolName})
                    </summary>
                    <pre className="mt-1 overflow-auto rounded-lg bg-black/30 p-2 font-mono text-[10px] leading-relaxed text-muted">
                      {JSON.stringify(c.args, null, 2)}
                    </pre>
                    <p className="mt-1 text-[10px] leading-relaxed text-muted/80">→ {c.result}</p>
                  </details>
                )}
              </div>
            );
          })}

          {/* Компактные чипы изменений состояния и отношений (без спойлеров скрытого!) */}
          {(visibleStateChanges.length > 0 || visibleRelationChanges.length > 0) && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {visibleStateChanges.map((sc, idx) => {
                const who = charById.get(sc.characterId)?.name ?? `#${sc.characterId}`;
                const def = attrByKey.get(sc.key);
                const label = def ? `${def.emoji ? def.emoji + " " : ""}${def.label}` : sc.key;
                return (
                  <span
                    key={`sc-${idx}`}
                    className="rounded-full border border-line bg-panel-2/70 px-2 py-0.5 text-[10px] text-muted"
                  >
                    {who}: {label} → <b className="text-fg">{String(sc.value)}</b>
                  </span>
                );
              })}
              {visibleRelationChanges.map((rc, idx) => {
                const from = charById.get(rc.fromId)?.name ?? `#${rc.fromId}`;
                const to = charById.get(rc.toId)?.name ?? `#${rc.toId}`;
                return (
                  <span
                    key={`rc-${idx}`}
                    className="rounded-full border border-rose-400/30 bg-rose-500/10 px-2 py-0.5 text-[10px] text-rose-200"
                  >
                    ❤️ {from} → {to}: <b>{rc.value > 0 ? `+${rc.value}` : rc.value}</b>
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Человекочитаемое название для встроенных виртуальных инструментов движка. */
function friendlyVirtualTitle(toolName: string): string {
  const map: Record<string, string> = {
    shop_browse: "Витрина магазина",
    shop_buy: "Покупка в магазине",
    reveal_attribute: "Заявление о себе",
    undress: "Снять одежду",
    wear: "Надеть одежду",
    wardrobe_browse: "Гардероб",
    wear_garment: "Переодевание",
    go_to: "Смена места",
    invite: "Приглашение",
    respond_to_offer: "Ответ на предложение",
    leave_scene: "Уход из сцены",
    block_character: "Блокировка",
    request_tool: "Заявка на инструмент",
  };
  return map[toolName] ?? toolName;
}

export { MessageCircle };
