import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectMedia } from "../src/media-inventory.ts";
import { cmdMedia } from "../src/cmd/media.ts";

const now = Date.UTC(2026, 10, 10);
const day = 86_400_000;

test("metadata only: buckets files by mtime, skips adjacent trees and symlinks", () => {
  const temp = mkdtempSync(join(tmpdir(), "wx-media-test-"));
  try {
    const root = join(temp, "media");
    const date = join(root, "synthetic-binding", "20261101");
    const outside = join(temp, "outside");
    mkdirSync(date, { recursive: true });
    mkdirSync(outside);
    const leaf = join(date, "synthetic-old.jpg");
    const atCutoff = join(date, "synthetic-at-cutoff.bin");
    writeFileSync(leaf, "old");
    writeFileSync(atCutoff, "boundary");
    utimesSync(leaf, new Date(now - 31 * day), new Date(now - 31 * day));
    utimesSync(atCutoff, new Date(now - 30 * day), new Date(now - 30 * day));
    writeFileSync(join(outside, "secret-name"), "outside");
    symlinkSync(join(outside, "secret-name"), join(date, "link"));
    symlinkSync(outside, join(root, "symlink-binding"), "dir");
    mkdirSync(join(date, "unexpected-dir"));
    writeFileSync(join(date, "unexpected-dir", "hidden"), "skip");
    const r = inspectMedia(root, 30, 100, now);
    expect(r).toMatchObject({
      read_only: true, root_status: "present", complete: true,
      older: { files: 1, logical_bytes: "3" },
      newer: { files: 1, logical_bytes: "8" },
      total: { files: 2, logical_bytes: "11" },
      skipped: { symlinks: 2, different_device: 0, outside_layout: 1 },
    });
    expect(JSON.stringify(r)).not.toContain("synthetic-");
    expect(JSON.stringify(r)).not.toContain(temp);
    expect(inspectMedia(root, 30, 1, now)).toMatchObject({
      complete: false, truncated: true, entries_inspected: 1,
    });
    expect(inspectMedia(join(temp, "not-created"), 30, 100, now)).toMatchObject({
      root_status: "missing", complete: true, total: { files: 0, logical_bytes: "0" },
    });
    expect(inspectMedia(join(root, "symlink-binding"), 30, 100, now)).toMatchObject({
      root_status: "unavailable", complete: false, total: { files: 0, logical_bytes: "0" },
    });
  } finally { rmSync(temp, { force: true, recursive: true }); }
});

test("unreadable directories are incomplete with no path in results", () => {
  const r = inspectMedia("/synthetic", 30, 10, now, {
    stat: () => ({ dev: 1n, size: 0n, mtimeMs: 0n, isDirectory: () => true,
      isFile: () => false, isSymbolicLink: () => false }),
    open: () => { throw Object.assign(new Error("private path"), { code: "EACCES" }); },
  });
  expect(r).toMatchObject({ complete: false, metadata_errors: 1, root_status: "present" });
  expect(JSON.stringify(r)).not.toContain("private path");
});

test("media inspect selects configured media path, never opens inbox, and exits nonzero on an incomplete scan", () => {
  const temp = mkdtempSync(join(tmpdir(), "wx-media-cmd-"));
  const origLog = console.log;
  try {
    const media = join(temp, "media");
    const date = join(media, "synthetic", "20261101");
    const cfg = join(temp, "config.json");
    mkdirSync(date, { recursive: true });
    writeFileSync(join(date, "sample-name"), "sample");
    writeFileSync(cfg, JSON.stringify({ state_dir: join(temp, "absent-state"), media_dir: media }));
    const out: string[] = [];
    console.log = (v) => out.push(String(v));
    expect(cmdMedia(cfg, ["inspect"], now)).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({ total: { files: 1, logical_bytes: "6" } });
    expect(out[0]).not.toContain("sample-name");
    expect(cmdMedia(cfg, ["inspect", "--max-entries", "1"], now)).toBe(1);
    expect(JSON.parse(out[1]!)).toMatchObject({ truncated: true, complete: false });
  } finally {
    console.log = origLog;
    rmSync(temp, { force: true, recursive: true });
  }
});
