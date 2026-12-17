"""Test the locally built Docker image on a disposable GitHub-hosted Linux runner."""

import http.server
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid

if (
    sys.platform != "linux"
    or os.environ.get("GITHUB_ACTIONS") != "true"
    or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
):
    raise SystemExit("Run on a disposable GitHub-hosted Linux runner with local image wx-bot:ci")

IMAGE = "wx-bot:ci"
CONFIG = "/etc/wx-bot/config.json"
PREFIX = f"wx-bot-ci-{uuid.uuid4().hex[:12]}"
VOLUMES = {purpose: f"{PREFIX}-{purpose}" for purpose in ("state", "empty", "media")}
calls = []
history = threading.Lock()


def received():
    with history:
        return list(calls)


class Stub(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if not self.path.endswith("/getupdates"):
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with history:
            calls.append(body.get("get_updates_buf"))
        # Pace the loop so replay is tested without a tight busy loop.
        time.sleep(0.05)
        data = json.dumps({
            "get_updates_buf": "fixture-cursor",
            "msgs": [{
                "message_id": 73,
                "from_user_id": "wxid_docker_fixture",
                "context_token": "fixture-context",
                "item_list": [{"type": 1, "text_item": {"text": "docker fixture message"}}],
            }],
        }).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass


def docker(*args, required=True, stdin=None):
    result = subprocess.run(
        ["docker", *args], input=stdin, text=True, capture_output=True, timeout=20
    )
    if required and result.returncode:
        raise RuntimeError(f"docker {args[:2]} failed: {result.stderr.strip()}")
    return result


def eventually(fn, label, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if fn():
            return
        time.sleep(0.15)
    raise RuntimeError(f"timed out: {label}")


def run_smoke(config_path, cursor_port):
    names = []
    created_volumes = []
    config_mount = f"type=bind,src={config_path},dst={CONFIG},readonly"

    def mounts(state):
        return [
            "--mount", f"type=volume,src={VOLUMES[state]},dst=/state",
            "--mount", f"type=volume,src={VOLUMES['media']},dst=/media",
        ]

    def cli(name, *args, required=True):
        return docker(
            "exec", name, "wx-bot", "--config", CONFIG, *args, required=required
        )

    def launch(suffix, state):
        name = f"{PREFIX}-{suffix}"
        names.append(name)
        # Host networking lets the Linux runner's loopback stub remain private;
        # no port is published and neither service binds a non-loopback address.
        docker(
            "run", "--pull", "never", "--detach", "--name", name,
            "--network", "host", "--mount", config_mount,
            *mounts(state), IMAGE,
        )
        return name

    def expect_health(name, code, detail):
        result = cli(name, "health", "--recovery-check", required=False)
        return (result.returncode, result.stdout.strip()) == (code, detail)

    def event_count(name):
        return int(cli(name, "inbox", "count").stdout.strip())

    def pull(name):
        return json.loads(cli(name, "inbox", "pull", "--lease", "5m").stdout)["events"]

    try:
        docker("image", "inspect", IMAGE)
        for volume in VOLUMES.values():
            docker("volume", "create", volume)
            created_volumes.append(volume)
        session = json.dumps({
            "bot_token": "synthetic-only",
            "base_url": f"http://127.0.0.1:{cursor_port}",
            "ilink_user_id": "wxid_docker_fixture",
            "ilink_bot_id": "docker-fixture",
            "created_at": "2000-01-01T00:00:00Z",
        })
        docker(
            "run", "--pull", "never", "--rm", "--interactive", "--network", "none",
            *mounts("state"), "--entrypoint", "/bin/sh", IMAGE,
            "-ec", "umask 077; mkdir -p /state/fixture; cat > /state/fixture/session.json",
            stdin=session,
        )

        first = launch("first", "state")
        eventually(lambda: expect_health(first, 0, "ready"), "first container ready")
        eventually(lambda: event_count(first) == 1, "one pending fixture event")
        cursor = docker("exec", first, "cat", "/state/fixture/cursor").stdout
        assert cursor == "fixture-cursor"
        # Leave the event pending, proving the second container opens the same SQLite inbox.
        docker("kill", "--signal=KILL", first)
        docker("rm", first)
        samples_before_restart = len(received())

        second = launch("second", "state")
        eventually(lambda: expect_health(second, 0, "ready"), "replacement ready")
        eventually(lambda: len(received()) >= samples_before_restart + 3, "replacement polls")
        observed_after_restart = received()[samples_before_restart:]
        assert set(observed_after_restart) == {"fixture-cursor"}, observed_after_restart
        events = pull(second)
        assert len(events) == 1 and events[0]["text"] == "docker fixture message", events
        event_id = events[0]["event_id"]
        assert json.loads(cli(second, "inbox", "ack", event_id).stdout) == {"acked": 1}
        after_ack = len(received())
        eventually(lambda: len(received()) >= after_ack + 3, "deliberate replay after ACK")
        assert event_count(second) == 0, "the repeated event ID must not enqueue again"
        docker("stop", "--timeout", "3", second)
        docker("rm", second)

        # Explicit new state volume, same image/default command, and no seed.
        no_session = launch("no-session", "empty")
        eventually(lambda: expect_health(no_session, 6, "login_required"), "fresh volume login required")
        poll_count = len(received())
        assert event_count(no_session) == 0
        time.sleep(0.25)
        assert len(received()) == poll_count, "a replacement with no login must not poll"
        assert docker(
            "exec", no_session, "test", "!", "-f", "/state/fixture/session.json",
            required=False,
        ).returncode == 0, "a replacement must not manufacture a login session"
        print("PASS: Docker replacement retained cursor and inbox, suppressed ACKed replay, "
              "and an empty volume required login without polling")
    except Exception:
        for name in names:
            log = docker("logs", "--tail", "20", name, required=False)
            if log.returncode == 0:
                print(log.stdout + log.stderr, file=sys.stderr)
        raise
    finally:
        for name in names:
            docker("rm", "-f", "-v", name, required=False)
        for volume in created_volumes:
            docker("volume", "rm", volume, required=False)


def main():
    with tempfile.TemporaryDirectory(prefix=PREFIX) as temp:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            api_port = sock.getsockname()[1]
        config = Path(temp) / "config.json"
        config.write_text(json.dumps({
            "state_dir": "/state",
            "media_dir": "/media",
            "local_api": {"listen": f"127.0.0.1:{api_port}", "token": ""},
            "bindings": [{"name": "fixture", "delivery": "pull"}],
        }), encoding="utf-8")
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                run_smoke(config, server.server_port)
            finally:
                server.shutdown()
                thread.join(timeout=2)


if __name__ == "__main__":
    main()
