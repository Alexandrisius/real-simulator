// Инспектор запросов к модели: показывает KV-кэш %, токены, стоимость USD,
// размышления думающих моделей (DeepSeek / OpenRouter reasoning) и читаемый
// вид диалога (messages) с переключением на Raw JSON.

"use client";

import { useState } from "react";
import { Brain, Code2, Terminal, X, Zap } from "lucide-react";
import { Badge } from "@/components/ui";
import type { ApiLog } from "@/lib/types";

interface ParsedReq {
  model?: string;
  messages?: {
    role: string;
    content: unknown;
    tool_calls?: { id: string; function: { name: string; arguments: string } }[];
    name?: string;
  }[];
  tools?: { name: string }[];
}

/** Извлечь текст размышлений модели из сырого JSON ответа. */
function extractReasoning(responseJson: string | null): string | null {
  if (!responseJson) return null;
  try {
    const data = JSON.parse(responseJson) as {
      choices?: { message?: { reasoning?: string; reasoning_content?: string } }[];
    };
    const msg = data.choices?.[0]?.message;
    const text = msg?.reasoning || msg?.reasoning_content || "";
    return text.trim() || null;
  } catch {
    return null;
  }
}

/** Извлечь плоский текст из content (строка или массив OpenRouter content parts). */
function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
      .filter(Boolean)
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

