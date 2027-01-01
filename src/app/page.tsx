"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  ArrowRight,
  Clapperboard,
  Eye,
  Gamepad2,
  MapPin,
  Play,
  Plug,
  Sparkles,
  Users,
  Wand2,
  Wrench,
  Zap,
} from "lucide-react";
import { Badge, Btn, Card, ErrorText, PageHeader, StatusBadge } from "@/components/ui";
import { confirmDialog } from "@/components/ConfirmHost";
import { api, apiPost } from "@/components/api";
import type { Provider, Scene } from "@/lib/types";
import type { InstallPresetResult, WorldPresetMeta } from "@/lib/presets";

interface Stats {
  characters: number;
  tools: number;
  providers: number;
  scenes: number;
  running: number;
  recent: (Scene & {
    eventCount: number;
    participants: { id: number; name: string; emoji: string }[];
  })[];
}

export default function DashboardPage() {
  const router = useRouter();
  const [stats, setStats] = useState<Stats | null>(null);
  const [presets, setPresets] = useState<WorldPresetMeta[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  /** Режим запуска пресета: true = игрок управляет главным героем, false = наблюдать за ИИ */
  const [humanPlays, setHumanPlays] = useState(true);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api<Stats>("/api/stats").then(setStats).catch(console.error);
    api<WorldPresetMeta[]>("/api/presets").then(setPresets).catch(() => {});
    api<Provider[]>("/api/providers").then(setProviders).catch(() => {});
  }, []);

  /** Развернуть встроенный мир и сразу перейти в первую сцену. */
  const launchPreset = async (preset: WorldPresetMeta) => {
    const hasExisting = (stats?.scenes ?? 0) > 0;
    if (hasExisting) {
      const confirmed = await confirmDialog({
        title: `Начать кампанию «${preset.title}» с нуля?`,
        message:
          `Текущие сцены, персонажи и инструменты будут заменены новым миром в режиме ` +
          `«${humanPlays ? "Сам играю" : "Смотреть ИИ"}». Подключённые провайдеры и API-ключи сохранятся.`,
        confirmLabel: "Запустить кампанию",
        cancelLabel: "Отмена",
        tone: "primary",
      });
      if (!confirmed) return;
    }
    setInstallingId(preset.id);
    setError("");
    try {
      const preferred =
        providers.find((p) => p.kind === "openrouter") ??
        providers.find((p) => p.kind !== "mock") ??
        providers[0] ??
        null;
      const res = await apiPost<InstallPresetResult>("/api/presets", {
        presetId: preset.id,
        providerId: preferred?.id ?? null,
        model: preferred?.kind === "openrouter" ? preset.recommendedModel : undefined,
        humanPlays,
        replaceWorld: true,
      });
      router.push(`/scenes/${res.entrySceneId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setInstallingId(null);
    }
  };

  const cards = [
    { label: "Персонажи", value: stats?.characters, href: "/characters", icon: Users },
    { label: "Инструменты", value: stats?.tools, href: "/tools", icon: Wrench },
    { label: "Провайдеры", value: stats?.providers, href: "/providers", icon: Plug },
    { label: "Сцены", value: stats?.scenes, href: "/scenes", icon: Clapperboard },
  ];

  const featured = presets[0] ?? null;

  /**
   * Упорядоченный список сцен на дашборде:
   * сначала идущие/на паузе (по свежести), затем ожидающие старта по возрастанию id
   * (чтобы Акт 1 шёл перед Актом 2 и Актом 3), и в конце завершённые.
   */
  const orderedScenes = [...(stats?.recent ?? [])].sort((a, b) => {
    const rank = (st: string) =>
      st === "running" ? 0 : st === "paused" ? 1 : st === "idle" ? 2 : 3;
    const ra = rank(a.status);
    const rb = rank(b.status);
    if (ra !== rb) return ra - rb;
    return ra === 2 ? a.id - b.id : b.id - a.id;
  });
  const activeScene = orderedScenes[0] ?? null;

  return (
    <div className="mx-auto max-w-5xl px-8 py-9">
      <PageHeader
        title="Дашборд"
        subtitle="Интерактивная платформа живых социальных ИИ-агентов: играй сам или наблюдай, как герои с характерами, тайнами и границами действуют в любых ситуациях."
        actions={
          activeScene ? (
            <Link href={`/scenes/${activeScene.id}`}>
              <Btn variant="primary">
                <Play className="h-4 w-4" />{" "}
                {activeScene.status === "idle" ? "Играть" : "Продолжить"}: {activeScene.name}
              </Btn>
            </Link>
          ) : undefined
        }
      />

      <ErrorText>{error}</ErrorText>

      {/* Флагманская встроенная кампания (обложка без спойлеров) */}
      {featured && (
        <div className="mb-6 overflow-hidden rounded-2xl border border-accent/30 bg-gradient-to-br from-panel via-panel to-accent/10 p-6 shadow-xl shadow-black/30">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-2xl">{featured.emoji}</span>
                <h2 className="text-xl font-semibold tracking-tight">{featured.title}</h2>
                <Badge color="accent">{featured.genre}</Badge>
                <Badge>{featured.actsCount} акта</Badge>
              </div>
              <div className="mt-1 text-xs font-medium text-accent/90">{featured.tagline}</div>
              <p className="mt-3 max-w-2xl text-sm leading-relaxed text-fg/85">
                {featured.teaser}
              </p>

              <div className="mt-4 flex flex-wrap gap-2">
                {featured.castPreview.map((c) => (
                  <span
                    key={c.name}
                    className="inline-flex items-center gap-1.5 rounded-full border border-line bg-black/30 px-3 py-1 text-xs"
                  >
                    <span>{c.emoji}</span>
                    <span className="font-medium text-fg">{c.name}</span>
                    <span className="text-muted">· {c.role}</span>
                  </span>
                ))}
              </div>
            </div>

            <div className="flex w-full flex-col gap-2.5 sm:w-64">
              <div className="rounded-xl border border-line bg-black/30 p-2">
                <div className="mb-1.5 px-1 text-[10px] font-semibold uppercase tracking-wider text-muted">
                  Как играть
                </div>
                <div className="grid grid-cols-2 gap-1">
                  <button
                    type="button"
                    onClick={() => setHumanPlays(true)}
                    className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors ${
                      humanPlays
                        ? "bg-accent text-white shadow"
                        : "text-muted hover:bg-panel-2 hover:text-fg"
                    }`}
                  >
                    <Gamepad2 className="h-3.5 w-3.5" /> Сам играю
                  </button>
                  <button
                    type="button"
                    onClick={() => setHumanPlays(false)}
                    className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors ${
                      !humanPlays
                        ? "bg-accent text-white shadow"
                        : "text-muted hover:bg-panel-2 hover:text-fg"
                    }`}
                  >
                    <Eye className="h-3.5 w-3.5" /> Смотреть ИИ
                  </button>
                </div>
              </div>
              <Btn
                variant="primary"
                className="h-10 w-full"
                loading={installingId === featured.id}
                onClick={() => launchPreset(featured)}
              >
                <Sparkles className="h-4 w-4" />
                {activeScene?.name.includes("Соларис")
                  ? "Начать кампанию с нуля"
                  : "Загрузить и начать игру"}
              </Btn>
              <p className="text-center text-[11px] leading-relaxed text-muted/80">
                Сюжетные тайны и скрытые цели спрятаны от игрока — открываются только поступками.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Два быстрых входа: ИИ-мастер и метрики мира */}
      <div className="mb-6 grid gap-3 sm:grid-cols-2">
        <Link href="/setup" className="block">
          <Card className="flex h-full items-center gap-4 p-4 transition-colors hover:border-accent/50">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-accent/40 bg-accent/10">
              <Wand2 className="h-5 w-5 text-accent" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">Создать свой мир с ИИ-мастером</div>
              <p className="mt-0.5 text-xs leading-relaxed text-muted">
                Опишите любую идею (детектив, переговоры, выживание, драма) — мастер соберёт
                персонажей, правила и сцены в базе.
              </p>
            </div>
            <ArrowRight className="h-4 w-4 shrink-0 text-muted/40" />
          </Card>
        </Link>

        <div className="grid grid-cols-2 gap-2.5">
          {cards.map((c) => (
            <Link key={c.href} href={c.href}>
              <Card className="group flex items-center justify-between p-3.5 transition-colors hover:border-accent/40">
                <div>
                  <div className="text-xl font-semibold tabular-nums">{c.value ?? "—"}</div>
                  <div className="text-xs text-muted">{c.label}</div>
                </div>
                <c.icon className="h-4 w-4 text-muted transition-colors group-hover:text-accent" />
              </Card>
            </Link>
          ))}
        </div>
      </div>

      {/* Активные и последние сцены */}
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">
          Сцены мира
        </h2>
        <Link href="/scenes" className="text-xs text-accent hover:underline">
          Все сцены →
        </Link>
      </div>
      {orderedScenes.length ? (
        <div className="flex flex-col gap-2">
          {orderedScenes.map((s) => {
            const cachePct =
              s.spentPromptTokens > 0
                ? Math.round((s.spentCachedTokens / s.spentPromptTokens) * 100)
                : null;
            return (
              <Link key={s.id} href={`/scenes/${s.id}`}>
                <Card className="flex items-center gap-4 p-4 transition-colors hover:border-accent/40">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium">{s.name}</span>
                      <StatusBadge status={s.status} />
                      {s.config.place && (
                        <Badge>
                          <MapPin className="h-3 w-3" /> {s.config.place}
                        </Badge>
                      )}
                      {s.status === "running" && (
                        <Badge color="accent">ход {s.cursor + 1}</Badge>
                      )}
                      {cachePct != null && cachePct > 0 && (
                        <Badge color="ok">
                          <Zap className="h-3 w-3" /> кэш {cachePct}%
                        </Badge>
                      )}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-muted">
                      <span className="flex -space-x-1.5">
                        {s.participants.map((p) => (
                          <span
                            key={p.id}
                            className="flex h-5 w-5 items-center justify-center rounded-full border border-panel bg-panel-2 text-[10px]"
                            title={p.name}
                          >
                            {p.emoji}
                          </span>
                        ))}
                      </span>
                      <span>{s.eventCount} событий</span>
                      {s.spentApiCalls > 0 && <span>{s.spentApiCalls} вызовов</span>}
                      {s.spentCostUsd > 0 && <span>${s.spentCostUsd.toFixed(4)}</span>}
                    </div>
                  </div>
                  <ArrowRight className="h-4 w-4 shrink-0 text-muted/40" />
                </Card>
              </Link>
            );
          })}
        </div>
      ) : (
        <Card className="p-6">
          <div className="flex items-start gap-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent">
              <Sparkles className="h-5 w-5" />
            </span>
            <div className="text-sm leading-relaxed text-muted">
              <b className="text-fg">С чего начать:</b> 1) подключите{" "}
              <Link href="/providers" className="text-accent hover:underline">
                провайдера
              </Link>{" "}
              (OpenRouter или LM Studio), 2) запустите готовую кампанию выше или создайте свой
              мир через{" "}
              <Link href="/setup" className="text-accent hover:underline">
                ИИ-мастер
              </Link>
              .
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
