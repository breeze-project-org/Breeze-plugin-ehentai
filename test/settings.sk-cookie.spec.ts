import { afterEach, beforeEach, describe, expect, rs, test } from "@rstest/core";
import { pluginConfig } from "breeze-plugin-kit";
import { httpClient } from "../src/network/client";
import {
  ensureSkCookie,
  readSettings,
  resetExAccessProbeCache,
  resetSkCookieState,
} from "../src/services/settings.service";

function meta(data: string, setCookie?: string | string[]) {
  return {
    status: 200,
    data,
    headers: setCookie ? { "set-cookie": setCookie } : {},
  };
}

function mytagsHtml(memberId = "1"): string {
  return `<div id="usertags_outer"></div><script>var apiuid = ${memberId};</script>`;
}

beforeEach(() => {
  resetExAccessProbeCache();
  resetSkCookieState();
  rs.spyOn(pluginConfig, "load").mockImplementation(async (_key, fallback) => fallback ?? "");
});

afterEach(() => {
  rs.restoreAllMocks();
});

describe("sk cookie capture", () => {
  test("test_ensureSkCookie_captures_and_persists", async () => {
    const getMetaSpy = rs.spyOn(httpClient, "getTextWithMeta").mockResolvedValue(
      meta(
        mytagsHtml("1"),
        "sk=session123; expires=Wed, 02 Dec 2027 10:10:45 GMT; Max-Age=31536000; path=/; domain=.e-hentai.org",
      ),
    );
    const saveSpy = rs.spyOn(pluginConfig, "save").mockResolvedValue("");

    const settings = await readSettings({
      site: "EH",
      forumCookie: "ipb_member_id=1; ipb_pass_hash=2",
    });
    expect(settings.sk).toBe("");

    const next = await ensureSkCookie(settings);

    expect(next.sk).toBe("session123");
    expect(next.skSite).toBe("EH");
    expect(next.forumCookie).toContain("sk=session123");
    expect(getMetaSpy).toHaveBeenCalledTimes(1);
    expect(String(getMetaSpy.mock.calls[0]?.[0])).toBe("https://e-hentai.org/mytags");
    const requestConfig = getMetaSpy.mock.calls[0]?.[1] as
      | { headers?: Record<string, string> }
      | undefined;
    const sentCookie = String(requestConfig?.headers?.Cookie ?? "");
    expect(sentCookie).toContain("ipb_member_id=1");
    expect(sentCookie).toContain("ipb_pass_hash=2");
    expect(sentCookie).not.toContain("sk=");
    expect(saveSpy).toHaveBeenCalledWith("sk", "session123");
    expect(saveSpy).toHaveBeenCalledWith("skSite", "EH");
  });

  test("test_ensureSkCookie_existing_matching_sk_skips_request", async () => {
    const getMetaSpy = rs
      .spyOn(httpClient, "getTextWithMeta")
      .mockRejectedValue(new Error("should not request"));
    const settings = await readSettings({
      site: "EH",
      forumCookie: "ipb_member_id=1; ipb_pass_hash=2; sk=existing",
    });
    expect(settings.sk).toBe("existing");

    const next = await ensureSkCookie(settings);

    expect(next.sk).toBe("existing");
    expect(next.forumCookie).toContain("sk=existing");
    expect(getMetaSpy).not.toHaveBeenCalled();
  });

  test("test_ensureSkCookie_without_login_skips_request", async () => {
    const getMetaSpy = rs
      .spyOn(httpClient, "getTextWithMeta")
      .mockRejectedValue(new Error("should not request"));
    const settings = await readSettings({ site: "EH" });

    const next = await ensureSkCookie(settings);

    expect(next.sk).toBe("");
    expect(getMetaSpy).not.toHaveBeenCalled();
  });

  test("test_ensureSkCookie_guest_page_is_not_persisted_and_backs_off", async () => {
    const getMetaSpy = rs
      .spyOn(httpClient, "getTextWithMeta")
      .mockResolvedValue(meta("<html>login</html>", "sk=guest; path=/"));
    const saveSpy = rs.spyOn(pluginConfig, "save").mockResolvedValue("");
    const settings = await readSettings({
      site: "EH",
      forumCookie: "ipb_member_id=1; ipb_pass_hash=2",
    });

    const next = await ensureSkCookie(settings);
    expect(next.sk).toBe("");
    expect(saveSpy).not.toHaveBeenCalledWith("sk", "guest");
    expect(getMetaSpy).toHaveBeenCalledTimes(1);

    const second = await ensureSkCookie(next);
    expect(second.sk).toBe("");
    expect(getMetaSpy).toHaveBeenCalledTimes(1);
  });

  test("test_ensureSkCookie_ex_site_uses_ex_mytags", async () => {
    const getMetaSpy = rs.spyOn(httpClient, "getTextWithMeta").mockResolvedValue(
      meta(mytagsHtml("1"), "sk=exsession; path=/; domain=.exhentai.org"),
    );
    const saveSpy = rs.spyOn(pluginConfig, "save").mockResolvedValue("");
    const settings = await readSettings(
      { site: "EX", forumCookie: "ipb_member_id=1; ipb_pass_hash=2" },
      { skipExProbe: true },
    );

    const next = await ensureSkCookie(settings);

    expect(next.sk).toBe("exsession");
    expect(next.skSite).toBe("EX");
    expect(next.forumCookie).toContain("sk=exsession");
    expect(String(getMetaSpy.mock.calls[0]?.[0])).toBe("https://exhentai.org/mytags");
    expect(saveSpy).toHaveBeenCalledWith("skSite", "EX");
  });

  test("test_ensureSkCookie_wrong_site_sk_is_replaced", async () => {
    rs.spyOn(pluginConfig, "load").mockImplementation(async (key, fallback) => {
      if (key === "site") return "EH";
      if (key === "ipb_member_id") return "1";
      if (key === "ipb_pass_hash") return "2";
      if (key === "sk") return "exsession";
      if (key === "skSite") return "EX";
      return fallback ?? "";
    });
    const getMetaSpy = rs
      .spyOn(httpClient, "getTextWithMeta")
      .mockResolvedValue(meta(mytagsHtml("1"), "sk=ehsession; path=/"));
    rs.spyOn(pluginConfig, "save").mockResolvedValue("");

    const settings = await readSettings({ site: "EH" });
    expect(settings.sk).toBe("");

    const next = await ensureSkCookie(settings);

    expect(next.sk).toBe("ehsession");
    expect(next.skSite).toBe("EH");
    expect(String(getMetaSpy.mock.calls[0]?.[0])).toBe("https://e-hentai.org/mytags");
  });

  test("test_readSettings_extern_other_account_drops_stored_sk", async () => {
    rs.spyOn(pluginConfig, "load").mockImplementation(async (key, fallback) => {
      if (key === "site") return "EH";
      if (key === "ipb_member_id") return "1";
      if (key === "ipb_pass_hash") return "2";
      if (key === "sk") return "storedsk";
      if (key === "skSite") return "EH";
      return fallback ?? "";
    });

    const settings = await readSettings({
      site: "EH",
      ipb_member_id: "9",
      ipb_pass_hash: "8",
    });

    expect(settings.sk).toBe("");
    expect(settings.forumCookie).not.toContain("sk=");
  });
});
