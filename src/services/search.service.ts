import { SearchResultContract } from "breeze-plugin-kit";
import type { PluginSettings, SearchComicPayload } from "../domain/types";
import { validationError } from "../errors/plugin-error";
import { mapSearchResult } from "../mappers/comic.mapper";
import { httpClient } from "../network/client";
import { buildSearchEndpoint, buildSearchNavigationEndpoint } from "../network/endpoints";
import { parseSearchPage } from "../parsers/search.parser";
import { asRecord, normalizeKeyword, normalizePage } from "../utils/guards";
import { searchLanguageOptions } from "../utils/tag-translation";
import {
  buildRequestConfig,
  disableExAccess,
  ensureSkCookie,
  isBlankExResponse,
  recoverExAccess,
} from "./settings.service";

function toEnabledFlag(value: unknown): "on" | undefined {
  if (value === true) {
    return "on";
  }
  if (typeof value === "string" && value.toLowerCase() === "true") {
    return "on";
  }
  return undefined;
}

function readPositiveInt(value: unknown): string | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    return undefined;
  }
  return String(Math.floor(n));
}

function pickValue(
  extern: Record<string, unknown>,
  payloadMap: Record<string, unknown>,
  key: string,
): unknown {
  if (extern[key] !== undefined) {
    return extern[key];
  }
  return payloadMap[key];
}

