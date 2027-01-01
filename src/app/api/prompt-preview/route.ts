import { NextResponse } from "next/server";
import {
  getCharacter,
  getScene,
  getSceneGoals,
  getSceneLeftIds,
  getSceneParticipants,
  knowledgeOf,
  listAttributes,
  listCharacterGarments,
  listClothingSlots,
  listGarments,
  listProducts,
  listRelationsOf,
  listTools,
} from "@/db/queries";
import { hasHiddenAttributes } from "@/lib/knowledge";
import { buildSystemPrompt, buildTurnHud } from "@/lib/prompt";
import { ApiError, jsonError, parseBody } from "@/lib/api";
import { z } from "zod";

const schema = z.object({
  characterId: z.number().int().positive(),
  sceneId: z.number().int().positive(),
});

/** POST — готовый системный промпт (статичный кэшируемый префикс) + динамический HUD хода. */
export async function POST(req: Request) {
  try {
    const data = await parseBody(req, schema);
    const character = getCharacter(data.characterId);
    if (!character) throw new ApiError(404, "Персонаж не найден");
    const scene = getScene(data.sceneId);
    if (!scene) throw new ApiError(404, "Сцена не найдена");
    const participants = getSceneParticipants(data.sceneId)
      .map((id) => getCharacter(id))
      .filter((c): c is NonNullable<typeof c> => c !== null);
    const allTools = listTools();
    const tools = character.toolIds
      .map((id) => allTools.find((t) => t.id === id))
      .filter((t): t is NonNullable<typeof t> => t !== null);
    const sceneHasConsent = participants.some((p) =>
      p.toolIds.some((tid) => allTools.find((t) => t.id === tid)?.requiresConsent)
    );
    const goals = getSceneGoals(data.sceneId);
    const nameOf = (id: number) => participants.find((p) => p.id === id)?.name ?? `#${id}`;
    const ctx = {
      character,
      scene,
      participants,
      events: [],
      turn: scene.cursor + 1,
      goal: goals[character.id] ?? null,
      hasPricedTools:
        tools.some((t) => t.cost > 0) || typeof character.state.money === "number",
      hasShop:
        listProducts().length > 0 || listGarments().some((g) => g.price > 0),
      attributeDefs: listAttributes(),
      relations: listRelationsOf(character.id).map((r) => ({ ...r, name: nameOf(r.toId) })),
      knowledge: knowledgeOf(character.id),
      hasHiddenAttributes: hasHiddenAttributes(),
      hasClothing: listClothingSlots().length > 0,
      hasConsentTools: sceneHasConsent,
      allowStops: scene.config.allowAgentStops !== false && participants.length > 1,
      leftIds: getSceneLeftIds(data.sceneId),
      ownedGarmentNames: listCharacterGarments(character.id).map((g) => g.name),
    };
    const systemPrompt = buildSystemPrompt(ctx);
    const turnHud = buildTurnHud(ctx);
    return NextResponse.json({
      prompt: `${systemPrompt}\n\n---\n[Динамический блок текущего хода — передаётся в конце messages, не ломая KV-кэш]\n\n${turnHud}`,
      systemPrompt,
      turnHud,
    });
  } catch (e) {
    return jsonError(e);
  }
}
