"use client";

import { Check, ChevronDown } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface DropdownOption {
  value: string;
  label: string;
  title?: string;
}

interface MenuPos {
  top?: number;
  bottom?: number;
  left: number;
  minWidth: number;
  maxHeight: number;
}

/**
 * Кастомный дропдаун вместо нативного <select>: нативный попап браузер
 * рисует сам — его нельзя стилизовать под тёмную тему, а позицию он
 * выбирает непредсказуемо. Меню рендерится в document.body через портал
 * с position: fixed и z-[250], поэтому никогда не перекрывается
 * backdrop-blur шапками и не обрезается overflow-контейнерами.
 */
export function Dropdown({
  value,
  options,
  onChange,
  direction = "auto",
  size = "sm",
  disabled,
  className = "",
  title,
}: {
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  direction?: "up" | "down" | "auto";
  size?: "sm" | "md";
  disabled?: boolean;
  className?: string;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPos | null>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  /** Вычислить координаты портального меню относительно триггера и границ окна. */
  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const gap = 6;
    const margin = 12;
    const below = window.innerHeight - r.bottom - gap - margin;
    const above = r.top - gap - margin;
    const wanted = Math.min(280, 16 + options.length * 36);

    let effective: "up" | "down";
    if (direction === "up" || direction === "down") {
      effective = direction;
    } else {
      effective = below >= Math.min(wanted, 180) || below >= above ? "down" : "up";
    }

    const menuWidth = menuRef.current?.offsetWidth ?? Math.max(r.width, 190);
    const maxLeft = Math.max(margin, window.innerWidth - menuWidth - margin);
    const left = Math.min(Math.max(margin, r.left), maxLeft);

    if (effective === "up") {
      setPos({
        bottom: window.innerHeight - r.top + gap,
        left,
        minWidth: r.width,
        maxHeight: Math.max(120, Math.min(320, above)),
      });
    } else {
      setPos({
        top: r.bottom + gap,
        left,
        minWidth: r.width,
        maxHeight: Math.max(120, Math.min(320, below)),
      });
    }
  }, [direction, options.length]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePosition();
    // Повторно подгоняем после первого рендера, когда известна реальная ширина меню
    const raf = requestAnimationFrame(updatePosition);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const triggerCls =
    size === "md"
      ? `flex h-[38px] min-w-0 w-full items-center justify-between gap-2 rounded-lg border px-3 text-sm outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          open
            ? "border-accent/60 bg-black/40 text-fg ring-2 ring-accent/20"
            : "border-line bg-black/30 text-fg hover:border-accent/50"
        }`
      : `flex h-9 min-w-0 items-center justify-between gap-1.5 rounded-lg border px-2.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          open
            ? "border-accent/60 bg-black/40 text-fg"
            : "border-line bg-black/30 text-muted hover:text-fg"
        }`;

  const current = options.find((o) => o.value === value);

  return (
    <div ref={triggerRef} className={`relative ${className}`}>
      <button
        type="button"
        title={title}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={triggerCls}
      >
        <span className="truncate">{current?.label ?? "—"}</span>
        <ChevronDown
          className={`shrink-0 transition-transform ${size === "md" ? "h-4 w-4" : "h-3.5 w-3.5"} ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>
      {open &&
        pos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            style={{
              position: "fixed",
              top: pos.top,
              bottom: pos.bottom,
              left: pos.left,
              minWidth: pos.minWidth,
              maxHeight: pos.maxHeight,
              backgroundColor: "var(--color-panel)",
            }}
            className="anim-in z-[250] w-max max-w-[min(24rem,calc(100vw-1.5rem))] overflow-y-auto rounded-xl border border-line py-1 shadow-2xl shadow-black/80"
          >
            {options.length === 0 && (
              <div className="px-3 py-2 text-xs text-muted">Нет вариантов</div>
            )}
            {options.map((o) => (
              <button
                key={o.value}
                type="button"
                title={o.title}
                onClick={() => {
                  onChange(o.value);
                  setOpen(false);
                }}
                className={`flex w-full items-center gap-2 whitespace-nowrap px-3 text-left transition-colors ${
                  size === "md" ? "py-2 text-sm" : "py-1.5 text-xs"
                } ${
                  o.value === value
                    ? "bg-accent/20 text-fg"
                    : "text-muted hover:bg-panel-2 hover:text-fg"
                }`}
              >
                <span className="w-3.5 shrink-0">
                  {o.value === value && <Check className="h-3.5 w-3.5 text-accent" />}
                </span>
                {o.label}
              </button>
            ))}
          </div>,
          document.body
        )}
    </div>
  );
}
