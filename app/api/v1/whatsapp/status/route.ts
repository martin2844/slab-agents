import { apiError } from "@/lib/api";
import { authenticate } from "@/lib/repositories/whatsapp-api-repository";
import { getWhatsAppSession } from "@/lib/integrations/whatsapp";
export async function GET(request: Request) {
  try {
    const app = authenticate(request);
    const session = await getWhatsAppSession();
    return Response.json(
      {
        connected:
          session?.status === "WORKING" && session.me?.id === app.account,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    return apiError(e);
  }
}
