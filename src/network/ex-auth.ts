import { EX_BASE_URL } from "../domain/constants";
import { httpClient, type HttpTextResponseMeta } from "./client";

const EX_AUTH_ALLOWED_HOSTS: Record<string, true> = {
  "exhentai.org": true,
  "forums.e-hentai.org": true,
};
const EX_AUTH_MAX_HOPS = 8;
const EX_AUTH_TIMEOUT_MS = 8_000;
const EX_PROBE_DEADLINE_MS = 20_000;
const EX_COOKIE_BLACKLIST: Record<string, true> = { cf_clearance: true };
const EX_IGNEOUS_PLACEHOLDER_VALUES: Record<string, true> = { mystery: true };

export type ExAuthProbeResult =
  | { status: "granted"; igneous: string }
  | { status: "denied" }
  | { status: "error"; message: string };

function toErrorMessage(error: unknown): string {
  return String((error as Error | undefined)?.message ?? error ?? "unknown error");
}

function readSetCookiePairs(
  headers: HttpTextResponseMeta["headers"],
): Array<{ name: string; value: string }> {
  const raw = headers["set-cookie"];
  const entries = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const pairs: Array<{ name: string; value: string }> = [];
  for (const entry of entries) {
    const firstToken =
      String(entry ?? "")
        .split(";")[0]
        ?.trim() ?? "";
    const separator = firstToken.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = firstToken.slice(0, separator).trim().toLowerCase();
    const value = firstToken.slice(separator + 1).trim();
    if (!name || EX_COOKIE_BLACKLIST[name]) {
      continue;
    }
    pairs.push({ name, value });
  }
  return pairs;
}

function mergeSetCookies(jar: Map<string, string>, headers: HttpTextResponseMeta["headers"]): void {
  for (const pair of readSetCookiePairs(headers)) {
    jar.set(pair.name, pair.value);
  }
}

function findSetCookieValue(headers: HttpTextResponseMeta["headers"], name: string): string {
  const target = name.toLowerCase();
  let value = "";
  for (const pair of readSetCookiePairs(headers)) {
    if (pair.name === target) {
      value = pair.value;
    }
  }
  return value;
}

function findCookieValue(rawCookie: string, name: string): string {
  const target = name.toLowerCase();
  for (const token of String(rawCookie ?? "").split(";")) {
    const trimmed = token.trim();
    const separator = trimmed.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    if (trimmed.slice(0, separator).trim().toLowerCase() === target) {
      return trimmed.slice(separator + 1).trim();
    }
  }
  return "";
}

function isUsableIgneous(value: string): boolean {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!normalized) {
    return false;
  }
  return !EX_IGNEOUS_PLACEHOLDER_VALUES[normalized];
}

function resolveAuthRedirect(location: string, currentUrl: string): string {
  const rawLocation = String(location ?? "").trim();
  if (!rawLocation) {
    return "";
  }
  let parsed: URL;
  try {
    parsed = new URL(rawLocation, currentUrl);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:") {
    return "";
  }
  if (!EX_AUTH_ALLOWED_HOSTS[parsed.hostname]) {
    return "";
  }
  return parsed.toString();
}

async function request(url: string, cookie: string): Promise<HttpTextResponseMeta> {
  const headers: Record<string, string> = {};
  if (cookie) {
    headers.Cookie = cookie;
  }
  return httpClient.getTextWithMeta(url, { headers, timeout: EX_AUTH_TIMEOUT_MS });
}

/**
 * 现代里站握手（2023+）：
 * - 无 cookie 请求 exhentai.org 会 302 到 forums.e-hentai.org/remoteapi.php?ex=…；
 * - remoteapi 带上 ipb_member_id / ipb_pass_hash 后 302 到 exhentai.org/?poni=…；
 * - 用空 cookie 跟随 pony 会拿到 exhentai 域的 ipb_* / yay，再请求首页；
 * - 首页下发 `igneous=<真值>`（有权限）或 `igneous=mystery`（无权限）。
 *
 * 注意：只要请求里带了任何 cookie，exhentai 会直接 200 空页 + mystery，
 * 不再返回 302，所以第一步必须是完全无 cookie 的请求。
 */
async function handshake(
  memberId: string,
  passHash: string,
  deadline: number,
): Promise<ExAuthProbeResult> {
  const memberCookie = `ipb_member_id=${memberId}; ipb_pass_hash=${passHash}`;
  const jar = new Map<string, string>();
  let url = EX_BASE_URL;
  let cookie = "";

  for (let hop = 0; hop < EX_AUTH_MAX_HOPS; hop += 1) {
    if (Date.now() > deadline) {
      return { status: "error", message: "exhentai auth probe timed out" };
    }
    const response = await request(url, cookie);
    mergeSetCookies(jar, response.headers);
    const igneous = jar.get("igneous") ?? "";
    if (isUsableIgneous(igneous)) {
      return { status: "granted", igneous };
    }

    if (response.status >= 300 && response.status < 400) {
      const rawLocation = Array.isArray(response.headers.location)
        ? response.headers.location[0]
        : response.headers.location;
      const nextUrl = resolveAuthRedirect(String(rawLocation ?? ""), url);
      if (!nextUrl) {
        return { status: "denied" };
      }
      const host = new URL(nextUrl).hostname;
      cookie =
        host === "forums.e-hentai.org"
          ? memberCookie
          : Array.from(jar.entries())
              .map(([name, value]) => `${name}=${value}`)
              .join("; ");
      url = nextUrl;
      continue;
    }

    if (response.status === 200) {
      if (response.data.trim()) {
        return { status: "granted", igneous };
      }
      return { status: "denied" };
    }

    return { status: "error", message: `unexpected exhentai status ${response.status}` };
  }

  return { status: "error", message: "exhentai auth redirect limit exceeded" };
}

/**
 * 探测里站权限。优先用已有 igneous 做一次轻量校验（1 个请求）；
 * 校验失败或无 igneous 时走完整握手（最多 4 跳）。
 */
export async function probeExAccess(options: {
  memberId: string;
  passHash: string;
  forumCookie?: string;
}): Promise<ExAuthProbeResult> {
  const memberId = String(options.memberId ?? "").trim();
  const passHash = String(options.passHash ?? "").trim();
  if (!memberId || !passHash) {
    return { status: "denied" };
  }

  const forumCookie = String(options.forumCookie ?? "").trim();
  const currentIgneous = findCookieValue(forumCookie, "igneous");
  if (isUsableIgneous(currentIgneous)) {
    let response: HttpTextResponseMeta;
    try {
      response = await request(EX_BASE_URL, forumCookie);
    } catch (error) {
      return { status: "error", message: toErrorMessage(error) };
    }
    const issuedIgneous = findSetCookieValue(response.headers, "igneous");
    if (issuedIgneous) {
      if (isUsableIgneous(issuedIgneous)) {
        return { status: "granted", igneous: issuedIgneous };
      }
      // 服务端明确下发 mystery：失效/无权限，继续走完整握手。
    } else if (response.status === 200 && response.data.trim()) {
      return { status: "granted", igneous: currentIgneous };
    }
    // 已有 igneous 失效（200 空页 / mystery / 302）：继续走完整握手。
  }

  try {
    return await handshake(memberId, passHash, Date.now() + EX_PROBE_DEADLINE_MS);
  } catch (error) {
    return { status: "error", message: toErrorMessage(error) };
  }
}
