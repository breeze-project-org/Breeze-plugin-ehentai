import { afterEach, beforeEach, describe, expect, rs, test } from "@rstest/core";
import { flutterTools, pluginConfig } from "breeze-plugin-kit";
import { httpClient } from "../src/network/client";
import { readSettings, resetExAccessProbeCache } from "../src/services/settings.service";

function mockMeta(status: number, data: string, headers: Record<string, string | string[]> = {}) {
  return { status, data, headers };
}

beforeEach(() => {
  resetExAccessProbeCache();
  // 隔离 kit 内存配置，避免上一个测试保存的 igneous / site 污染下一个测试。
  rs.spyOn(pluginConfig, "load").mockImplementation(async (_key, fallback) => fallback ?? "");
});

afterEach(() => {
  rs.restoreAllMocks();
});

describe("settings exhentai access probe", () => {
  test("test_readSettings_ex_valid_igneous_probes_once", async () => {
    const getMetaSpy = rs
      .spyOn(httpClient, "getTextWithMeta")
      .mockResolvedValue(mockMeta(200, "<html>ok</html>"));

    const settings = await readSettings({
      site: "EX",
      forumCookie: "ipb_member_id=1; ipb_pass_hash=2; igneous=abc123",
    });

    expect(settings.site).toBe("EX");
    expect(settings.forumCookie).toContain("igneous=abc123");
    expect(getMetaSpy).toHaveBeenCalledTimes(1);
    expect(getMetaSpy.mock.calls[0]?.[0]).toBe("https://exhentai.org");
  });

  test("test_readSettings_ex_denied_handshake_falls_back_to_eh", async () => {
    const getMetaSpy = rs.spyOn(httpClient, "getTextWithMeta");
    getMetaSpy
      .mockResolvedValueOnce(
        mockMeta(302, "", {
          location: "https://forums.e-hentai.org/remoteapi.php?ex=token",
        }),
      )
      .mockResolvedValueOnce(
        mockMeta(302, "", {
          location: "https://exhentai.org/?poni=token",
        }),
      )
      .mockResolvedValueOnce(
        mockMeta(302, "", {
          location: "https://exhentai.org/",
          "set-cookie": [
            "ipb_member_id=1; path=/",
            "ipb_pass_hash=2; path=/",
            "yay=louder; path=/",
          ],
        }),
      )
      .mockResolvedValueOnce(
        mockMeta(200, "", {
          "set-cookie": ["igneous=mystery; path=/; domain=.exhentai.org"],
        }),
      );
    const saveSpy = rs.spyOn(pluginConfig, "save").mockResolvedValue("");
    const toastSpy = rs.spyOn(flutterTools, "showToast").mockResolvedValue("");

    const settings = await readSettings({
      site: "EX",
      forumCookie: "ipb_member_id=1; ipb_pass_hash=2",
    });

    expect(settings.site).toBe("EH");
    expect(settings.forumCookie).toContain("ipb_member_id=1");
    expect(settings.forumCookie).toContain("ipb_pass_hash=2");
    expect(settings.forumCookie).not.toContain("igneous=");
    expect(getMetaSpy).toHaveBeenCalledTimes(4);
    expect(saveSpy).toHaveBeenCalledWith("site", "EH");
    expect(toastSpy).toHaveBeenCalledTimes(1);

    const firstConfig = getMetaSpy.mock.calls[0]?.[1] as {
      headers?: Record<string, string>;
    };
    const secondConfig = getMetaSpy.mock.calls[1]?.[1] as {
      headers?: Record<string, string>;
    };
    expect(firstConfig?.headers?.Cookie).toBeUndefined();
    expect(String(secondConfig?.headers?.Cookie ?? "")).toContain("ipb_member_id=1");
  });

  test("test_readSettings_ex_denied_cached_within_session", async () => {
    const getMetaSpy = rs.spyOn(httpClient, "getTextWithMeta");
    getMetaSpy
      .mockResolvedValueOnce(
        mockMeta(302, "", {
          location: "https://forums.e-hentai.org/remoteapi.php?ex=token",
        }),
      )
      .mockResolvedValueOnce(mockMeta(302, "", { location: "https://exhentai.org/?poni=token" }))
      .mockResolvedValueOnce(
        mockMeta(302, "", {
          location: "https://exhentai.org/",
          "set-cookie": ["ipb_member_id=1; path=/", "ipb_pass_hash=2; path=/"],
        }),
      )
      .mockResolvedValueOnce(mockMeta(200, "", { "set-cookie": ["igneous=mystery; path=/"] }));
    rs.spyOn(pluginConfig, "save").mockResolvedValue("");
    const toastSpy = rs.spyOn(flutterTools, "showToast").mockResolvedValue("");

    const extern = { site: "EX", forumCookie: "ipb_member_id=1; ipb_pass_hash=2" };
    const first = await readSettings(extern);
    const second = await readSettings(extern);

    expect(first.site).toBe("EH");
    expect(second.site).toBe("EH");
    expect(second.forumCookie).toBe(first.forumCookie);
    expect(getMetaSpy).toHaveBeenCalledTimes(4);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  test("test_readSettings_ex_handshake_grants_igneous", async () => {
    const getMetaSpy = rs.spyOn(httpClient, "getTextWithMeta");
    getMetaSpy
      .mockResolvedValueOnce(
        mockMeta(302, "", {
          location: "https://forums.e-hentai.org/remoteapi.php?ex=token",
        }),
      )
      .mockResolvedValueOnce(mockMeta(302, "", { location: "https://exhentai.org/?poni=token" }))
      .mockResolvedValueOnce(
        mockMeta(302, "", {
          location: "https://exhentai.org/",
          "set-cookie": ["ipb_member_id=1; path=/", "ipb_pass_hash=2; path=/"],
        }),
      )
      .mockResolvedValueOnce(
        mockMeta(200, "", { "set-cookie": ["igneous=tpe3mrh7h04gog1rf; path=/"] }),
      );
    rs.spyOn(pluginConfig, "save").mockResolvedValue("");

    const settings = await readSettings({
      site: "EX",
      forumCookie: "ipb_member_id=1; ipb_pass_hash=2",
    });

    expect(settings.site).toBe("EX");
    expect(settings.forumCookie).toContain("igneous=tpe3mrh7h04gog1rf");
    expect(getMetaSpy).toHaveBeenCalledTimes(4);
  });

  test("test_readSettings_ex_stale_igneous_refreshes_via_handshake", async () => {
    const getMetaSpy = rs.spyOn(httpClient, "getTextWithMeta");
    getMetaSpy
      .mockResolvedValueOnce(mockMeta(200, "", { "set-cookie": ["igneous=mystery; path=/"] }))
      .mockResolvedValueOnce(
        mockMeta(302, "", {
          location: "https://forums.e-hentai.org/remoteapi.php?ex=token",
        }),
      )
      .mockResolvedValueOnce(mockMeta(302, "", { location: "https://exhentai.org/?poni=token" }))
      .mockResolvedValueOnce(
        mockMeta(302, "", {
          location: "https://exhentai.org/",
          "set-cookie": ["ipb_member_id=1; path=/", "ipb_pass_hash=2; path=/"],
        }),
      )
      .mockResolvedValueOnce(
        mockMeta(200, "", { "set-cookie": ["igneous=fresh12345678901; path=/"] }),
      );
    rs.spyOn(pluginConfig, "save").mockResolvedValue("");

    const settings = await readSettings({
      site: "EX",
      forumCookie: "ipb_member_id=1; ipb_pass_hash=2; igneous=stale",
    });

    expect(settings.site).toBe("EX");
    expect(settings.forumCookie).toContain("igneous=fresh12345678901");
    expect(getMetaSpy).toHaveBeenCalledTimes(5);
  });

  test("test_readSettings_ex_probe_network_error_keeps_ex_without_toast", async () => {
    const getMetaSpy = rs
      .spyOn(httpClient, "getTextWithMeta")
      .mockRejectedValue(new Error("network down"));
    const saveSpy = rs.spyOn(pluginConfig, "save").mockResolvedValue("");
    const toastSpy = rs.spyOn(flutterTools, "showToast").mockResolvedValue("");

    const settings = await readSettings({
      site: "EX",
      forumCookie: "ipb_member_id=1; ipb_pass_hash=2; igneous=stale",
    });

    expect(settings.site).toBe("EX");
    expect(settings.forumCookie).toContain("igneous=stale");
    expect(getMetaSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy).not.toHaveBeenCalledWith("site", "EH");
    expect(toastSpy).not.toHaveBeenCalled();
  });
});
