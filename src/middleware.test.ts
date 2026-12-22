import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { middleware } from "@/middleware";

const API_DIR = join(__dirname, "app", "api");

// The only API routes that may answer without a login. Adding to this list
// is a decision to make that route public.
const PUBLIC_API = new Set([
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/refresh",
  "/api/snapshot", // checks its own API key
  "/api/snapshot/x", // checks its own API key
  "/api/system/health", // says only "ok" without a login
]);

/** Every API route in the app, with dynamic segments filled in. */
function apiRoutes(fill: string): string[] {
  return readdirSync(API_DIR, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith("route.ts"))
    .map((file) => relative(API_DIR, join(API_DIR, file, "..")))
    .map((dir) => `/api/${dir.split(sep).join("/")}`)
    .map((path) => path.replace(/\[[^\]]+\]/g, fill));
}

async function statusOf(path: string, cookie?: string): Promise<number> {
  const res = await middleware(
    new NextRequest(`https://camera.test${path}`, {
      headers: cookie ? { cookie } : {},
    }),
  );
  return res.status;
}

function token(expires: string): Promise<string> {
  return new SignJWT({ sub: "admin" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(expires)
    .sign(new TextEncoder().encode("development-secret-change-me"));
}

describe("login check", () => {
  it("covers every API route that isn't listed as public", async () => {
    const routes = apiRoutes("x");
    expect(routes.length).toBeGreaterThan(30);
    for (const route of routes) {
      expect([route, await statusOf(route)]).toEqual([
        route,
        PUBLIC_API.has(route) ? 200 : 401,
      ]);
    }
  });

  it("covers API routes whatever the last part of the path is", async () => {
    for (const ext of ["png", "ico", "svg"]) {
      for (const route of apiRoutes(`x.${ext}`)) {
        if (route.startsWith("/api/snapshot") || PUBLIC_API.has(route)) continue;
        expect([route, await statusOf(route)]).toEqual([route, 401]);
      }
    }
  });

  it("sends pages to the login page", async () => {
    for (const path of ["/", "/cameras", "/settings", "/icons", "/events/x.png"]) {
      expect([path, await statusOf(path)]).toEqual([path, 307]);
    }
  });

  it("lets the login page load its files", async () => {
    for (const path of [
      "/login",
      "/sw.js",
      "/manifest.webmanifest",
      "/favicon.ico",
      "/apple-touch-icon.png",
      "/icon-192x192.png",
    ]) {
      expect([path, await statusOf(path)]).toEqual([path, 200]);
    }
  });

  it("accepts a valid session and refuses an expired one", async () => {
    expect(await statusOf("/api/cameras", `auth-token=${await token("1h")}`)).toBe(200);
    expect(await statusOf("/api/cameras", `auth-token=${await token("-1h")}`)).toBe(401);
  });
});
