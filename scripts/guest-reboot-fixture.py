#!/usr/bin/env python3
"""Synthetic fixture; executed only inside the offline guest."""
import http.server
import json
import os
from pathlib import Path
import subprocess
import sys
import time

HOME = Path("/var/lib/wx-guest")
CFG = HOME / ".config/wx-bot/config.json"
BINDING = HOME / "state/qa"
BOOT = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
FIRST = HOME / "boot-one.json"
FIRST_POLL = HOME / "boot-two-first-poll.json"
RELEASE_REPLAY = HOME / "boot-two-release"
PID = ["systemctl", "show", "wx-bot.service", "--property=MainPID", "--value"]
LOCAL = ["runuser", "-u", "wxguest", "--", str(HOME / ".local/bin/wx-bot"),
         "--config", str(CFG)]
MARKER = "WX_GUEST_REBOOT_PASS "


def save(path, value):
    tmp = path.with_suffix(".temporary")
    tmp.write_text(value)
    tmp.replace(path)


def setup():
    CFG.parent.mkdir(parents=True)
    BINDING.mkdir(parents=True)
    CFG.write_text(json.dumps({"state_dir": str(BINDING.parent),
                              "media_dir": str(HOME / "media"),
                              "local_api": {"listen": "127.0.0.1:18790", "token": ""},
                              "bindings": [{"name": "qa", "delivery": "pull"}]}))
    (BINDING / "session.json").write_text(json.dumps(
        {"bot_token": "synthetic", "base_url": "http://127.0.0.1:18791",
         "ilink_user_id": "wxid_qa", "ilink_bot_id": "synthetic", "created_at": "2020-01-01T00:00:00Z"}))


def poll_response(request):
    second = FIRST.exists() and json.loads(FIRST.read_text())["boot_id"] != BOOT
    if second and not FIRST_POLL.exists():
        save(FIRST_POLL, json.dumps({"boot_id": BOOT, "cursor": request.get("get_updates_buf")}))
    # No replay may reconstruct a lost inbox before audit has checked persisted state.
    released = second and RELEASE_REPLAY.exists() and RELEASE_REPLAY.read_text() == BOOT
    ids = (71, 72) if released else (() if second else (71,))
    messages = [{"message_id": n, "create_time_ms": 1760000000000,
                 "from_user_id": "wxid_qa", "context_token": "synthetic",
                 "item_list": [{"type": 1, "text_item": {"text": f"synthetic-{n}"}}]} for n in ids]
    return {"get_updates_buf": "qa-cursor-B" if released else "qa-cursor-A", "msgs": messages}


def server():
    class Stub(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            return

        def do_POST(self):
            if not self.path.endswith("/getupdates"):
                self.send_error(404)
                return
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            time.sleep(0.15)
            payload = json.dumps(poll_response(request)).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            try:
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                pass
    http.server.HTTPServer(("127.0.0.1", 18791), Stub).serve_forever()


def cmd(*args, ok=True):
    return subprocess.run([*LOCAL, *args], capture_output=True, text=True, check=ok, timeout=6)


def until(check, name, timeout=75):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if check():
            return
        time.sleep(0.25)
    raise RuntimeError(f"timeout waiting for {name}")


def audit():
    # Nothing in this unit requests startup of wx-bot or changes its enablement.
    assert subprocess.check_output(["systemctl", "is-enabled", "wx-bot.service"],
                                   text=True).strip() == "enabled"
    second = FIRST.exists()
    cursor = BINDING / "cursor"

    def ready(expected):
        pid = subprocess.check_output(PID, text=True).strip()
        if not pid.isdigit() or pid == "0" or not cursor.is_file() or cursor.read_text() != expected:
            return False
        result = cmd("health", "--recovery-check", "--expected-pid", pid, ok=False)
        return (result.returncode, result.stdout.strip()) == (0, "ready")
    until(lambda: ready("qa-cursor-A"), "boot-time wx-bot readiness and cursor A")
    if not second:
        until(lambda: cmd("inbox", "count").stdout.strip() == "1", "first-boot queue depth")
        save(FIRST, json.dumps({"boot_id": BOOT, "previous_cursor": "qa-cursor-A", "pending": 1}))
        os.sync()
        print("WX_GUEST_BOOT_ONE retained one pending event before reboot", flush=True)
        subprocess.run(["systemctl", "--no-block", "reboot"], check=True, timeout=10)
        return

    previous = json.loads(FIRST.read_text())
    assert previous["boot_id"] != BOOT and previous["previous_cursor"] == "qa-cursor-A"
    assert previous["pending"] == 1
    first_poll = json.loads(FIRST_POLL.read_text()) if FIRST_POLL.exists() else None
    assert first_poll == {"boot_id": BOOT, "cursor": "qa-cursor-A"}, f"unexpected first reboot poll: {first_poll}"
    pending = cmd("inbox", "count").stdout.strip()
    assert pending == "1", f"persisted inbox lost or changed before replay: depth {pending}"
    save(RELEASE_REPLAY, BOOT)
    until(lambda: ready("qa-cursor-B"), "post-replay readiness and cursor B", timeout=25)
    until(lambda: cmd("inbox", "count").stdout.strip() == "2", "queue depth after replay", timeout=25)
    events = json.loads(cmd("inbox", "pull", "--lease", "15s").stdout)["events"]
    ids = sorted(e["event_id"] for e in events)
    assert ids == ["qa:71", "qa:72"], ids
    for event_id in ids:
        assert json.loads(cmd("inbox", "ack", event_id).stdout)["acked"] == 1
    assert cmd("inbox", "count").stdout.strip() == "0"
    print(MARKER + json.dumps({"previous_boot_id": previous["boot_id"],
                               "current_boot_id": BOOT, "asserted_ids": ids,
                               "last_cursor": "qa-cursor-B", "first_poll_cursor": first_poll["cursor"],
                               "pending_before_replay": int(pending)}), flush=True)
    subprocess.run(["systemctl", "--no-block", "poweroff"], check=True, timeout=10)


if __name__ == "__main__":
    {"setup": setup, "server": server, "audit": audit}[sys.argv[1]]()
