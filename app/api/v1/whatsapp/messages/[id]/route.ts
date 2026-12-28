import { apiError } from "@/lib/api";
import { authenticate, getMessage } from "@/lib/repositories/whatsapp-api-repository";
export async function GET(
  request: Request,
  ctx: RouteContext<"/api/v1/whatsapp/messages/[id]">,
) {
  try {
    return Response.json(
      getMessage(authenticate(request), (await ctx.params).id),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    return apiError(e);
  }
}
