import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const hosted = process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" &&
  process.env.RUNNER_ENVIRONMENT === "github-hosted";

test.skipIf(!hosted)("compiled CLI recovers a systemd process and its simulated inbox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wx-linux-recovery-"));
  try {
    const binary = join(dir, "wx-bot");
    const compile = Bun.spawnSync([process.execPath, "build", "packages/cli/src/main.ts", "--compile", "--outfile", binary], { cwd: root });
    if (compile.exitCode !== 0) throw new Error(compile.stderr.toString());
    const smoke = Bun.spawn(["python3", "scripts/smoke-linux-recovery.py", binary, "--systemd"], {
      cwd: root, stdout: "inherit", stderr: "inherit", timeout: 55000,
    });
    expect(await smoke.exited).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
