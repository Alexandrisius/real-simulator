// API пресетов готовых миров: GET — каталог пресетов (без спойлеров),
// POST — развернуть выбранный пресет в БД с указанным провайдером, моделью и режимом игрока.

import { NextResponse } from "next/server";
import { z } from "zod";
import { installWorldPreset, WORLD_PRESETS } from "@/lib/presets";
import { jsonError, parseBody } from "@/lib/api";

const installSchema = z.object({
  presetId: z.string().min(1),
  providerId: z.number().int().positive().nullable().optional(),
  model: z.string().optional(),
  humanPlays: z.boolean().optional().default(true),
  replaceWorld: z.boolean().optional().default(true),
});

/** GET /api/presets — список встроенных готовых миров. */
export async function GET() {
  return NextResponse.json(WORLD_PRESETS);
}

/** POST /api/presets — развернуть пресет в базе данных. */
export async function POST(req: Request) {
  try {
    const data = await parseBody(req, installSchema);
    const result = installWorldPreset(data);
    return NextResponse.json(result, { status: 201 });
  } catch (e) {
    return jsonError(e);
  }
}
