import { NextRequest, NextResponse } from "next/server";
import {
  AUTH_COOKIE_NAME,
  authenticationRequired,
  sameOriginRequest,
  validateSession,
} from "@/lib/auth/service";

const publicPaths = new Set([
  "/api/integrations/whatsapp/events",
  "/health",
  "/ready",
  "/login",
  "/api/auth/login",
  "/api/auth/status",
  "/api/sources/github/callback/manifest",
  "/api/sources/github/callback/install",
]);
const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

function internalMcpPath(pathname: string) {
  // Run-scoped MCP endpoints authenticate with a per-run bearer token instead of a session.
  return /^\/api\/integrations\/[^/]+\/mcp$/.test(pathname) || pathname === "/api/autonomy/mcp";
}

export async function proxy(request: NextRequest) {
  if (!authenticationRequired()) return NextResponse.next();

  const { pathname, search } = request.nextUrl;
  // The messaging API authenticates every call with a scoped application key.
  if (/^\/api\/v1\/whatsapp\/(status|messages(?:\/[a-f0-9-]+)?)$/.test(pathname)) return NextResponse.next();
  if (publicPaths.has(pathname) || internalMcpPath(pathname)) {
    return NextResponse.next();
  }

  const authenticated = validateSession(
    request.cookies.get(AUTH_COOKIE_NAME)?.value,
  );
  if (!authenticated) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        {
          error: {
            code: "AUTHENTICATION_REQUIRED",
            message: "Authentication is required.",
          },
        },
        { status: 401 },
      );
    }
    const login = new URL("/login", request.url);
    login.searchParams.set("next", `${pathname}${search}`);
    return NextResponse.redirect(login);
  }

  if (!safeMethods.has(request.method) && !sameOriginRequest(request)) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_ORIGIN",
          message: "Request origin is invalid.",
        },
      },
      { status: 403 },
    );
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
