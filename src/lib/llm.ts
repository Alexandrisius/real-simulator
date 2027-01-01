// Единый клиент для OpenAI-совместимых API: LM Studio, OpenRouter,
// любой другой endpoint. Плюс встроенный mock-провайдер, чтобы тестировать
// движок и UI без запущенной модели.

import type { ChatMessage, Provider, ToolSpec } from "./types";
import { getSetting } from "@/db/queries";

/** Ключ настройки «Корпоративный режим» (отключение проверки SSL). */
const INSECURE_TLS_KEY = "network.insecureTls";

/**
 * Корпоративные сети с SSL-инспекцией (DLP, прокси) подменяют сертификаты —
 * внешние вызовы падают с «self-signed certificate in certificate chain»
 * (NODE_USE_SYSTEM_CA выручает не всегда). Настройка читается перед каждым
 * исходящим вызовом, так что тумблер в UI работает без перезапуска: Node
 * проверяет NODE_TLS_REJECT_UNAUTHORIZED при каждом новом TLS-соединении.
 * Влияет на весь процесс, но наружу приложение ходит только сюда.
 */
function applyTlsMode(): void {
  const off = getSetting(INSECURE_TLS_KEY) === "1";
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = off ? "0" : "1";
}

export interface CompletionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
  /** Нормализованное число кэшированных входных токенов (из любого формата провайдера) */
  cachedTokens: number;
  /** Нормализованное число токенов размышлений */
  reasoningTokens: number;
  /** Нормализованная стоимость вызова в USD (0 если не пришла) */
  costUsd: number;
}

export interface CompletionResult {
  message: {
    role: "assistant";
    content: string | null;
    /** Текст внутренних размышлений думающей модели (DeepSeek / OpenRouter / GLM) */
    reasoning?: string | null;
    tool_calls?: {
      id: string;
      type: "function";
      function: { name: string; arguments: string };
    }[];
  };
  usage?: CompletionUsage;
  /** finish_reason провайдера: content_filter — цензура, length — обрыв по токенам */
  finishReason?: string | null;
  raw: unknown;
}

export interface MockContext {
  actor: string;
  others: string[];
  /** Имена доступных инструментов (для разнообразия поведения) */
  tools?: string[];
  /** Названия товаров магазина (для shop_buy) */
  shopItems?: string[];
}

/**
 * Тестовый хук mock-провайдера (e2e): сценарная очередь «настойчивого
 * агента». Каждый ход mock съедает следующий пункт (инструмент + аргументы,
 * опционально content — реплика в том же ответе, для проверки дедупликации).
 * Живёт на globalThis, потому что движок строит mockContext сам.
 */
const g = globalThis as unknown as {
  __simMockScript?: { name: string; args: Record<string, unknown>; content?: string }[];
};

export function setMockScript(
  script: { name: string; args: Record<string, unknown>; content?: string }[] | undefined
): void {
  g.__simMockScript = script;
}

export interface ChatOptions {
  provider: Provider;
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Контекст для mock-провайдера */
  mockContext?: MockContext;
  /**
   * Стабильный идентификатор «беседы» (у нас — персонаж). OpenCode Go/Zen
   * требуют заголовок x-opencode-session для маршрутизации и кэша промптов.
   */
  sessionId?: string;
  /**
   * Ключ привязки KV-кэша (prompt_cache_key для OpenRouter / OpenAI):
   * включает sticky-маршрутизацию на один апстрим-инстанс и даёт 90%+ cache hit rate.
   */
  cacheKey?: string;
  /**
   * Доп. поля в тело запроса (провайдер-специфичные переключатели).
   * Пример: thinking:{type:"disabled"} у GLM 5.x — без него думающая
   * модель может спалить весь max_tokens на reasoning_content.
   */
  extraBody?: Record<string, unknown>;
}

function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/**
 * Базовый endpoint провайдера. Для LM Studio, OpenRouter и OpenCode
 * автоматически дописываем /v1, если пользователь забыл (частая опечатка).
 */
function endpointUrl(p: Provider): string {
  let base = normalizeBase(p.baseUrl);
  if (
    (p.kind === "lmstudio" || p.kind === "openrouter" || p.kind === "opencode") &&
    !/\/v\d+$/.test(base)
  ) {
    base += "/v1";
  }
  return base;
}