export function ApiInspectorDrawer({
  characterName,
  turn,
  logs,
  onClose,
}: {
  characterName: string;
  turn: number;
  logs: ApiLog[] | null;
  onClose: () => void;
}) {
  const [rawMode, setRawMode] = useState(false);

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs" onClick={onClose}>
      <div
        className="flex h-full w-[640px] max-w-[94vw] flex-col border-l border-line bg-panel shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
          <Terminal className="h-4 w-4 text-accent" />
          <span className="text-sm font-medium">
            Инспектор хода: {characterName}, ход {turn}
          </span>
          <button
            type="button"
            onClick={() => setRawMode((v) => !v)}
            className={`ml-auto inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] transition-colors ${
              rawMode
                ? "border-accent/50 bg-accent/15 text-accent"
                : "border-line bg-panel-2/60 text-muted hover:text-fg"
            }`}
          >
            <Code2 className="h-3.5 w-3.5" />
            {rawMode ? "Raw JSON" : "Читаемый вид"}
          </button>
          <button className="text-muted hover:text-fg" onClick={onClose} title="Закрыть">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {!logs && <p className="text-xs text-muted">Загрузка логов…</p>}
          {logs && logs.length === 0 && (
            <p className="text-xs text-muted">Для этого хода логов API нет (возможно, это ручной ход).</p>
          )}

          {logs?.map((log) => {
            const cachePct =
              log.promptTokens && log.promptTokens > 0 && log.cachedTokens != null
                ? Math.round((log.cachedTokens / log.promptTokens) * 100)
                : null;
            const reasoning = extractReasoning(log.responseJson);
            let parsedReq: ParsedReq | null = null;
            try {
              parsedReq = JSON.parse(log.requestJson) as ParsedReq;
            } catch {
              parsedReq = null;
            }

            return (
              <div key={log.id} className="mb-4 overflow-hidden rounded-xl border border-line bg-panel-2/30">
                {/* Заголовок и телеметрия вызова */}
                <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-panel/80 px-3 py-2 text-xs">
                  <Badge color="accent">итерация {log.iteration + 1}</Badge>
                  <span className="font-mono text-[11px] text-muted">{log.model}</span>
                  {log.latencyMs != null && <Badge>{(log.latencyMs / 1000).toFixed(2)} с</Badge>}
                  {log.promptTokens != null && (
                    <Badge>вход: {log.promptTokens.toLocaleString("ru-RU")}</Badge>
                  )}
                  {cachePct != null && (
                    <Badge color={cachePct >= 50 ? "ok" : cachePct > 0 ? "warn" : "muted"}>
                      <Zap className="h-3 w-3" /> кэш: {cachePct}% ({(log.cachedTokens ?? 0).toLocaleString("ru-RU")})
                    </Badge>
                  )}
                  {log.reasoningTokens != null && log.reasoningTokens > 0 && (
                    <Badge color="accent">
                      <Brain className="h-3 w-3" /> размышления: {log.reasoningTokens}
                    </Badge>
                  )}
                  {log.costUsd != null && log.costUsd > 0 && (
                    <Badge color="ok">${log.costUsd.toFixed(5)}</Badge>
                  )}
                  {log.error && <Badge color="err">ошибка</Badge>}
                </div>

                {log.error && (
                  <p className="border-b border-err/20 bg-err/10 px-3 py-2 text-xs text-err">
                    {log.error}
                  </p>
                )}

                {/* Размышления думающей модели (DeepSeek / OpenRouter / GLM) */}
                {reasoning && (
                  <details className="border-b border-line/70 bg-accent/5 px-3 py-2" open>
                    <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-accent">
                      <Brain className="h-3.5 w-3.5" /> Размышления модели ({reasoning.length} симв.)
                    </summary>
                    <div className="mt-2 max-h-60 overflow-y-auto whitespace-pre-wrap rounded-lg border border-accent/20 bg-black/30 p-2.5 text-xs leading-relaxed text-fg/85">
                      {reasoning}
                    </div>
                  </details>
                )}

                {rawMode || !parsedReq?.messages ? (
                  <>
                    <details className="px-3 py-2" open>
                      <summary className="cursor-pointer text-xs text-muted">
                        запрос (messages + tools)
                      </summary>
                      <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-black/40 p-2 font-mono text-[10px] leading-relaxed text-muted">
                        {(() => {
                          try {
                            return JSON.stringify(JSON.parse(log.requestJson), null, 2);
                          } catch {
                            return log.requestJson;
                          }
                        })()}
                      </pre>
                    </details>
                    {log.responseJson && (
                      <details className="px-3 py-2">
                        <summary className="cursor-pointer text-xs text-muted">ответ модели (raw)</summary>
                        <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-black/40 p-2 font-mono text-[10px] leading-relaxed text-muted">
                          {(() => {
                            try {
                              return JSON.stringify(JSON.parse(log.responseJson), null, 2);
                            } catch {
                              return log.responseJson;
                            }
                          })()}
                        </pre>
                      </details>
                    )}
                  </>
                ) : (
                  <div className="space-y-2 p-3">
                    <details>
                      <summary className="cursor-pointer text-xs text-muted hover:text-fg">
                        Контекст: {parsedReq.messages.length} сообщений, {parsedReq.tools?.length ?? 0} инструментов
                      </summary>
                      <div className="mt-2 space-y-2">
                        {parsedReq.messages.map((m, i) => {
                          const roleCls =
                            m.role === "system"
                              ? "border-accent/30 bg-accent/5"
                              : m.role === "assistant"
                                ? "border-ok/30 bg-ok/5"
                                : m.role === "tool"
                                  ? "border-warn/30 bg-warn/5"
                                  : "border-line bg-black/25";
                          return (
                            <div key={i} className={`rounded-lg border p-2 text-[11px] ${roleCls}`}>
                              <div className="mb-1 flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase text-muted">
                                <span>{m.role}</span>
                                {m.name && <span className="text-accent">({m.name})</span>}
                                {i === 0 && <span className="text-ok">· кэшируемый system</span>}
                                {i === parsedReq!.messages!.length - 1 && (
                                  <span className="text-warn">· живой HUD хода</span>
                                )}
                              </div>
                              {contentToText(m.content) && (
                                <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap font-sans text-[11px] leading-relaxed text-fg/85">
                                  {contentToText(m.content)}
                                </pre>
                              )}
                              {m.tool_calls && m.tool_calls.length > 0 && (
                                <div className="mt-1 space-y-1">
                                  {m.tool_calls.map((tc, j) => (
                                    <div key={j} className="rounded bg-black/35 px-2 py-1 font-mono text-[10px] text-accent">
                                      {tc.function.name}({tc.function.arguments})
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
