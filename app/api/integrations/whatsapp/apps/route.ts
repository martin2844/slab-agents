import { createApp } from "@/lib/whatsapp-api/create-app";
import { apiError } from "@/lib/api";
import {
  appSchema,
  listApps,
  revokeApp,
} from "@/lib/repositories/whatsapp-api-repository";
import { z } from "zod";
const headers = { "Cache-Control": "no-store" };
export async function GET() {
  try {
    return Response.json({ data: listApps() }, { headers });
  } catch (e) {
    return apiError(e);
  }
}
export async function POST(request: Request) {
  try {
    const input = appSchema.parse(await request.json());
    return Response.json(
      { data: await createApp(input) },
      { status: 201, headers },
    );
  } catch (e) {
    return apiError(e);
  }
}
export async function DELETE(request: Request) {
  try {
    const { id } = z.object({ id: z.uuid() }).parse(await request.json());
    revokeApp(id);
    return Response.json({ data: true }, { headers });
  } catch (e) {
    return apiError(e);
  }
}
