// Правая панель участников сцены с визуальными шкалами и защитой от спойлеров.
// - В режиме Игрока (viewerCharId != null): для своего персонажа видны цель,
//   все характеристики, одежда и свои отношения; для остальных — ТОЛЬКО публичные
//   характеристики и записи knowledge (со слов / видел лично), без тайных целей!
// - В режиме Архитектора (viewerCharId === null): видны все тайные цели, все
//   скрытые статы и полная матрица отношений.

"use client";

import { Eye, Heart, Lock, MapPin, Shirt, Target } from "lucide-react";
import { Badge, Card } from "@/components/ui";
import type { AttributeDef } from "@/lib/types";
import { WORN_PREFIX } from "@/lib/types";
import type { SceneParticipant } from "./EventFeedItem";

/** Цвет прогресс-бара для ключевых психологических характеристик. */
function barColorFor(key: string): string {
  if (key === "tension" || key === "arousal") return "from-rose-500 to-amber-400";
  if (key === "trust" || key === "mood") return "from-emerald-400 to-teal-400";
  if (key === "guard" || key === "anxiety" || key === "jealousy") return "from-amber-500 to-rose-500";
  return "from-accent to-accent-2";
}

export function ParticipantSidebar({
  participants,
  relations,
  attrs,
  place,
  nextCharacterId,
  isRunning,
  viewerCharId,
  colorOf,
}: {
  participants: SceneParticipant[];
  relations: { fromId: number; toId: number; value: number }[];
  attrs: AttributeDef[];
  place: string;
  nextCharacterId: number | null;
  isRunning: boolean;
  /** null = Архитектор видит всё; number = режим Игрока (без спойлеров чужого!) */
  viewerCharId: number | null;
  colorOf: (cid: number | null) => string;
}) {
  const isArchitect = viewerCharId === null;
  const viewer = viewerCharId != null ? participants.find((p) => p.id === viewerCharId) ?? null : null;
  const viewerKnowledge = viewer?.knowledge ?? [];
  const nameById = new Map(participants.map((p) => [p.id, p]));

  // В режиме Игрока ставим своего персонажа самым первым в списке
  const ordered = viewer
    ? [viewer, ...participants.filter((p) => p.id !== viewer.id)]
    : participants;

  return (
    <aside className="hidden w-80 shrink-0 flex-col gap-3 overflow-y-auto border-l border-line bg-panel/40 p-4 lg:flex">
      {place && (
        <div className="flex items-center gap-2 rounded-xl border border-accent/25 bg-accent/10 px-3 py-2 text-xs">
          <MapPin className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate font-medium text-fg">{place}</span>
        </div>
      )}

      <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-muted">
        <span>Участники ({participants.length})</span>
        {!isArchitect && (
          <span className="inline-flex items-center gap-1 text-[10px] font-normal normal-case text-ok">
            <Eye className="h-3 w-3" /> без спойлеров
          </span>
        )}
      </div>

      {ordered.map((p) => {
        const isNext = isRunning && nextCharacterId === p.id;
        const isSelf = viewerCharId === p.id;
        const canSeePrivate = isArchitect || isSelf;

        // Одежда, надетая на персонаже (верхние слоты видны публично, бельё — только себе/Архитектору)
        const wornEntries = Object.entries(p.state)
          .filter(([k, v]) => k.startsWith(WORN_PREFIX) && typeof v === "string" && v.trim() !== "")
          .filter(([k]) => canSeePrivate || !k.includes("underwear"))
          .map(([k, v]) => ({ slot: k.slice(WORN_PREFIX.length), item: String(v) }));

        // Характеристики для отображения: визуальные шкалы и числа
        const visibleAttrs = attrs.filter((def) => {
          const val = p.state[def.key];
          if (val === undefined || val === null || val === "") return false;
          if (def.key === "money") return canSeePrivate;
          if (def.visibility === "hidden") return canSeePrivate;
          return true;
        });

        // Скрытые знания игрока об этом персонаже (в режиме Игрока для чужих)
        const knownHidden = !canSeePrivate
          ? viewerKnowledge.filter((k) => k.subjectId === p.id)
          : [];

        // Отношения ЭТОГО персонажа к другим (видны только себе или Архитектору)
        const charRelations = canSeePrivate
          ? relations.filter((r) => r.fromId === p.id && nameById.has(r.toId))
          : [];

        return (
          <Card
            key={p.id}
            className={`p-3.5 transition-all ${
              isNext
                ? "border-ok/60 shadow-[0_0_18px_rgba(52,211,153,0.12)]"
                : isSelf
                  ? "border-accent/40 bg-panel-2/40"
                  : ""
            } ${p.leftScene ? "opacity-55" : ""}`}
          >
            {/* Шапка карточки участника */}
            <div className="flex items-center gap-2.5">
              <span
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line bg-panel-2 text-lg ${colorOf(p.id)}`}
              >
                {p.emoji}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                  <span className="truncate">{p.name}</span>
                  {p.isHuman && <Badge color="warn">вы</Badge>}
                  {p.leftScene && <Badge color="err">ушёл</Badge>}
                  {isNext && <span className="pulse-dot h-2 w-2 rounded-full bg-ok" title="Сейчас ходит" />}
                </div>
                <div className="truncate text-[11px] text-muted">
                  {p.isHuman
                    ? "управляется вами"
                    : isArchitect
                      ? `${p.model || "?"} · ${p.providerName}`
                      : "ИИ-персонаж"}
                </div>
              </div>
              {canSeePrivate && typeof p.state.money === "number" && (
                <span className="rounded-lg border border-line bg-black/30 px-2 py-0.5 font-mono text-xs font-medium text-ok">
                  ${p.state.money}
                </span>
              )}
            </div>

            {/* Цель участника: в режиме Игрока показывается ТОЛЬКО своя цель! */}
            {canSeePrivate && p.goal && (
              <p
                className="mt-2.5 rounded-lg border border-accent/25 bg-accent/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg/85"
                title={p.goal}
              >
                <Target className="mr-1 inline h-3 w-3 text-accent" />
                {p.goal}
              </p>
            )}

            {/* Визуальные шкалы характеристик */}
            {visibleAttrs.length > 0 && (
              <div className="mt-2.5 space-y-1.5">
                {visibleAttrs
                  .filter((d) => d.key !== "money")
                  .map((def) => {
                    const raw = p.state[def.key];
                    const isScale =
                      def.type === "number" &&
                      typeof raw === "number" &&
                      def.max != null &&
                      def.max <= 20;
                    const min = def.min ?? 0;
                    const max = def.max ?? 10;
                    const pct = isScale
                      ? Math.max(0, Math.min(100, ((Number(raw) - min) / Math.max(1, max - min)) * 100))
                      : 0;
                    return (
                      <div key={def.key} className="text-[11px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1 truncate text-muted">
                            {def.visibility === "hidden" && (
                              <Lock className="h-2.5 w-2.5 shrink-0 text-warn/70" />
                            )}
                            <span>{def.emoji}</span>
                            <span className="truncate">{def.label}</span>
                          </span>
                          <span className="shrink-0 font-mono text-[11px] text-fg/90">
                            {isScale ? `${raw}/${max}` : `${String(raw)}${def.unit ? ` ${def.unit}` : ""}`}
                          </span>
                        </div>
                        {isScale && (
                          <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-black/40">
                            <div
                              className={`h-full rounded-full bg-gradient-to-r transition-all duration-300 ${barColorFor(def.key)}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            )}

            {/* Что игрок узнал о скрытых характеристиках другого персонажа */}
            {knownHidden.length > 0 && (
              <div className="mt-2 space-y-1 border-t border-line/60 pt-2">
                {knownHidden.map((k) => {
                  const def = attrs.find((a) => a.key === k.key);
                  return (
                    <div key={k.key} className="flex items-center justify-between text-[11px] text-muted">
                      <span>{def ? `${def.emoji} ${def.label}` : k.key}</span>
                      <span className="text-fg/90">
                        {k.value}{" "}
                        <span className="text-[10px] text-muted/70">
                          ({k.status === "verified" ? "видел лично" : "со слов"})
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Отношения к другим (свои в режиме Игрока, все в режиме Архитектора) */}
            {charRelations.length > 0 && (
              <div className="mt-2.5 border-t border-line/60 pt-2">
                <div className="mb-1 flex items-center gap-1 text-[10px] uppercase tracking-wide text-muted/70">
                  <Heart className="h-2.5 w-2.5 text-rose-400" /> Отношение к другим
                </div>
                <div className="flex flex-wrap gap-1">
                  {charRelations.map((r) => {
                    const target = nameById.get(r.toId)!;
                    const tone =
                      r.value >= 3
                        ? "border-ok/35 bg-ok/10 text-ok"
                        : r.value <= -1
                          ? "border-err/35 bg-err/10 text-err"
                          : "border-line bg-black/25 text-muted";
                    return (
                      <span
                        key={r.toId}
                        className={`rounded-full border px-2 py-0.5 text-[10px] ${tone}`}
                      >
                        {target.emoji} {target.name}: {r.value > 0 ? `+${r.value}` : r.value}
                      </span>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Надетая одежда */}
            {wornEntries.length > 0 && (
              <div className="mt-2 border-t border-line/60 pt-2">
                <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted">
                  <Shirt className="h-3 w-3 shrink-0 text-muted/60" />
                  {wornEntries.map((w) => (
                    <span
                      key={w.slot}
                      className="rounded-md border border-line/70 bg-black/25 px-1.5 py-0.5"
                      title={`слот: ${w.slot}`}
                    >
                      {w.item}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </Card>
        );
      })}
    </aside>
  );
}