function authHeaders(p: Provider, sessionId?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (p.apiKey) h["Authorization"] = `Bearer ${p.apiKey}`;
  if (p.kind === "openrouter") {
    h["X-Title"] = "Real Simulator";
    h["HTTP-Referer"] = "http://localhost:3999";
  }
  // OpenCode Go/Zen: без стабильного x-opencode-session запросы отклоняются
  // (сентябрь 2026). Фолбэк-идентификатор лучше, чем ничего.
  if (p.kind === "opencode") {
    h["x-opencode-session"] = sessionId ?? "real-simulator";
  }
  return h;
}

/** Список моделей провайдера (GET /v1/models). */
export async function fetchProviderModels(p: Provider, timeoutMs = 15000): Promise<string[]> {
  if (p.kind === "mock") return ["mock-actor", "mock-chatty"];
  applyTlsMode();
  const res = await fetch(`${endpointUrl(p)}/models`, {
    headers: authHeaders(p),
    signal: AbortSignal.timeout(timeoutMs),
  });  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  const data = JSON.parse(text) as { data?: { id?: string }[] };
  return (data.data ?? [])
    .map((m) => m.id)
    .filter((id): id is string => Boolean(id));
}

/** Проверка соединения с провайдером. */
export async function testProvider(p: Provider): Promise<{ ok: boolean; models: number; error?: string }> {
  try {
    const models = await fetchProviderModels(p);
    return { ok: true, models: models.length };
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    const cause = (err.cause as { code?: string } | undefined)?.code;
    return { ok: false, models: 0, error: `${err.message}${cause ? ` (${cause})` : ""}` };
  }
}

/**
 * Подготовка массива сообщений для OpenRouter с точками кэширования (cache_control):
 * помечаем system-промпт и последнее стабильное сообщение истории (перед финальным HUD
 * текущего хода) как ephemeral-чекпойнты. На DeepSeek/OpenAI/Claude/Gemini через OpenRouter
 * это активирует чтение префикса из KV-кэша без искажения текста.
 */
function prepareMessagesForProvider(
  messages: ChatMessage[],
  kind: Provider["kind"]
): unknown[] {
  if (kind !== "openrouter") return messages;
  // Индекс последнего стабильного сообщения до финального эфемерного user-HUD хода
  const stableTailIdx = messages.length >= 3 ? messages.length - 2 : -1;
  return messages.map((m, idx) => {
    const shouldMark =
      (idx === 0 && m.role === "system" && typeof m.content === "string" && m.content.length > 0) ||
      (idx === stableTailIdx &&
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" &&
        m.content.length > 0 &&
        !m.tool_calls?.length);
    if (!shouldMark) return m;
    return {
      ...m,
      content: [
        {
          type: "text",
          text: m.content as string,
          cache_control: { type: "ephemeral" },
        },
      ],
    };
  });
}

/** Извлечь нормализованную статистику токенов, кэша и стоимости из сырого usage. */
function normalizeUsage(
  raw: Record<string, unknown> | undefined
): CompletionUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const ptd = raw.prompt_tokens_details as
    | { cached_tokens?: number; cache_write_tokens?: number }
    | undefined;
  const ctd = raw.completion_tokens_details as { reasoning_tokens?: number } | undefined;
  const cachedTokens = Number(
    ptd?.cached_tokens ?? (raw as { prompt_cache_hit_tokens?: number }).prompt_cache_hit_tokens ?? 0
  );
  const reasoningTokens = Number(ctd?.reasoning_tokens ?? 0);
  const costUsd = Number((raw as { cost?: number }).cost ?? 0);
  return {
    prompt_tokens: raw.prompt_tokens != null ? Number(raw.prompt_tokens) : undefined,
    completion_tokens: raw.completion_tokens != null ? Number(raw.completion_tokens) : undefined,
    total_tokens: raw.total_tokens != null ? Number(raw.total_tokens) : undefined,
    cost: Number.isFinite(costUsd) ? costUsd : undefined,
    prompt_tokens_details: ptd,
    completion_tokens_details: ctd,
    cachedTokens: Number.isFinite(cachedTokens) ? cachedTokens : 0,
    reasoningTokens: Number.isFinite(reasoningTokens) ? reasoningTokens : 0,
    costUsd: Number.isFinite(costUsd) ? costUsd : 0,
  };
}

