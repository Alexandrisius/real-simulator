"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Clapperboard,
  Download,
  FileText,
  LayoutDashboard,
  ListChecks,
  Plug,
  Shirt,
  ShoppingCart,
  SlidersHorizontal,
  Sparkles,
  Users,
  Wand2,
  Waypoints,
  Wrench,
  Zap,
} from "lucide-react";

/** Секции навигации: разделяем игровой процесс, конструктор мира и системные настройки. */
const NAV_GROUPS = [
  {
    title: "Игра",
    items: [
      { href: "/", label: "Дашборд", icon: LayoutDashboard },
      { href: "/scenes", label: "Сцены", icon: Clapperboard },
      { href: "/flows", label: "Сценарии", icon: Waypoints },
      { href: "/setup", label: "ИИ-мастер", icon: Wand2 },
    ],
  },
  {
    title: "Конструктор мира",
    items: [
      { href: "/characters", label: "Персонажи", icon: Users },
      { href: "/tools", label: "Инструменты", icon: Wrench },
      { href: "/shop", label: "Магазин", icon: ShoppingCart },
      { href: "/wardrobe", label: "Гардероб", icon: Shirt },
      { href: "/attributes", label: "Характеристики", icon: SlidersHorizontal },
      { href: "/skills", label: "Навыки", icon: Zap },
    ],
  },
  {
    title: "Система",
    items: [
      { href: "/prompt", label: "Промпт", icon: FileText },
      { href: "/schemas", label: "Схемы оценки", icon: ListChecks },
      { href: "/providers", label: "Провайдеры", icon: Plug },
    ],
  },
];

export default function Sidebar() {
  const pathname = usePathname();
  return (
    <aside className="sticky top-0 flex h-screen w-60 shrink-0 flex-col border-r border-line bg-panel/75 backdrop-blur-xl">
      <Link href="/" className="flex items-center gap-2.5 px-5 pb-4 pt-5">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-accent via-accent-2 to-rose-500 text-white shadow-lg shadow-accent/25">
          <Sparkles className="h-5 w-5" />
        </span>
        <span>
          <span className="block text-sm font-semibold leading-tight tracking-tight">
            Real Simulator
          </span>
          <span className="block text-[11px] text-muted">живой мир ИИ-персонажей</span>
        </span>
      </Link>

      <nav className="flex-1 space-y-4 overflow-y-auto px-3 py-2">
        {NAV_GROUPS.map((group) => (
          <div key={group.title}>
            <div className="mb-1 px-3 text-[10px] font-semibold uppercase tracking-wider text-muted/60">
              {group.title}
            </div>
            <div className="flex flex-col gap-0.5">
              {group.items.map(({ href, label, icon: Icon }) => {
                const active =
                  href === "/" ? pathname === "/" : pathname.startsWith(href);
                return (
                  <Link
                    key={href}
                    href={href}
                    className={`flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors ${
                      active
                        ? "bg-accent/15 font-medium text-accent shadow-[inset_0_0_0_1px_rgba(139,92,246,0.25)]"
                        : "text-muted hover:bg-panel-2/80 hover:text-fg"
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="truncate">{label}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="border-t border-line/70 px-3 py-3">
        <a
          href="/api/world/export"
          download="real-simulator-world.json"
          className="flex items-center gap-2.5 rounded-lg border border-line/80 bg-panel-2/40 px-3 py-2 text-xs text-muted transition-colors hover:border-accent/40 hover:text-fg"
          title="Сохранить весь текущий мир в JSON (без API-ключей)"
        >
          <Download className="h-3.5 w-3.5" />
          Экспорт мира (JSON)
        </a>
        <div className="mt-2.5 px-2 text-[10px] leading-relaxed text-muted/60">
          OpenRouter · LM Studio · KV-Cache
        </div>
      </div>
    </aside>
  );
}
