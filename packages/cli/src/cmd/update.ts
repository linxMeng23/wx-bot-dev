// wx-bot update: replace this binary with a GitHub release and restart the service.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { FlagError, parseFlags, usageLines } from "../flags.ts";



const SPEC = {
  check: { type: "bool", usage: "compare the pinned release tag with the installed version" },
  version: { type: "string", usage: "required pinned release tag (e.g. v0.4.0); also for rollback", default: "" },
  "no-restart": { type: "bool", usage: "do not restart a running wx-bot service" },
} as const;

const USAGE = `usage: wx-bot update --version vX.Y.Z [--check] [--no-restart]

Downloads from the explicitly configured WXBOT_RELEASE_BASE HTTPS mirror,
verifies the pinned release checksums and replaces this
binary and restarts a running wx-bot service. Config, login state and inbox
are kept.
${usageLines(SPEC)}`;

type Semver = [number, number, number];
export function parseSemver(v: string): Semver | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}
export function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** Release asset name for this machine. */
export function assetName(platform = process.platform, arch = process.arch, musl = isMusl()): string {
  const os = platform === "darwin" ? "darwin" : "linux";
  const a = arch === "arm64" ? "arm64" : "amd64";
  return `wx-bot_${os}_${a}${os === "linux" && musl ? "_musl" : ""}`;
}

function isMusl(): boolean {
  if (process.platform !== "linux") return false;
  try {
    return readdirSync("/lib").some((f) => f.startsWith("ld-musl-"));
  } catch {
    return false;
  }
}

/** True when running as a `bun build --compile` executable (not `bun main.ts`). */
function isCompiled(): boolean {
  return Bun.main.startsWith("/$bunfs/");
}

export function releaseBase(value: string | undefined): string {
  if (!value) throw new Error("no release source configured; use a checked local artifact with install.sh or set WXBOT_RELEASE_BASE");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("WXBOT_RELEASE_BASE must be an HTTPS release base URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("WXBOT_RELEASE_BASE must be an HTTPS release base URL without credentials, query, or fragment");
  }
  return url.href.replace(/\/+$/, "");
}

export function assetChecksum(sums: string, asset: string): string {
  const rows = sums.split("\n").map((line) => line.trim().split(/\s+/))
    .filter(([, filename]) => filename?.replace(/^\*/, "") === asset);
  if (rows.length !== 1 || rows[0]?.length !== 2 || !/^[a-f\d]{64}$/i.test(rows[0][0] ?? "")) {
    throw new Error(`checksums.txt must have exactly one valid entry for ${asset}`);
  }
  return rows[0][0]!.toLowerCase();
}

async function download(url: string): Promise<Uint8Array> {
  const resp = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10 * 60_000) });
  if (!resp.ok) throw new Error(`download ${url}: HTTP ${resp.status}`);
  return new Uint8Array(await resp.arrayBuffer());
}

export const KEEPALIVE_ASSET = "wx-bot-keepalive";

/** Point the keepalive script's default binary path at where wx-bot is installed. */
export function keepaliveFor(script: string, binary: string): string {
  const quoted = "'" + binary.replaceAll("'", "'\\''") + "'";
  // Assign the default before the helper runs; do not interpolate a path
  // inside that helper's existing shell source. An explicit WXBOT still wins.
  return "#!/bin/sh\nWXBOT=\u0024{WXBOT:-" + quoted + "}\n" + script;
}