/** Основной вызов: chat/completions с native function calling, reasoning и prompt caching. */
export async function chatCompletion(opts: ChatOptions): Promise<CompletionResult> {
  if (opts.provider.kind === "mock") {
    return mockCompletion(opts);
  }
  applyTlsMode();

  const buildBody = (effortOverride?: "high"): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      model: opts.model,
      messages: prepareMessagesForProvider(opts.messages, opts.provider.kind),
      temperature: opts.temperature ?? 0.8,
      max_tokens: opts.maxTokens ?? 4096,
      ...(opts.extraBody ?? {}),
    };
    // Режим размышлений:
    // - OpenRouter использует унифицированный объект reasoning ({ effort / enabled }).
    //   Для max пробуем xhigh (поддерживается DeepSeek V4.1 и др.), с мягким откатом на high.
    // - GLM / Z.AI / OpenCode используют thinking: { type: "enabled" | "disabled" }.
    if (opts.provider.kind === "openrouter") {
      if (opts.provider.thinkingMode === "off") {
        body.reasoning = { enabled: false };
      } else if (opts.provider.thinkingMode === "max") {
        body.reasoning = { effort: effortOverride ?? "xhigh" };
      }
      // Sticky-ключ кэша удерживает один апстрим-инстанс на OpenRouter -> 90%+ cache hit rate
      if (opts.cacheKey) {
        body.prompt_cache_key = opts.cacheKey;
      }
    } else {
      if (opts.provider.thinkingMode === "off") body.thinking = { type: "disabled" };
      else if (opts.provider.thinkingMode === "max") body.thinking = { type: "enabled" };
    }
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      body.tool_choice = "auto";
    }
    return body;
  };

  const doFetch = async (body: Record<string, unknown>) =>
    fetch(`${endpointUrl(opts.provider)}/chat/completions`, {
      method: "POST",
      headers: authHeaders(opts.provider, opts.sessionId),
      body: JSON.stringify(body),
      signal: opts.signal,
    });

  let res = await doFetch(buildBody());
  let text = await res.text();
  // Если конкретная модель на OpenRouter не знает effort="xhigh" — мягкий откат на effort="high"
  if (
    !res.ok &&
    res.status === 400 &&
    opts.provider.kind === "openrouter" &&
    opts.provider.thinkingMode === "max" &&
    /xhigh|reasoning|effort/i.test(text)
  ) {
    res = await doFetch(buildBody("high"));
    text = await res.text();
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  let data: {
    error?: unknown;
    choices?: {
      message?: CompletionResult["message"] & { reasoning_content?: string | null };
      finish_reason?: string | null;
    }[];
    usage?: Record<string, unknown>;
  };
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Провайдер вернул не-JSON ответ: ${text.slice(0, 200)}`);
  }
  if (data.error) {
    const msg =
      typeof data.error === "string"
        ? data.error
        : (data.error as { message?: string })?.message ?? JSON.stringify(data.error);
    throw new Error(`Ошибка API: ${msg}`);
  }
  const rawMsg = data.choices?.[0]?.message;
  if (!rawMsg) throw new Error("Пустой ответ модели (нет choices[0].message)");
  // Унифицируем поле размышлений: OpenRouter отдаёт reasoning, DeepSeek/GLM напрямую — reasoning_content
  const reasoning =
    typeof rawMsg.reasoning === "string" && rawMsg.reasoning.trim()
      ? rawMsg.reasoning.trim()
      : typeof rawMsg.reasoning_content === "string" && rawMsg.reasoning_content.trim()
        ? rawMsg.reasoning_content.trim()
        : null;
  const message: CompletionResult["message"] = {
    role: "assistant",
    content: rawMsg.content ?? null,
    reasoning,
    tool_calls: rawMsg.tool_calls,
  };
  return {
    message,
    usage: normalizeUsage(data.usage),
    finishReason: data.choices?.[0]?.finish_reason ?? null,
    raw: data,
  };
}

// ---------- Mock-провайдер ----------
// Детерминированное поведение: первый ход — tool call (send_message),
// после результата инструмента — реплика, дальше — только реплики.

function mockCompletion(opts: ChatOptions): CompletionResult {
  const actor = opts.mockContext?.actor ?? "Агент";
  const others = opts.mockContext?.others ?? [];
  const toolNames = opts.mockContext?.tools ?? [];
  const shopItems = opts.mockContext?.shopItems ?? [];
  const msgs = opts.messages;

  // Движок после tool-результатов вставляет user-ремарку анти-галлюцинации
  // («другие не отвечали…») — для мока это продолжение того же tool-обмена.
  const lastMsg = msgs[msgs.length - 1];
  const lastIsToolResult =
    lastMsg?.role === "tool" ||
    (lastMsg?.role === "user" &&
      typeof lastMsg.content === "string" &&
      lastMsg.content.startsWith("(") &&
      msgs[msgs.length - 2]?.role === "tool");
  const actCount = msgs.filter((m) => m.role === "assistant" && m.tool_calls?.length).length;
  // Номер хода из финальной подсказки "(Ход N. …)" и что уже делали в диалоге
  const lastContent = typeof msgs[msgs.length - 1]?.content === "string" ? (msgs[msgs.length - 1].content as string) : "";
  const turnNo = Number(lastContent.match(/Ход (\d+)/)?.[1] ?? 0);
  const calledTools = msgs
    .filter((m) => m.role === "assistant" && m.tool_calls?.length)
    .flatMap((m) => m.tool_calls!.map((tc) => tc.function.name));
  const didBrowse = calledTools.includes("shop_browse");
  const didBuy = calledTools.includes("shop_buy");

  if (lastIsToolResult) {
    return {
      message: { role: "assistant", content: `${actor}: принято, получила сообщение!` },
      raw: { mock: true },
    };
  }
  // Сценарная очередь (тестовый хук): следующий пункт играет первым.
  // name="" — шаг-«отказ»: только content, без tool-вызова (имитация цензуры).
  if (g.__simMockScript && g.__simMockScript.length > 0) {
    const step = g.__simMockScript.shift()!;
    if (!step.name) {
      return {
        message: { role: "assistant", content: step.content ?? "" },
        raw: { mock: true },
      };
    }
    return {
      message: {
        role: "assistant",
        content: step.content ?? null,
        tool_calls: [
          {
            id: `mock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
            type: "function",
            function: { name: step.name, arguments: JSON.stringify(step.args ?? {}) },
          },
        ],
      },
      raw: { mock: true },
    };
  }
  if (actCount === 0 && others.length > 0 && toolNames.includes("send_message")) {
    const target = others[0];
    return {
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `mock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
            type: "function",
            function: {
              name: "send_message",
              arguments: JSON.stringify({ to: target, text: "Привет! Как дела?" }),
            },
          },
        ],
      },
      raw: { mock: true },
    };
  }
  if (actCount === 1 && toolNames.includes("do_activity")) {
    return {
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `mock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
            type: "function",
            function: {
              name: "do_activity",
              arguments: JSON.stringify({ activity: "сделала себе кофе" }),
            },
          },
        ],
      },
      raw: { mock: true },
    };
  }
  // Третье действие — заявка на новый инструмент (когда сцене это разрешено)
  if (actCount === 2 && toolNames.includes("request_tool")) {
    return {
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `mock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
            type: "function",
            function: {
              name: "request_tool",
              arguments: JSON.stringify({
                name: "kiss",
                title: "Поцелуй",
                description: "Поцеловать персонажа. Только по обоюдному желанию.",
                parameters: {
                  type: "object",
                  properties: { who: { type: "string", description: "Имя персонажа" } },
                  required: ["who"],
                },
                audience: "target",
                target_param: "who",
                observation_template: "{name} нежно целует {who}",
                effects: [{ target: "tool_target", key: "mood", op: "add", value: 1 }],
                cost: 0,
                reason: "хочу выразить чувства, а такого инструмента нет",
              }),
            },
          },
        ],
      },
      raw: { mock: true },
    };
  }
  // Магазин: на 7-м ходу посмотреть витрину, на 9-м — купить (по одному разу)
  if (toolNames.includes("shop_browse") && !didBrowse && turnNo >= 7) {
    return {
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `mock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
            type: "function",
            function: { name: "shop_browse", arguments: "{}" },
          },
        ],
      },
      raw: { mock: true },
    };
  }
  if (
    toolNames.includes("shop_buy") &&
    didBrowse &&
    !didBuy &&
    shopItems.length > 0 &&
    turnNo >= 9
  ) {
    const args: Record<string, string> = { item: shopItems[0] };
    if (others.length > 0) args.for = others[0];
    return {
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `mock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
            type: "function",
            function: { name: "shop_buy", arguments: JSON.stringify(args) },
          },
        ],
      },
      raw: { mock: true },
    };
  }
  return {
    message: { role: "assistant", content: `${actor}: продолжаю разговор, интересно, что дальше.` },
    raw: { mock: true },
  };
}
