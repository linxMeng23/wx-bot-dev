import { expect, test } from "bun:test";
import { assetChecksum, assetName, cmdUpdate, compareSemver, keepaliveFor, parseSemver, releaseBase } from "../src/cmd/update.ts";

test("semver", () => {
  expect(parseSemver("v0.4.1")).toEqual([0, 4, 1]);
  expect(parseSemver("0.10.0")).toEqual([0, 10, 0]);
  expect(parseSemver("dev")).toBeUndefined();
  expect(parseSemver("v0.3.0-3-gabc")).toBeUndefined();
  expect(compareSemver([0, 10, 0], [0, 9, 9])).toBeGreaterThan(0);
  expect(compareSemver([0, 4, 0], [0, 4, 0])).toBe(0);
});

test("asset names match release files", () => {
  expect(assetName("linux", "x64", false)).toBe("wx-bot_linux_amd64");
  expect(assetName("linux", "arm64", true)).toBe("wx-bot_linux_arm64_musl");
  expect(assetName("darwin", "arm64", true)).toBe("wx-bot_darwin_arm64");
  expect(assetName("darwin", "x64", false)).toBe("wx-bot_darwin_amd64");
});

test("keepalive default binary path follows the install location", () => {
  const script = '#!/bin/sh\nWXBOT="\u0024{WXBOT:-$HOME/.local/bin/wx-bot}"\nprintf "%s" "$WXBOT"\n';
  const binary = "/usr/local/bot's & services/$1/wx-bot";
  const rendered = keepaliveFor(script, binary);
  const implicit = Bun.spawnSync(["/bin/sh", "-c", rendered], { env: {} });
  expect(implicit.exitCode).toBe(0);
  expect(implicit.stdout.toString()).toBe(binary);
  const explicit = Bun.spawnSync(["/bin/sh", "-c", rendered], { env: { WXBOT: "/my/override" } });
  expect(explicit.exitCode).toBe(0);
  expect(explicit.stdout.toString()).toBe("/my/override");
});

test("release source is explicit and has no credentials or URL decorations", () => {
  expect(releaseBase("https://maint.example/releases/")).toBe("https://maint.example/releases");
  for (const input of [undefined, "http://maint.example/releases", "https://user:pass@maint.example/releases", "https://maint.example/releases?key=x", "https://maint.example/releases#tag"]) {
    expect(() => releaseBase(input)).toThrow();
  }
});

test("checksums only accept exactly one valid row for the requested asset", () => {
  const hash = "aB".repeat(32);
  expect(assetChecksum(hash + " *wx-bot-keepalive\n", "wx-bot-keepalive")).toBe(hash.toLowerCase());
  for (const sum of ["", hash + "  unrelated", "abc  wx-bot-keepalive", (hash + "  wx-bot-keepalive\n").repeat(2)]) {
    expect(() => assetChecksum(sum, "wx-bot-keepalive")).toThrow();
  }
});

test("update requires a pin and a pinned --check compares versions offline", async () => {
  expect(await cmdUpdate("v0.4.6", ["--check"])).toBe(2);
  expect(await cmdUpdate("v0.4.6", ["--check", "--version", "../latest"])).toBe(2);
  expect(await cmdUpdate("v0.4.6", ["--check", "--version", "v0.4.7"])).toBe(0);
});
