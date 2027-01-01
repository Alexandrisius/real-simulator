// Глобальная модалка подтверждения в тёмной теме приложения — замена
// системному браузерному window.confirm(). Подключается один раз в layout.tsx.

"use client";

import { AlertTriangle, Sparkles, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Btn } from "./ui";

export interface ConfirmOptions {
  /** Заголовок окна подтверждения */
  title: string;
  /** Подробное описание последствий действия */
  message: string;
  /** Подпись кнопки подтверждения (по умолчанию «Подтвердить») */
  confirmLabel?: string;
  /** Подпись кнопки отмены (по умолчанию «Отмена») */
  cancelLabel?: string;
  /** Акцент оформления: danger (удаление/сброс) или primary (запуск/действие) */
  tone?: "danger" | "primary";
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

type Listener = (req: PendingConfirm | null) => void;

/** Активный подписчик ConfirmHost (смонтированный в корневом layout). */
let activeListener: Listener | null = null;

/**
 * Показать стильную модалку подтверждения и дождаться решения пользователя.
 * Если хост ещё не смонтирован (экстренный fallback), откатывается к window.confirm.
 */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  if (!activeListener) {
    return Promise.resolve(
      typeof window !== "undefined" ? window.confirm(`${options.title}\n\n${options.message}`) : false
    );
  }
  return new Promise<boolean>((resolve) => {
    activeListener?.({ ...options, resolve });
  });
}

/** Корневой хост модалок подтверждения: рендерится поверх всего интерфейса. */
export default function ConfirmHost() {
  const [req, setReq] = useState<PendingConfirm | null>(null);

  useEffect(() => {
    activeListener = setReq;
    return () => {
      if (activeListener === setReq) activeListener = null;
    };
  }, []);

  useEffect(() => {
    if (!req) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        req.resolve(false);
        setReq(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [req]);

  if (!req) return null;

  const isDanger = (req.tone ?? "danger") === "danger";
  const close = (ok: boolean) => {
    req.resolve(ok);
    setReq(null);
  };

  return (
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onClick={() => close(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        onClick={(e) => e.stopPropagation()}
        className="anim-in w-full max-w-md rounded-2xl border border-line bg-panel p-6 shadow-2xl shadow-black/70"
      >
        <div className="flex items-start gap-3.5">
          <div
            className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
              isDanger
                ? "border-err/40 bg-err/15 text-err"
                : "border-accent/40 bg-accent/15 text-accent"
            }`}
          >
            {isDanger ? (
              <AlertTriangle className="h-5 w-5" />
            ) : (
              <Sparkles className="h-5 w-5" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h3 id="confirm-dialog-title" className="text-base font-semibold text-fg">
              {req.title}
            </h3>
            <p className="mt-1.5 text-sm leading-relaxed text-muted">{req.message}</p>
          </div>
          <button
            type="button"
            onClick={() => close(false)}
            aria-label="Закрыть"
            className="rounded-lg p-1 text-muted transition-colors hover:bg-panel-2 hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-6 flex items-center justify-end gap-2">
          <Btn variant="ghost" onClick={() => close(false)}>
            {req.cancelLabel ?? "Отмена"}
          </Btn>
          <Btn variant={isDanger ? "danger" : "primary"} onClick={() => close(true)}>
            {req.confirmLabel ?? "Подтвердить"}
          </Btn>
        </div>
      </div>
    </div>
  );
}
