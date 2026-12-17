import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetName } from "../src/cmd/update.ts";

const checkout = new URL("../../../", import.meta.url).pathname;
const supported = ["linux", "darwin"].includes(process.platform) && ["x64", "arm64"].includes(process.arch);
const it = supported ? test : test.skip;

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

for (const mode of ["valid", "missing", "duplicate", "wrong-version", "bad-helper", "no-pin"] as const) {
  it(`local pinned installer: ${mode}`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "wx-bot-install-"));
    try {
      const local = join(cwd, "artifacts");
      const home = join(cwd, "home");
      mkdirSync(local);
      mkdirSync(home);
      const stub = join(cwd, "bin");
      mkdirSync(stub);
      writeFileSync(join(stub, "curl"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
      const reference = Bun.spawnSync(["/bin/sh", "-c", "ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl"]);
      const asset = assetName(process.platform, process.arch, reference.exitCode === 0);
      const binary = `#!/bin/sh\nprintf '%s\\n' 'wx-bot ${mode === "wrong-version" ? "v2.0.0" : "v1.2.3"}'\n`;
      const helper = '#!/bin/sh\nprintf \'%s\\n\' "$HOME/.local/bin/wx-bot"\n';
      writeFileSync(join(local, asset), binary);
      writeFileSync(join(local, "wx-bot-keepalive"), helper);
      const binaryEntry = sha(binary) + "  " + asset + "\n";
      const helperEntry = (mode === "bad-helper" ? "a".repeat(64) : sha(helper)) + "  wx-bot-keepalive\n";
      writeFileSync(join(local, "checksums.txt"), helperEntry + (mode === "missing" ? "" : binaryEntry.repeat(mode === "duplicate" ? 2 : 1)));
      const args = mode === "no-pin" ? [] : ["--version", "v1.2.3"];
      const result = Bun.spawnSync(["bash", join(checkout, "install.sh"), ...args], {
        env: { HOME: home, PATH: `${stub}:/usr/bin:/bin`, WXBOT_ARTIFACT_DIR: local },
      });
      const dest = join(home, ".local/bin/wx-bot");
      if (mode === "valid") {
        expect(result.exitCode).toBe(0);
        expect(readFileSync(dest, "utf-8")).toBe(binary);
        expect(readFileSync(join(home, ".local/bin/wx-bot-keepalive"), "utf-8")).toContain(dest);
      } else {
        expect(result.exitCode).not.toBe(0);
        expect(existsSync(dest)).toBe(false);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

it("configured macOS LaunchAgent handles spaces, quotes, and XML text in paths", () => {
  const cwd = mkdtempSync(join(tmpdir(), "wx-bot-launchd-"));
  try {
    const home = join(cwd, "host & home <x>");
    const prefix = join(home, "bot's files");
    const assets = join(cwd, "assets");
    const stub = join(cwd, "bin");
    mkdirSync(home);
    mkdirSync(assets);
    mkdirSync(stub);
    writeFileSync(join(stub, "uname"), '#!/bin/sh\ncase "$1" in -s) echo Darwin;; -m) echo arm64;; *) exit 2;; esac\n', { mode: 0o755 });
    const asset = assetName("darwin", "arm64");
    const binary = '#!/bin/sh\nif [ "$1" = version ]; then echo "wx-bot v1.2.3"; else printf "%s:%s" "$1" "$WX_TEST_MARKER"; fi\n';
    const helper = '#!/bin/sh\nprintf "%s" "$WXBOT"\n';
    writeFileSync(join(assets, asset), binary);
    writeFileSync(join(assets, "wx-bot-keepalive"), helper);
    writeFileSync(join(assets, "checksums.txt"), sha(binary) + "  " + asset + "\n" + sha(helper) + "  wx-bot-keepalive\n");
    const env = { HOME: home, PATH: stub + ":/usr/bin:/bin", WXBOT_ARTIFACT_DIR: assets };
    const install = Bun.spawnSync(["bash", join(checkout, "install.sh"), "--service", "--version", "v1.2.3", "--prefix", prefix], { env });
    expect(install.stderr.toString()).toBe("");
    expect(install.exitCode).toBe(0);
    const plist = join(home, "Library/LaunchAgents/com.lawrencewzen.wx-bot.plist");
    const check = Bun.spawnSync(["python3", "-c", [
      "import os, plistlib, subprocess, sys",
      "with open(sys.argv[1], 'rb') as f: x = plistlib.load(f)",
      "assert x['RunAtLoad'] is True and x['KeepAlive'] is True",
      "assert x['StandardOutPath'] == os.path.join(os.environ['HOME'], 'Library/Logs/wx-bot.log')",
      "assert x['StandardErrorPath'] == os.path.join(os.environ['HOME'], 'Library/Logs/wx-bot.err')",
      "assert subprocess.check_output(x['ProgramArguments'], text=True) == 'run:fixture'",
    ].join("\n"), plist], { env: { ...env, WX_TEST_MARKER: "fixture" } });
    expect(check.stderr.toString()).toBe("");
    expect(check.exitCode).toBe(0);
    expect(Bun.spawnSync([join(prefix, "bin/wx-bot-keepalive")], { env }).stdout.toString()).toBe(join(prefix, "bin/wx-bot"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const restart of [true, false]) {
  it(`pinned upgrade ${restart ? "restarts an active mock unit by default" : "does not probe the manager with --no-restart"}`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "wx-bot-restart-policy-"));
    try {
      const home = join(cwd, "home");
      const local = join(cwd, "artifacts");
      const stub = join(cwd, "stubs");
      const installedBin = join(home, ".local", "bin");
      for (const dir of [installedBin, local, stub]) mkdirSync(dir, { recursive: true });
      const trace = join(cwd, "manager.log");
      const manager = process.platform === "darwin" ? "launchctl" : "systemctl";
      const stubScript = "#!/bin/sh\n" +
        "printf '%s\\n' \"$*\" >> \"$FIXTURE_MANAGER_LOG\"\n" +
        "case \"$*\" in\n" +
        "  \"--user is-active --quiet wx-bot\"|\"--user restart wx-bot\"|\"list com.lawrencewzen.wx-bot\"|\"kickstart -k gui/\"*\"/com.lawrencewzen.wx-bot\") exit 0 ;;\n" +
        "  *) exit 97 ;;\n" +
        "esac\n";
      writeFileSync(join(stub, manager), stubScript, { mode: 0o755 });
      for (const name of ["curl", "wget", "sudo", "pgrep"]) {
        writeFileSync(join(stub, name), "#!/bin/sh\nprintf 'unexpected: %s\\n' \"$0\" >> \"$FIXTURE_MANAGER_LOG\"\nexit 98\n", { mode: 0o755 });
      }

      const target = join(installedBin, "wx-bot");
      writeFileSync(target, "#!/bin/sh\nprintf 'wx-bot v1.2.2\\n'\n", { mode: 0o755 });
      const musl = process.platform === "linux" && Bun.spawnSync(
        ["/bin/sh", "-c", "ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl"],
      ).exitCode === 0;
      const asset = assetName(process.platform, process.arch, musl);
      const binary = "#!/bin/sh\nprintf 'wx-bot v1.2.3\\n'\n";
      const helper = "#!/bin/sh\nexit 0\n";
      writeFileSync(join(local, asset), binary);
      writeFileSync(join(local, "wx-bot-keepalive"), helper);
      writeFileSync(join(local, "checksums.txt"), `${sha(binary)}  ${asset}\n${sha(helper)}  wx-bot-keepalive\n`);
      const args = ["--version", "v1.2.3"];
      if (!restart) args.push("--no-restart");
      const result = Bun.spawnSync(["bash", join(checkout, "install.sh"), ...args], {
        env: { HOME: home, PATH: `${stub}:/usr/bin:/bin`, WXBOT_ARTIFACT_DIR: local, FIXTURE_MANAGER_LOG: trace },
      });
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      expect(readFileSync(target, "utf-8")).toBe(binary);
      expect(existsSync(join(installedBin, "wx-bot-keepalive"))).toBe(true);
      if (restart) {
        const expected = manager === "launchctl"
          ? `list com.lawrencewzen.wx-bot\nkickstart -k gui/${process.getuid?.()}/com.lawrencewzen.wx-bot\n`
          : "--user is-active --quiet wx-bot\n--user restart wx-bot\n";
        expect(readFileSync(trace, "utf-8")).toBe(expected);
      } else {
        expect(existsSync(trace)).toBe(false);
        expect(result.stdout.toString()).toContain("Skipped service restart (--no-restart)");
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
