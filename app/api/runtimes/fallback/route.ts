import { z } from "zod";
import { apiError } from "@/lib/api";
import { runtimeIds } from "@/lib/runtime-config";
import {
  getRuntimeFallbackOrder,
  serializeRuntimeFallbackOrder,
} from "@/lib/runtime-fallback";
import { setSetting } from "@/lib/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  order: z.array(z.enum(runtimeIds)).max(runtimeIds.length),
});

export async function GET() {
  return Response.json({ data: { order: getRuntimeFallbackOrder() } });
}

export async function PUT(request: Request) {
  try {
    const { order } = schema.parse(await request.json());
    setSetting("runtime_fallback_order", serializeRuntimeFallbackOrder(order));
    return Response.json({ data: { order: getRuntimeFallbackOrder() } });
  } catch (error) {
    return apiError(error);
  }
}
