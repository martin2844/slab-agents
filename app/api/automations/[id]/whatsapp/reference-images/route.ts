import { apiError } from "@/lib/api";
import {
  createWhatsAppReferenceImage,
  listWhatsAppReferenceImages,
} from "@/lib/whatsapp-reference-images";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = RouteContext<"/api/automations/[id]/whatsapp/reference-images">;

export async function GET(_request: Request, ctx: Context) {
  try {
    const { id } = await ctx.params;
    return Response.json({ data: listWhatsAppReferenceImages(id) });
  } catch (error) {
    return apiError(error, "Could not load reference images.");
  }
}

export async function POST(request: Request, ctx: Context) {
  try {
    const { id } = await ctx.params;
    return Response.json(
      { data: createWhatsAppReferenceImage(id, await request.json()) },
      { status: 201 },
    );
  } catch (error) {
    return apiError(error, "Could not upload the image.");
  }
}
