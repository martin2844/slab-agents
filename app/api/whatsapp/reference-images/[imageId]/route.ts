import { apiError } from "@/lib/api";
import {
  deleteWhatsAppReferenceImage,
  updateWhatsAppReferenceImage,
} from "@/lib/whatsapp-reference-images";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = RouteContext<"/api/whatsapp/reference-images/[imageId]">;

export async function PATCH(request: Request, ctx: Context) {
  try {
    const { imageId } = await ctx.params;
    return Response.json({
      data: updateWhatsAppReferenceImage(imageId, await request.json()),
    });
  } catch (error) {
    return apiError(error, "Could not update the image.");
  }
}

export async function DELETE(_request: Request, ctx: Context) {
  try {
    const { imageId } = await ctx.params;
    deleteWhatsAppReferenceImage(imageId);
    return Response.json({ data: { deleted: true } });
  } catch (error) {
    return apiError(error, "Could not delete the image.");
  }
}
