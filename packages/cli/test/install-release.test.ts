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
