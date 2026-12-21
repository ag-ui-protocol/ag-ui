import { afterEach, describe, expect, it, vi } from "vitest";
import { applyForwardedProps } from "./utils";

const OPENBOT_KEYS: Record<string, unknown> = {
  openbotRun: { id: "r" },
  openbotBotId: "bot-1",
  openbotThreadId: "t-1",
  openbotPerson: { name: "x" },
  openbotTimeZone: "UTC",
  openbotDeploymentTools: [],
  openbotAskedRun: true,
  openbotSkill: "s",
  openbotCards: [],
  openbotContextWindow: 1000,
  openbotModel: "m",
  openbotModelRoute: "r",
};

describe("applyForwardedProps", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("applies a whitelisted key", () => {
    expect(
      applyForwardedProps({ model: "claude-x" }, {}, new Set(["model"])),
    ).toEqual({
      model: "claude-x",
    });
  });

  it("ignores openbot* host metadata without a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const result = applyForwardedProps(
      { ...OPENBOT_KEYS },
      {},
      new Set(["model"]),
    );
    expect(result).toEqual({});
    expect(warn).not.toHaveBeenCalled();
  });

  it("never applies openbot* keys, even if the whitelist names one", () => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const result = applyForwardedProps(
      { openbotModel: "m", model: "claude-x" },
      {},
      new Set(["model", "openbotModel"]),
    );
    expect(result).toEqual({ model: "claude-x" });
  });

  it("still warns about another unknown key", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    applyForwardedProps({ openbotRun: {}, evil: "x" }, {}, new Set(["model"]));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("evil");
  });
});
