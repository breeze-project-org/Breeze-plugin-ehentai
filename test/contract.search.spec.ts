import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, rs } from "@rstest/core";
import { pluginConfig } from "breeze-plugin-kit";
import { getAdvancedSearchScheme, searchComic } from "../src/index";
import { httpClient } from "../src/network/client";
import { resetExAccessProbeCache } from "../src/services/settings.service";

function fixture(name: string): string {
  return readFileSync(join(import.meta.dirname, "fixtures", name), "utf-8");
}

beforeEach(() => {
  resetExAccessProbeCache();
  rs.spyOn(pluginConfig, "load").mockImplementation(async (_key, fallback) => fallback ?? "");
});

afterEach(() => {
  rs.restoreAllMocks();
});

describe("search contract", () => {
  test("language filter uses the multi-choice schema and restores checked options", async () => {
    const scheme = await getAdvancedSearchScheme({
      extern: { languages: { english: true, japanese: false, chinese: true, translated: true } },
    });
    expect(scheme.scheme.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "languages",
          kind: "multiChoice",
          label: "语言选择",
          options: expect.arrayContaining([{ value: "chinese", label: "汉语" }]),
        }),
      ]),
    );
    expect(scheme.data.values.languages).toEqual(["chinese", "english"]);
    expect((await getAdvancedSearchScheme()).data.values.languages).toEqual([]);
  });

  test.each([
    { keyword: "title:example", languages: [], query: "title:example" },
    { keyword: "", languages: ["chinese"], query: "l:chinese$" },
    { keyword: "~a:alice ~a:bob", languages: ["japanese"], query: "~a:alice ~a:bob l:japanese$" },
    {
      keyword: 'title:"two words"',
      languages: ["english", "chinese", "english"],
      query: 'title:"two words" ~l:chinese$ ~l:english$',
    },
  ])(
    "applies selected languages in the site query: $query",
    async ({ keyword, languages, query }) => {
      const getText = rs
        .spyOn(httpClient, "getText")
        .mockResolvedValueOnce(fixture("search-empty.html"));
      await searchComic({ keyword, extern: { languages, f_sfl: true, categories: ["manga"] } });
      const params = new URL(String(getText.mock.calls[0][0])).searchParams;
      expect(params.get("f_search")).toBe(query);
      expect(params.get("f_cats")).toBe("1019");
      expect(params.get("f_sfl")).toBe("on");
    },
  );

  test.each(["~a:alice ~a:bob", "one two three four"])(
    "rejects unrepresentable language queries: %s",
    async (keyword) => {
      const getText = rs.spyOn(httpClient, "getText");
      await expect(
        searchComic({ keyword, extern: { languages: ["chinese", "english"] } }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect(getText).not.toHaveBeenCalled();
    },
  );

  test("test_searchComic_valid_keyword_returns_search_result", async () => {
    rs.spyOn(httpClient, "getText").mockResolvedValueOnce(fixture("search.html"));

    const result = await searchComic({ keyword: "artist:a", page: 1 });
    expect(result.scheme.type).toBe("searchResult");
    expect(result.data.items).toHaveLength(1);
    expect(result.data.items[0]).toMatchObject({
      id: "123456-abcdef",
      title: "Sample English Title",
    });
    expect(result.data.items[0].cover.url).toBe("https://ehgt.org/c/1.jpg");
    expect(result.data.items[0].cover.path).toBe("123456-abcdef.jpg");
    expect(result.data.items[0].extern.href).toContain("/g/123456/abcdef/");
  });

  test("test_searchComic_invalid_cover_url_returns_empty_cover_url", async () => {
    rs.spyOn(httpClient, "getText").mockResolvedValueOnce(`
      <table class="itg">
        <tr>
          <td class="gl3c glname">
            <a href="https://e-hentai.org/g/123456/abcdef/"><div class="glink">Sample English Title</div></a>
          </td>
          <td class="gl2c"><img src="http://attacker.test/cover.jpg" /></td>
        </tr>
      </table>
    `);

    const result = await searchComic({ keyword: "artist:a", page: 1 });
    expect(result.data.items[0].cover.url).toBe("");
    expect(result.data.items[0].cover.path).toBe("");
  });

  test("test_searchComic_empty_result_returns_success_envelope", async () => {
    rs.spyOn(httpClient, "getText").mockResolvedValueOnce("<div class='itg'></div>");

    const result = await searchComic({ keyword: "nohit" });
    expect(result.scheme.type).toBe("searchResult");
    expect(result.data.items).toEqual([]);
    expect(result.data.paging.hasReachedMax).toBe(true);
  });

  test("test_searchComic_missing_keyword_throws_validation_error", async () => {
    await expect(searchComic({})).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  test("test_searchComic_lazy_image_placeholder_uses_data_src_cover", async () => {
    rs.spyOn(httpClient, "getText").mockResolvedValueOnce(`
      <table class="itg gltc">
        <tbody>
          <tr>
            <td class="gl2c"><img src="https://ehgt.org/c/1.jpg" /></td>
            <td class="gl3c glname">
              <a href="https://e-hentai.org/g/3881537/23cc1145f4/"><div class="glink">First</div></a>
            </td>
          </tr>
          <tr>
            <td class="gl2c">
              <img
                src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="
                data-src="https://ehgt.org/w/02/339/51729-dj7t2evr.webp"
              />
            </td>
            <td class="gl3c glname">
              <a href="https://e-hentai.org/g/3875918/7cb5fa32d0/"><div class="glink">Second</div></a>
            </td>
          </tr>
        </tbody>
      </table>
    `);

    const result = await searchComic({ keyword: "test" });
    expect(result.data.items).toHaveLength(2);
    expect(result.data.items[1].cover.url).toBe("https://ehgt.org/w/02/339/51729-dj7t2evr.webp");
    expect(result.data.items[1].cover.path).toBe("3875918-7cb5fa32d0.webp");
  });

  test("test_searchComic_ex_image_host_cover_is_rewritten_to_ehgt", async () => {
    // 里站列表页封面走 https://s.exhentai.org/t/...，墙内不可达，需改写到 ehgt.org。
    rs.spyOn(httpClient, "getText").mockResolvedValueOnce(`
      <table class="itg gltc">
        <tbody>
          <tr>
            <td class="gl2c"><img src="https://s.exhentai.org/t/aa/bb/cc.jpg" /></td>
            <td class="gl3c glname">
              <a href="https://exhentai.org/g/3881537/23cc1145f4/"><div class="glink">Ex Only</div></a>
            </td>
          </tr>
        </tbody>
      </table>
    `);

    const result = await searchComic({ keyword: "test", extern: { site: "EX" } });
    expect(result.data.items[0].cover.url).toBe("https://ehgt.org/t/aa/bb/cc.jpg");
    expect(result.data.items[0].cover.path).toBe("3881537-23cc1145f4.jpg");
  });

  test("test_searchComic_ex_blank_page_refreshes_igneous_and_retries", async () => {
    const metaSpy = rs.spyOn(httpClient, "getTextWithMeta");
    metaSpy
      .mockResolvedValueOnce({ status: 200, data: "<html>ok</html>", headers: {} })
      .mockResolvedValueOnce({
        status: 302,
        data: "",
        headers: { location: "https://forums.e-hentai.org/remoteapi.php?ex=token" },
      })
      .mockResolvedValueOnce({
        status: 302,
        data: "",
        headers: { location: "https://exhentai.org/?poni=token" },
      })
      .mockResolvedValueOnce({
        status: 302,
        data: "",
        headers: {
          location: "https://exhentai.org/",
          "set-cookie": ["ipb_member_id=1; path=/", "ipb_pass_hash=2; path=/"],
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        data: "",
        headers: { "set-cookie": ["igneous=fresh12345678901; path=/"] },
      });

    const getTextSpy = rs.spyOn(httpClient, "getText");
    getTextSpy.mockResolvedValueOnce("");
    getTextSpy.mockResolvedValueOnce(fixture("search.html"));

    const result = await searchComic({
      keyword: "test",
      extern: {
        site: "EX",
        forumCookie: "ipb_member_id=1; ipb_pass_hash=2; igneous=stale; sk=session123",
        languages: ["chinese"],
      },
    });

    expect(result.data.items).toHaveLength(1);
    expect(getTextSpy).toHaveBeenCalledTimes(2);
    for (const [requestUrl] of getTextSpy.mock.calls) {
      expect(new URL(String(requestUrl)).searchParams.get("f_search")).toBe("test l:chinese$");
    }
    expect(String(getTextSpy.mock.calls[0]?.[0] ?? "")).toContain(
      "https://exhentai.org/?f_search=test",
    );
    expect(String(getTextSpy.mock.calls[1]?.[0] ?? "")).toContain(
      "https://exhentai.org/?f_search=test",
    );
    const retryConfig = getTextSpy.mock.calls[1]?.[1] as
      | { headers?: Record<string, string> }
      | undefined;
    expect(String(retryConfig?.headers?.Cookie ?? "")).toContain("igneous=fresh12345678901");
    expect(String(retryConfig?.headers?.Cookie ?? "")).toContain("sk=session123");
    expect(metaSpy).toHaveBeenCalledTimes(5);
  });

  test("test_searchComic_searchnav_dnext_anchor_marks_has_more", async () => {
    rs.spyOn(httpClient, "getText").mockResolvedValueOnce(`
      <div class="searchnav">
        <div><a id="dnext" href="https://e-hentai.org/?f_search=keqing&amp;next=3779110">Next &gt;</a></div>
      </div>
      <table class="itg gltc">
        <tbody>
          <tr>
            <td class="gl2c"><img src="https://ehgt.org/c/1.jpg" /></td>
            <td class="gl3c glname"><a href="https://e-hentai.org/g/123456/abcdef/"><div class="glink">Title</div></a></td>
          </tr>
        </tbody>
      </table>
    `);

    const result = await searchComic({ keyword: "keqing", page: 1 });
    expect(result.data.paging.hasReachedMax).toBe(false);
    expect(result.data.paging.page).toBe(1);
    expect(result.extern?.nextUrl).toContain("next=3779110");
  });

  test("test_searchComic_searchnav_dnext_span_marks_reached_max", async () => {
    rs.spyOn(httpClient, "getText").mockResolvedValueOnce(`
      <div class="searchnav">
        <div><span id="dnext">Next &gt;</span></div>
      </div>
      <table class="itg gltc">
        <tbody>
          <tr>
            <td class="gl2c"><img src="https://ehgt.org/c/1.jpg" /></td>
            <td class="gl3c glname"><a href="https://e-hentai.org/g/123456/abcdef/"><div class="glink">Title</div></a></td>
          </tr>
        </tbody>
      </table>
    `);

    const result = await searchComic({ keyword: "keqing", page: 99 });
    expect(result.data.paging.hasReachedMax).toBe(true);
    expect(result.data.paging.page).toBe(99);
    expect(result.extern?.nextUrl).toBe("");
  });

  test("test_searchComic_response_extern_records_current_url", async () => {
    const getTextSpy = rs.spyOn(httpClient, "getText");
    getTextSpy.mockResolvedValueOnce(`
      <div class="searchnav">
        <div><a id="dnext" href="https://e-hentai.org/?f_search=keqing&amp;next=3779110">Next &gt;</a></div>
      </div>
      <table class="itg gltc"><tbody></tbody></table>
    `);

    const result = await searchComic({ keyword: "keqing", page: 1 });

    expect(result.extern?.currentUrl).toContain("f_search=keqing");
    expect(result.extern?.nextUrl).toContain("next=3779110");
  });

  test("test_searchComic_page2_uses_extern_next_url_instead_of_page_param", async () => {
    const getTextSpy = rs.spyOn(httpClient, "getText");
    getTextSpy.mockResolvedValueOnce(`
      <div class="searchnav">
        <div><span id="dnext">Next &gt;</span></div>
      </div>
      <table class="itg gltc"><tbody></tbody></table>
    `);

    await searchComic({
      keyword: "keqing",
      page: 2,
      extern: {
        nextUrl: "https://e-hentai.org/?f_search=keqing&next=3779110",
      },
    });

    expect(getTextSpy).toHaveBeenCalledTimes(1);
    const calledUrl = String(getTextSpy.mock.calls[0]?.[0] ?? "");
    expect(calledUrl).toContain("next=3779110");
    expect(calledUrl).not.toContain("page=");
  });

  test("test_searchComic_bookmark_jump_replays_current_url_directly", async () => {
    const getTextSpy = rs.spyOn(httpClient, "getText");
    getTextSpy.mockResolvedValueOnce(`
      <div class="searchnav">
        <div><span id="dnext">Next &gt;</span></div>
      </div>
      <table class="itg gltc"><tbody></tbody></table>
    `);

    const bookmarkedCurrentUrl = "https://e-hentai.org/?f_search=keqing&next=3779110";
    const result = await searchComic({
      keyword: "keqing",
      page: 2,
      isSearchAggregate: true,
      extern: {
        currentUrl: bookmarkedCurrentUrl,
        nextUrl: "https://e-hentai.org/?f_search=keqing&next=9999999",
      },
    });

    expect(getTextSpy).toHaveBeenCalledTimes(1);
    expect(String(getTextSpy.mock.calls[0]?.[0] ?? "")).toBe(bookmarkedCurrentUrl);
    expect(result.extern?.currentUrl).toBe(bookmarkedCurrentUrl);
    expect(result.extern?.nextUrl).toBe("");
  });
});
