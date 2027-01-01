// Общение персонажей: сказать/шепнуть/написать можно ТОЛЬКО тулами. Свободный текст
// модели — внутренний монолог («мысли»): его видит только Архитектор, другие
// персонажи мысли не слышат (buildMessages чужую речь не реконструирует).
// - say — фраза вслух: слышат ВСЕ в сцене (параметр to лишь указывает, к кому обращение);
// - whisper — шёпот на ухо / наедине: слышит ТОЛЬКО адресат;
// - text_message — сообщение в переписке (телефон/чат): видит ТОЛЬКО получатель.

import type { Audience, Character, ToolSpec } from "./types";
import { SAY_TOOL_NAME, TEXT_TOOL_NAME, WHISPER_TOOL_NAME } from "./types";
import { resolveTargetByName } from "./tools";

/** Спецификация виртуального инструмента say (речь вслух, слышат все). */
export const SAY_SPEC: ToolSpec = {
  name: SAY_TOOL_NAME,
  description:
    "Сказать фразу вслух — её услышат ВСЕ присутствующие в сцене. " +
    "Параметр to (необязательный) лишь указывает, к кому ты обращаешься (окружающие всё равно слышат). " +
    "Для тайных слов одному человеку используй whisper (шёпот) или text_message (телефон). " +
    "Обычный текст без тула — твои мысли, их никто не слышит.",
  parameters: {
    type: "object",
    properties: {
      phrase: { type: "string", description: "Что сказать вслух (живо, по-человечески)" },
      to: {
        type: "string",
        description: "К кому именно ты обращаешься (необязательно; слышат всё равно все в комнате)",
      },
    },
    required: ["phrase"],
  },
};

/** Спецификация виртуального инструмента whisper (шёпот на ухо, слышит только адресат). */
export const WHISPER_SPEC: ToolSpec = {
  name: WHISPER_TOOL_NAME,
  description:
    "Шепнуть на ухо или сказать наедине вполголоса одному персонажу — услышит ТОЛЬКО адресат, " +
    "остальные участники в сцене этого не услышат. Отлично подходит для тайн, флирта на грани, сговора и интриг.",
  parameters: {
    type: "object",
    properties: {
      to: { type: "string", description: "Имя персонажа, которому шепчешь" },
      phrase: { type: "string", description: "Что шепнуть (коротко и интимно/тайно)" },
    },
    required: ["to", "phrase"],
  },
};

/** Спецификация виртуального инструмента text_message (личное сообщение в телефоне). */
export const TEXT_SPEC: ToolSpec = {
  name: TEXT_TOOL_NAME,
  description:
    "Написать сообщение в переписку (телефон/мессенджер) — увидит только получатель. " +
    "Для общения на расстоянии: сайт знакомств, тайная переписка в телефоне прямо на вечеринке.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "Текст сообщения (коротко)" },
      to: { type: "string", description: "Имя получателя" },
    },
    required: ["text", "to"],
  },
};

export interface ChatResult {
  ok: boolean;
  result: string;
  observation: string;
  audience: Audience;
  /** Идентификатор разрешённого адресата (для логов, UI и комбо-фильтров) */
  targetId?: number;
}

/**
 * say: фраза вслух. Аудитория ВСЕГДА "all" — все в сцене слышат сказанное вслух,
 * даже если указано обращение к конкретному участнику (to).
 */
export function executeSay(input: {
  actor: Character;
  participants: Character[];
  args: Record<string, unknown>;
}): ChatResult {
  const { actor, participants, args } = input;
  const phrase = typeof args.phrase === "string" ? args.phrase.trim() : "";
  if (!phrase) {
    return {
      ok: false,
      result: "Пустая фраза: заполни параметр phrase — что именно сказать.",
      observation: "",
      audience: "none",
    };
  }
  const toRaw = args.to;
  if (toRaw !== undefined && String(toRaw).trim() !== "") {
    const target = resolveTargetByName(participants, toRaw);
    if (!target) {
      const names = participants.map((c) => c.name).join(", ");
      return {
        ok: false,
        result: `Адресат «${String(toRaw)}» не найден среди участников. Доступны: ${names}`,
        observation: "",
        audience: "none",
      };
    }
    return {
      ok: true,
      result: `Ты сказал(а) вслух (обращаясь к ${target.name}): «${phrase}».`,
      observation: `${actor.name} (обращаясь к ${target.name}): «${phrase}»`,
      audience: "all",
      targetId: target.id,
    };
  }
  return {
    ok: true,
    result: `Ты сказал(а) вслух: «${phrase}».`,
    observation: `${actor.name}: «${phrase}»`,
    audience: "all",
  };
}

/**
 * whisper: шёпот на ухо / слова наедине. Слышит ТОЛЬКО адресат (audience: [target.id]).
 */
export function executeWhisper(input: {
  actor: Character;
  participants: Character[];
  args: Record<string, unknown>;
}): ChatResult {
  const { actor, participants, args } = input;
  const phrase = typeof args.phrase === "string" ? args.phrase.trim() : "";
  if (!phrase) {
    return {
      ok: false,
      result: "Пустая фраза: заполни параметр phrase — что именно шепнуть.",
      observation: "",
      audience: "none",
    };
  }
  const target = resolveTargetByName(participants, args.to);
  if (!target) {
    const names = participants.map((c) => c.name).join(", ");
    return {
      ok: false,
      result: `Адресат «${String(args.to ?? "")}» не найден среди участников. Доступны: ${names}`,
      observation: "",
      audience: "none",
    };
  }
  if (target.id === actor.id) {
    return {
      ok: false,
      result: "Нельзя шептать самому себе — выбери другого участника.",
      observation: "",
      audience: "none",
    };
  }
  return {
    ok: true,
    result: `Ты шепнул(а) ${target.name} на ухо: «${phrase}». Остальные этого не слышали.`,
    observation: `🤫 ${actor.name} шепчет тебе на ухо: «${phrase}»`,
    audience: [target.id],
    targetId: target.id,
  };
}

/** text_message: сообщение в переписке, видит только получатель. */
export function executeTextMessage(input: {
  actor: Character;
  participants: Character[];
  args: Record<string, unknown>;
}): ChatResult {
  const { actor, participants, args } = input;
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const target = resolveTargetByName(participants, args.to);
  if (!text) {
    return {
      ok: false,
      result: "Пустое сообщение: заполни параметр text.",
      observation: "",
      audience: "none",
    };
  }
  if (!target) {
    const names = participants.map((c) => c.name).join(", ");
    return {
      ok: false,
      result: `Получатель «${String(args.to ?? "")}» не найден среди участников. Доступны: ${names}`,
      observation: "",
      audience: "none",
    };
  }
  return {
    ok: true,
    result: `Сообщение доставлено ${target.name}. Ответа пока нет: ${target.name} ответит в СВОЙ ход — не выдумывай его реплику и не пиши несколько сообщений подряд.`,
    observation: `📱 ${actor.name}: «${text}»`,
    audience: [target.id],
    targetId: target.id,
  };
}
