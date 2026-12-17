#!/usr/bin/env python3
"""Boot a disposable QEMU guest twice and assert systemd/SQLite recovery."""
import argparse
import base64
import gzip
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
HOME = "/var/lib/wx-guest"
OS_IMAGE = "ubuntu-24.04-minimal-cloudimg-amd64.img"
IMAGE_BASE = "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261211"
IMAGE_SHA256 = "998917f30f02a11770923b651ee0b8526b54096b375981b4b3d1fbf232e59b60"
OVMF = Path("/usr/share/OVMF")
MARKER = "WX_GUEST_REBOOT_PASS "


def run(*args, **kwargs):
    return subprocess.run([str(a) for a in args], check=True, **kwargs)


def download(url, path):
    run("curl", "--fail", "--silent", "--show-error", "--location",
        "--proto", "=https", "--proto-redir", "=https", "--retry", "2",
        "--connect-timeout", "15", "--max-time", "120", "-o", path, url)


def seed(path, binary, unit, scratch):
    wxunit = unit.read_text().replace("__HOME__", HOME).replace("__USER__", "wxguest")
    if HOME not in wxunit or "__HOME__" in wxunit or "__USER__" in wxunit:
        raise ValueError("expected the repository's Muse systemd unit template (no Muse is used)")
    guest = (ROOT / "guest-reboot-fixture.py").read_text()
    def file(name, data, mode="0644"):
        if isinstance(data, bytes):
            return {"path": name, "permissions": mode, "encoding": "gz+b64",
                    "content": base64.b64encode(gzip.compress(data, mtime=0)).decode()}
        return {"path": name, "permissions": mode, "content": data}
    body = {
        "preserve_hostname": False,
        "hostname": "wx-reboot-ci",
        "ssh_pwauth": False,
        "disable_root": True,
        "manage_etc_hosts": True,
        "write_files": [
            file("/opt/wx-smoke/wx-bot", binary.read_bytes(), "0755"),
            file("/opt/wx-smoke/fixture.py", guest),
            file("/etc/systemd/system/wx-bot.service", wxunit),
            file("/etc/systemd/system/wx-guest-fixture.service", f"""[Unit]
Description=Synthetic local iLink fixture
[Service]
User=wxguest
WorkingDirectory={HOME}
ExecStart=/usr/bin/python3 /opt/wx-smoke/fixture.py server
Restart=on-failure
[Install]
WantedBy=multi-user.target
"""),
            file("/etc/systemd/system/wx-guest-assert.service", """[Unit]
Description=Assert wx-bot boot and persistence
After=wx-bot.service wx-guest-fixture.service
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /opt/wx-smoke/fixture.py audit
StandardOutput=journal+console
StandardError=journal+console
TimeoutStartSec=130
[Install]
WantedBy=multi-user.target
"""),
            file("/opt/wx-smoke/setup.sh", f"""#!/bin/sh
set -eux
useradd --system --home-dir {HOME} --create-home --shell /usr/sbin/nologin wxguest
install -d -o wxguest -g "$(id -gn wxguest)" {HOME}/.local/bin
install -m 0755 /opt/wx-smoke/wx-bot {HOME}/.local/bin/wx-bot
runuser -u wxguest -- /usr/bin/python3 /opt/wx-smoke/fixture.py setup
systemctl daemon-reload
systemctl enable wx-bot.service wx-guest-fixture.service wx-guest-assert.service
printf '%s\\n' 'WX_GUEST_PROVISIONED' > /dev/console
# First boot provisioning. On the next boot no setup/start command runs.
systemctl --no-block start wx-guest-fixture.service wx-bot.service wx-guest-assert.service
""", "0755"),
        ],
        "runcmd": [["/opt/wx-smoke/setup.sh"]],
    }
    (scratch / "user-data").write_text("#cloud-config\n" + json.dumps(body))
    (scratch / "meta-data").write_text("instance-id: wx-bot-reboot-ci\nlocal-hostname: wx-reboot-ci\n")
    (scratch / "network-config").write_text(
        "version: 2\nethernets:\n  fixture:\n    match:\n"
        "      macaddress: '52:54:00:12:34:56'\n    dhcp4: true\n    dhcp6: false\n"
    )
    run("cloud-localds", "--network-config=" + str(scratch / "network-config"),
        path, scratch / "user-data", scratch / "meta-data")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("binary", type=Path, help="compiled Linux amd64 wx-bot")
    p.add_argument("unit", type=Path, help="adapters/muse/wx-bot.service template")
    a = p.parse_args()
    with tempfile.TemporaryDirectory(prefix="wx-guest-reboot-") as tmp:
        work = Path(tmp)
        image = work / OS_IMAGE
        manifest = work / "SHA256SUMS"
        download(IMAGE_BASE + "/SHA256SUMS", manifest)
        download(IMAGE_BASE + "/" + OS_IMAGE, image)
        matches = [line for line in manifest.read_text().splitlines()
                   if len(line.split()) == 2 and line.split()[1].lstrip("*") == OS_IMAGE]
        if len(matches) != 1 or matches[0].split()[0] != IMAGE_SHA256:
            raise RuntimeError("official image checksum differs from the pinned digest")
        print("Ubuntu image SHA256:", matches[0].split()[0], flush=True)
        run("sha256sum", "--strict", "-c", "-", input=matches[0] + "\n", text=True, cwd=work)
        disk = work / "guest.qcow2"
        run("qemu-img", "create", "-f", "qcow2", "-F", "qcow2", "-b", image, disk, "5G")
        varsfile = work / "OVMF_VARS.fd"
        shutil.copyfile(OVMF / "OVMF_VARS_4M.fd", varsfile)
        cidata = work / "seed.img"
        seed(cidata, a.binary, a.unit, work)
        console = work / "guest-console.log"
        try:
            accelerated = os.access("/dev/kvm", os.R_OK | os.W_OK)
            print("Guest acceleration:", "kvm" if accelerated else "tcg", flush=True)
            run("qemu-system-x86_64", "-machine", "q35,accel=" + ("kvm" if accelerated else "tcg"),
                "-cpu", "host" if accelerated else "max",
                "-smp", "2", "-m", "2048", "-display", "none", "-monitor", "none",
                "-serial", f"file:{console}",
                # A guest-only virtual DHCP link lets network-online complete.
                # restrict=on and no forwarding keep the guest off the host and Internet.
                "-netdev", "user,id=fixture,restrict=on",
                "-device", "virtio-net-pci,netdev=fixture,mac=52:54:00:12:34:56",
                "-drive", f"if=pflash,format=raw,readonly=on,file={OVMF / 'OVMF_CODE_4M.fd'}",
                "-drive", f"if=pflash,format=raw,file={varsfile}",
                "-drive", f"if=virtio,format=qcow2,file={disk}",
                "-drive", f"if=virtio,format=raw,readonly=on,file={cidata}",
                timeout=620)
            lines = console.read_text(errors="replace").splitlines()
            payloads = [json.loads(line.split(MARKER, 1)[1]) for line in lines if MARKER in line]
            if len(payloads) != 1:
                raise RuntimeError("guest did not report one verified full reboot")
            data = payloads[0]
            assert data["previous_boot_id"] != data["current_boot_id"]
            assert data["asserted_ids"] == ["qa:71", "qa:72"]
            assert data["last_cursor"] == "qa-cursor-B"
            print(MARKER + json.dumps(data, sort_keys=True), flush=True)
        except BaseException:
            if console.exists():
                bootlog = console.read_text(errors="replace").splitlines()
                for line in bootlog:
                    if any(x in line for x in ("WX_GUEST_", "Traceback", "RuntimeError", "cloud-init", "wx-guest-assert")):
                        print(line, flush=True)
                print("\n".join(bootlog[-120:]), flush=True)
            raise


if __name__ == "__main__":
    main()
