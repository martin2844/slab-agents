import { whatsappReferenceImageRepository } from "@/lib/repositories/whatsapp-reference-image-repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = RouteContext<"/api/whatsapp/reference-images/[imageId]/file">;

export async function GET(_request: Request, ctx: Context) {
  const { imageId } = await ctx.params;
  const file = whatsappReferenceImageRepository.file(imageId);
  if (!file) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(file.data), {
    headers: {
      "Content-Type": file.mimetype,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
}