function readSelectedOptions(value: unknown): Set<string> | undefined {
  if (Array.isArray(value)) {
    return new Set(
      value
        .map((item) =>
          String(item ?? "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    );
  }

  if (value && typeof value === "object") {
    const map = value as Record<string, unknown>;
    const selected = Object.entries(map)
      .filter(([, checked]) => checked === true || String(checked).toLowerCase() === "true")
      .map(([key]) => key.trim().toLowerCase())
      .filter(Boolean);
    return new Set(selected);
  }
  return undefined;
}

export function readSearchLanguages(value: unknown): string[] {
  const selected = readSelectedOptions(value);
  return searchLanguageOptions.map((option) => option.value).filter((tag) => selected?.has(tag));
}

function buildSearchKeyword(rawKeyword: unknown, languages: string[]): string {
  if (!languages.length) return normalizeKeyword(rawKeyword);
  const keyword = String(rawKeyword ?? "").trim() ? normalizeKeyword(rawKeyword) : "";
  const terms = keyword.match(/(?:[^\s",]+|"[^"]*")+/g) ?? [];
  // EH 只支持一组 OR。混在一起会把用户已有的 OR 标签误算作语言命中。
  if (languages.length > 1 && terms.some((term) => term.startsWith("~"))) {
    throw validationError("关键词已使用 ~ 或搜索，请只选一种语言，或移除关键词中的 ~ 条件。");
  }
  const inclusions = terms.filter(
    (term) => !/^(?:-|~?(?:uploader|uploaduid|gid|comment|favnote):)/i.test(term),
  );
  const prefix = languages.length === 1 ? "l:" : "~l:";
  const query = [keyword, ...languages.map((tag) => prefix + tag + "$")].filter(Boolean).join(" ");
  if (inclusions.length + languages.length > 5 || query.length > 200) {
    throw validationError("搜索超出站点限制（最多 5 个包含词、200 个字符），请减少关键词或语言。");
  }
  return query;
}

function computeFCatsBySelectedCategories(selectedCategories: Set<string>): string {
  let fCats = 0;
  if (!selectedCategories.has("misc")) fCats += 1;
  if (!selectedCategories.has("doujinshi")) fCats += 2;
  if (!selectedCategories.has("manga")) fCats += 4;
  if (!selectedCategories.has("artistcg")) fCats += 8;
  if (!selectedCategories.has("gamecg")) fCats += 16;
  if (!selectedCategories.has("imageset")) fCats += 32;
  if (!selectedCategories.has("cosplay")) fCats += 64;
  if (!selectedCategories.has("asianporn")) fCats += 128;
  if (!selectedCategories.has("nonh")) fCats += 256;
  if (!selectedCategories.has("western")) fCats += 512;
  return String(fCats);
}

function buildAdvancedQuery(
  extern: Record<string, unknown>,
  payloadMap: Record<string, unknown>,
): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  const selectedCategories = readSelectedOptions(pickValue(extern, payloadMap, "categories"));
  if (selectedCategories) {
    query.f_cats = computeFCatsBySelectedCategories(selectedCategories);
  } else {
    const fCats = readPositiveInt(pickValue(extern, payloadMap, "f_cats"));
    if (fCats) {
      query.f_cats = fCats;
    }
  }

  const fSh = toEnabledFlag(pickValue(extern, payloadMap, "f_sh"));
  if (fSh) {
    query.f_sh = fSh;
  }

  const fSto = toEnabledFlag(pickValue(extern, payloadMap, "f_sto"));
  if (fSto) {
    query.f_sto = fSto;
  }

  const fSpf = readPositiveInt(pickValue(extern, payloadMap, "f_spf"));
  if (fSpf) {
    query.f_spf = fSpf;
  }

  const fSpt = readPositiveInt(pickValue(extern, payloadMap, "f_spt"));
  if (fSpt) {
    query.f_spt = fSpt;
  }

  const fSrdd = readPositiveInt(pickValue(extern, payloadMap, "f_srdd"));
  if (fSrdd) {
    query.f_srdd = fSrdd;
  }

  const fSfl = toEnabledFlag(pickValue(extern, payloadMap, "f_sfl"));
  if (fSfl) {
    query.f_sfl = fSfl;
  }

  const fSfu = toEnabledFlag(pickValue(extern, payloadMap, "f_sfu"));
  if (fSfu) {
    query.f_sfu = fSfu;
  }

  const fSft = toEnabledFlag(pickValue(extern, payloadMap, "f_sft"));
  if (fSft) {
    query.f_sft = fSft;
  }

  return query;
}

export async function searchComicService(
  payload: SearchComicPayload,
  settings: PluginSettings,
): Promise<SearchResultContract> {
  const payloadMap = asRecord(payload as unknown as Record<string, unknown>);
  const page = normalizePage(payload.page, 1);
  const extern = asRecord(payload.extern);
  const isSearchAggregate =
    payloadMap.isSearchAggregate === true ||
    String(payloadMap.isSearchAggregate ?? "")
      .trim()
      .toLowerCase() === "true";
  const currentUrlFromExtern = String(extern.currentUrl ?? "").trim();
  const nextUrlFromExtern = String(extern.nextUrl ?? "").trim();
  const advancedQuery = buildAdvancedQuery(extern, payloadMap);
  // 书签跳转回放：跳转那一次请求的 payload 顶层带 isSearchAggregate=true，
  // 直抓 extern 里记下的 currentUrl（当前页实际 URL）；平时走 nextUrl 链
  // （翻页）或关键词拼 URL（首屏）。标志只读顶层，不进 extern。
  const navigationUrl =
    (isSearchAggregate && currentUrlFromExtern) || (page > 1 && nextUrlFromExtern);
  const keyword = navigationUrl
    ? ""
    : buildSearchKeyword(
        payload.keyword,
        readSearchLanguages(pickValue(extern, payloadMap, "languages")),
      );
  let activeSettings = await ensureSkCookie(settings);
  let endpoint = "";
  let html = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    endpoint = navigationUrl
      ? buildSearchNavigationEndpoint(navigationUrl, activeSettings.site)
      : buildSearchEndpoint(keyword, page, activeSettings.site, advancedQuery);

    const requestConfig = buildRequestConfig(activeSettings);
    html = requestConfig
      ? await httpClient.getText(endpoint, requestConfig)
      : await httpClient.getText(endpoint);

    if (!isBlankExResponse(activeSettings.site, html)) {
      break;
    }
    // 里站返回空页 = igneous 已被服务端作废：先尝试换新值，仍不行就回退表站。
    const recovered =
      attempt === 0 ? await recoverExAccess(activeSettings) : await disableExAccess(activeSettings);
    activeSettings = await ensureSkCookie(recovered);
  }
  const parsed = parseSearchPage(html);

  return mapSearchResult({ ...payload, page, extern }, parsed, endpoint);
}
