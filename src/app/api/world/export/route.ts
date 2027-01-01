// Экспорт и импорт мира в переносимый JSON-формат (без API-ключей провайдеров!).
// Позволяет сохранять собственные игровые кампании, делиться ими и переносить между ПК.

import { NextResponse } from "next/server";
import {
  chemistryMatrix,
  getSceneGoals,
  getSceneParticipants,
  getSceneSchemas,
  listAttributes,
  listCharacterGarments,
  listCharacters,
  listClothingSlots,
  listCombos,
  listFlows,
  listGarments,
  listPlaces,
  listProducts,
  listScenes,
  listSkills,
  listTools,
  listValidationSchemas,
  relationsMatrix,
} from "@/db/queries";
import { jsonError } from "@/lib/api";

/** GET /api/world/export — скачать полный JSON-снимок текущего мира без секретов/ключей. */
export async function GET() {
  try {
    const characters = listCharacters().map((c) => ({
      id: c.id,
      name: c.name,
      emoji: c.emoji,
      persona: c.persona,
      model: c.model,
      temperature: c.temperature,
      maxTokens: c.maxTokens,
      toolIds: c.toolIds,
      state: c.state,
      isHuman: c.isHuman,
      income: c.income,
      boundaries: c.boundaries,
      garmentIds: listCharacterGarments(c.id).map((g) => g.id),
    }));
    const scenes = listScenes().map((s) => ({
      id: s.id,
      name: s.name,
      setting: s.setting,
      config: s.config,
      participantIds: getSceneParticipants(s.id),
      goals: getSceneGoals(s.id),
      schemas: getSceneSchemas(s.id),
    }));
    const snapshot = {
      format: "real-simulator-world-v1",
      exportedAt: new Date().toISOString(),
      places: listPlaces(),
      clothingSlots: listClothingSlots(),
      attributes: listAttributes(),
      skills: listSkills(),
      garments: listGarments(),
      products: listProducts(),
      tools: listTools(),
      characters,
      relations: relationsMatrix(),
      chemistry: chemistryMatrix(),
      combos: listCombos(),
      validationSchemas: listValidationSchemas(),
      scenes,
      flows: listFlows(),
    };
    return new NextResponse(JSON.stringify(snapshot, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="real-simulator-world.json"`,
      },
    });
  } catch (e) {
    return jsonError(e);
  }
}
