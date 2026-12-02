import { EH_BASE_URL, EX_BASE_URL } from "../domain/constants";
import type { SiteSetting } from "../domain/types";
import { httpClient, type HttpTextResponseMeta } from "./client";

const SK_REQUEST_TIMEOUT_MS = 8_000;
const MYTAGS_MARKER = "usertags_outer";

function readSetCookieValue(headers: HttpTextResponseMeta["headers"], name: string): string {
  const wanted = name.toLowerCase();
  const raw = headers["set-cookie"];
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const entry of entries) {
    // 一个 set-cookie 头里可能合并了多个 cookie；只在 name= 前断开。
    for (const chunk of String(entry ?? "").split(/,(?=\s*[A-Za-z0-9_!#$%&'*+.^`|~-]+=)/)) {
      const pair = chunk.split(";")[0]?.trim() ?? "";
      const separator = pair.indexOf("=");
      if (separator <= 0) {
        continue;
      }
      if (pair.slice(0, separator).trim().toLowerCase() === wanted) {
        return pair.slice(separator + 1).trim();
      }
    }
  }
  return "";
}

export type SkCaptureOptions = {
  site: SiteSetting;
  memberId: string;
  passHash: string;
  igneous?: string;
};

/**
 * 用登录 cookie 打开 My Tags 页，取网页端为当前账号下发的 `sk` 会话。
 *
 * 网页端只有在带上 `sk` 时才会在列表/搜索里应用 My Tags 的 Hidden/软权重
 * 过滤；`ipb_member_id` + `ipb_pass_hash` 本身不足以触发。未登录、权限不足
 * 或返回登录页时都拿不到 `sk`，这里返回空串由调用方决定是否重试。
 */
export async function fetchSkCookie(options: SkCaptureOptions): Promise<string> {
  const memberId = String(options.memberId ?? "").trim();
  const passHash = String(options.passHash ?? "").trim();
  if (!memberId || !passHash) {
    return "";
  }
  const base = options.site === "EX" ? EX_BASE_URL : EH_BASE_URL;
  const cookie = [
    `ipb_member_id=${memberId}`,
    `ipb_pass_hash=${passHash}`,
    options.igneous ? `igneous=${String(options.igneous).trim()}` : "",
  ]
    .filter(Boolean)
    .join("; ");
  const meta = await httpClient.getTextWithMeta(`${base}/mytags`, {
    headers: { Cookie: cookie },
    timeout: SK_REQUEST_TIMEOUT_MS,
  });
  if (meta.status !== 200 || !meta.data.includes(MYTAGS_MARKER)) {
    return "";
  }
  // 防止把游客/登录页的会话误存成账号 sk。
  if (!meta.data.includes(`apiuid = ${memberId}`)) {
    return "";
  }
  return readSetCookieValue(meta.headers, "sk");
}