function writeKeepalive(script: string, binary: string): string {
  const dest = join(dirname(binary), KEEPALIVE_ASSET);
  const tmp = `${dest}.new.${process.pid}`;
  try {
    writeFileSync(tmp, keepaliveFor(script, binary), { mode: 0o755 });
    chmodSync(tmp, 0o755);
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
  return dest;
}

const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

/** Restart a running wx-bot service; returns a message for the user. */
export function restartService(): string {
  if (process.platform === "linux") {
    if (run("systemctl", ["--user", "is-active", "--quiet", "wx-bot"]).status === 0) {
      return run("systemctl", ["--user", "restart", "wx-bot"]).status === 0
        ? "restarted systemd user service wx-bot"
        : "could not restart: run `systemctl --user restart wx-bot`";
    }
    if (run("systemctl", ["is-active", "--quiet", "wx-bot"]).status === 0) {
      const asRoot = process.getuid?.() === 0;
      const r = asRoot ? run("systemctl", ["restart", "wx-bot"]) : run("sudo", ["-n", "systemctl", "restart", "wx-bot"]);
      return r.status === 0 ? "restarted systemd service wx-bot" : "the systemd service wx-bot is running; restart it: sudo systemctl restart wx-bot";
    }
  }
  if (process.platform === "darwin" && run("launchctl", ["list", "com.lawrencewzen.wx-bot"]).status === 0) {
    const uid = process.getuid?.() ?? 0;
    return run("launchctl", ["kickstart", "-k", `gui/${uid}/com.lawrencewzen.wx-bot`]).status === 0
      ? "restarted launchd service com.lawrencewzen.wx-bot"
      : "could not restart: run `launchctl kickstart -k gui/$(id -u)/com.lawrencewzen.wx-bot`";
  }
  const others = run("pgrep", ["-f", "wx-bot.* run( |$)"]).stdout.split("\n").filter((p) => p && Number(p) !== process.pid);
  if (others.length > 0) return "a `wx-bot run` process is running outside a service manager; restart it to use the new version";
  return "no running wx-bot service found; start it as usual";
}

export async function cmdUpdate(current: string, args: string[]): Promise<number> {
  let v: { check: boolean; version: string; "no-restart": boolean };
  try {
    const p = parseFlags(args, SPEC);
    if (p.rest.length) throw new FlagError(`unexpected argument: ${p.rest[0]}`);
    v = p.values as typeof v;
  } catch (err) {
    if (err instanceof FlagError && err.message !== "help") console.error(err.message);
    console.error(USAGE);
    return 2;
  }

  const tag = v.version;
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    return console.error("wx-bot update: --version vX.Y.Z is required"), 2;
  }
  if (v.check) {
    const cur = parseSemver(current);
    const pinned = parseSemver(tag)!;
    const relation = cur ? Math.sign(compareSemver(pinned, cur)) : tag === current ? 0 : null;
    console.log(`installed: ${current}; requested: ${tag}${relation === null ? "" : relation > 0 ? " (newer)" : relation < 0 ? " (older)" : " (same)"}; artifacts not checked`);
    return 0;
  }
  let releases: string;
  try { releases = releaseBase(process.env.WXBOT_RELEASE_BASE); }
  catch (err) { return console.error(`wx-bot update: ${(err as Error).message}`), 1; }
  if (!isCompiled()) {
    console.error("wx-bot update: this is not an installed wx-bot binary (running from source?); use install.sh instead");
    return 1;
  }

  const target = process.execPath;
  const asset = assetName();
  const base = `${releases}/download/${encodeURIComponent(tag)}`;
  console.log(`downloading ${asset} ${tag}`);
  let bin: Uint8Array;
  let keepalive: string;
  try {
    const sums = new TextDecoder().decode(await download(`${base}/checksums.txt`));
    const want = assetChecksum(sums, asset);
    const keepaliveChecksum = assetChecksum(sums, KEEPALIVE_ASSET);
    bin = await download(`${base}/${asset}`);
    const got = createHash("sha256").update(bin).digest("hex");
    if (got !== want) throw new Error(`sha256 mismatch for ${asset}`);
    const helper = await download(`${base}/${KEEPALIVE_ASSET}`);
    if (createHash("sha256").update(helper).digest("hex") !== keepaliveChecksum) {
      throw new Error(`sha256 mismatch for ${KEEPALIVE_ASSET}`);
    }
    keepalive = new TextDecoder("utf-8", { fatal: true }).decode(helper);
  } catch (err) {
    return console.error(`wx-bot update: ${(err as Error).message}`), 1;
  }

  const tmp = join(dirname(target), `.wx-bot.new.${process.pid}`);
  try {
    writeFileSync(tmp, bin, { mode: 0o755 });
    chmodSync(tmp, 0o755);
    const check = run(tmp, ["version"]);
    if (check.status !== 0) throw new Error(`the downloaded binary does not run here: ${(check.stderr || check.stdout).trim()}`);
    const installed = /^wx-bot\s+(\S+)/.exec(check.stdout.trim())?.[1];
    if (installed !== tag && installed !== tag.slice(1)) throw new Error(`artifact version does not match ${tag}`);
    // Atomic swap; a running binary cannot be overwritten in place on Linux.
    renameSync(tmp, target);
  } catch (err) {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
    const e = err as NodeJS.ErrnoException;
    const hint = e.code === "EACCES" || e.code === "EPERM" ? ` (no permission to write ${dirname(target)}; rerun with sudo)` : "";
    return console.error(`wx-bot update: ${e.message}${hint}`), 1;
  }
  console.log(`wx-bot updated: ${current} -> ${tag} (${target})`);
  try {
    console.log(`updated ${writeKeepalive(keepalive, target)}`);
  } catch (err) {
    return console.error(`wx-bot update: binary installed but keepalive not updated; service was not restarted: ${(err as Error).message}`), 1;
  }
  console.log("Config, login state and inbox are unchanged; no need to scan the QR code again.");
  if (!v["no-restart"]) console.log(restartService());
  return 0;
}
