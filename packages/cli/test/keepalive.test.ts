import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("../../../deploy/keepalive.sh", import.meta.url).pathname;

test.skipIf(process.platform !== "linux" || !Bun.which("flock"))("keepalive uses only the explicitly selected active unit; missing programs never trigger an installer", async () => {
  const home = mkdtempSync(join(tmpdir(), "wx-keepalive-"));
  const wxbot = join(home, "wx-bot");
  const log = join(home, "log");
  const runner = async (state: string, code: number, owner?: string, fail?: string) => {
    writeFileSync(log, "");
    const env = { HOME: home, PATH: home + ":/usr/bin:/bin", WXBOT: wxbot, LOG: log, STATE: state, CODE: String(code), FAIL: fail ?? "", ...(owner ? { WXBOT_SUPERVISOR: owner } : {}) };
    const proc = Bun.spawn(["sh", script], { env, stdout: "pipe", stderr: "pipe" });
    const [output, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(err).toBe("");
    expect(output.trim().split("\n")).toHaveLength(1);
    return { output: output.trim(), exit, calls: readFileSync(log, "utf8").trim() };
  };
  try {
    writeFileSync(join(home, "systemctl"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LOG"\ncase "$*" in\n *"$FAIL"*) [ -z "$FAIL" ] || exit 1 ;;\nesac\ncase "$*" in *MainPID*) echo 123 ;; esac\n', { mode: 0o700 });
    writeFileSync(join(home, "curl"), '#!/bin/sh\necho download >> "$LOG"\nexit 1\n', { mode: 0o700 });
    writeFileSync(join(home, "pkill"), '#!/bin/sh\necho pkill >> "$LOG"\nexit 1\n', { mode: 0o700 });
    writeFileSync(join(home, "nohup"), '#!/bin/sh\necho nohup >> "$LOG"\nexit 1\n', { mode: 0o700 });
    expect(await runner("", 0)).toMatchObject({ exit: 1, calls: "" });
    writeFileSync(wxbot, '#!/bin/sh\n[ "$2" = --recovery-check ] || exit 2\nprintf "%s\\n" "$STATE"\nexit "$CODE"\n', { mode: 0o700 });
    expect(await runner("ready", 0)).toEqual({ output: "ok", exit: 0, calls: "" });
    expect(await runner("starting", 3)).toMatchObject({ exit: 0, calls: "" });
    expect(await runner("failing", 3)).toMatchObject({ exit: 0, calls: "" });
    expect(await runner("not_running", 5, "systemd-user")).toMatchObject({ exit: 1, calls: "" });
    expect(await runner("login_expired", 6, "systemd-user")).toMatchObject({ exit: 1, calls: "" });
    expect(await runner("stalled", 4)).toMatchObject({ exit: 1, calls: "" });
    expect(await runner("stalled", 4, "systemd-user", "is-active")).toMatchObject({ exit: 1, calls: "--user --quiet is-active wx-bot.service" });
    expect(await runner("stalled", 4, "systemd-user")).toMatchObject({ exit: 0, calls: "--user --quiet is-active wx-bot.service\n--user show --property=MainPID --value wx-bot.service\n--user try-restart wx-bot.service" });
    expect(await runner("stalled", 4, "systemd-system", "try-restart")).toMatchObject({ exit: 1, calls: "--quiet is-active wx-bot.service\nshow --property=MainPID --value wx-bot.service\ntry-restart wx-bot.service" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
