import { apiError, badRequest } from "@/lib/api";
import {
  authenticate,
  messageSchema,
  queueMessage,
} from "@/lib/repositories/whatsapp-api-repository";
export async function POST(request: Request) {
  try {
    const app = authenticate(request);
    const len = Number(request.headers.get("content-length"));
    if (!len || len > 24000)
      throw badRequest("Supply Content-Length up to 24000 bytes.");
    const parsed = messageSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) throw badRequest("Invalid text message.");
    return Response.json(
      queueMessage(
        app,
        request.headers.get("idempotency-key") ?? "",
        parsed.data,
      ),
      { status: 202, headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    return apiError(e);
  }
}
