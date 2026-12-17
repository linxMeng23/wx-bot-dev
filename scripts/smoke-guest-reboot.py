#!/usr/bin/env python3
"""Boot a disposable QEMU guest twice and assert systemd/SQLite recovery."""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile

from guest_cloud_init_diagnostics import print_cloud_init_diagnostics

ROOT = Path(__file__).resolve().parent
HOME = "/var/lib/wx-guest"
OS_IMAGE = "ubuntu-24.04-minimal-cloudimg-amd64.img"
IMAGE_BASE = "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261211"
IMAGE_SHA256 = "998917f30f02a11770923b651ee0b8526b54096b375981b4b3d1fbf232e59b60"
OVMF = Path("/usr/share/OVMF")
MARKER = "WX_GUEST_REBOOT_PASS "
PROBE_MARKER = "WX_GUEST_CLOUD_INIT_PROBE_PASS"
PAYLOAD_LABEL = "WXGUESTBIN"
MAX_USER_DATA_BYTES = 64 * 1024


def run(*args, **kwargs):
    return subprocess.run([str(a) for a in args], check=True, **kwargs)


def download(url, path):
    run("curl", "--fail", "--silent", "--show-error", "--location",
        "--proto", "=https", "--proto-redir", "=https", "--retry", "2",
        "--connect-timeout", "15", "--max-time", "120", "-o", path, url)


def payload_image(path, binary, scratch):
    staging = scratch / "payload"
    staging.mkdir()
    staged = staging / "wx-bot"
    shutil.copyfile(binary, staged)
    with staged.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    run("genisoimage", "-quiet", "-R", "-V", PAYLOAD_LABEL, "-o", path, staging)
    print(f"Guest payload bytes: {staged.stat().st_size}; SHA256: {digest}", flush=True)
    return digest


def full_setup(unit, digest):
    wxunit = unit.read_text().replace("__HOME__", HOME).replace("__USER__", "wxguest")
    if HOME not in wxunit or "__HOME__" in wxunit or "__USER__" in wxunit:
        raise ValueError("expected the repository's Muse systemd unit template (no Muse is used)")
    guest = (ROOT / "guest-reboot-fixture.py").read_text()

    def file(name, data, mode="0644"):
        return {"path": name, "permissions": mode, "content": data}

    return {
        "write_files": [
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
payload=/run/wx-smoke-payload
device=/dev/disk/by-label/{PAYLOAD_LABEL}
mkdir -p "$payload"
udevadm settle --timeout=15 --exit-if-exists="$device"
mount -t iso9660 -o ro,nodev,nosuid,noexec "$device" "$payload"
trap 'umount "$payload"' EXIT
printf '%s  %s\\n' '{digest}' "$payload/wx-bot" | sha256sum --strict -c -
useradd --system --home-dir {HOME} --create-home --shell /usr/sbin/nologin wxguest
install -d -o wxguest -g "$(id -gn wxguest)" {HOME}/.local/bin
install -m 0755 "$payload/wx-bot" {HOME}/.local/bin/wx-bot
umount "$payload"
trap - EXIT
printf '%s\\n' 'WX_GUEST_PAYLOAD_VERIFIED' > /dev/console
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


def seed(path, scratch, setup=None):
    body = {
        "preserve_hostname": False,
        "hostname": "wx-reboot-ci",
        "ssh_pwauth": False,
        "disable_root": True,
        "manage_etc_hosts": True,
    }
    if setup is None:
        body["runcmd"] = [["sh", "-ec", "boot_id=$(cat /proc/sys/kernel/random/boot_id); "
                            f"printf '%s %s\\n' '{PROBE_MARKER}' \"$boot_id\" > /dev/console; "
                            "systemctl --no-block poweroff"]]
    else:
        body.update(setup)
    user_data = ("#cloud-config\n" + json.dumps(body)).encode()
    if len(user_data) > MAX_USER_DATA_BYTES:
        raise ValueError("NoCloud user-data must stay below 64 KiB; keep binaries off the seed")
    print(f"NoCloud user-data bytes: {len(user_data)}", flush=True)
    (scratch / "user-data").write_bytes(user_data)
    (scratch / "meta-data").write_text("instance-id: wx-bot-reboot-ci\nlocal-hostname: wx-reboot-ci\n")
    (scratch / "network-config").write_text(
        "version: 2\nethernets:\n  fixture:\n    match:\n"
        "      macaddress: '52:54:00:12:34:56'\n    dhcp4: true\n    dhcp6: false\n"
    )
    run("cloud-localds", "--network-config=" + str(scratch / "network-config"),
        path, scratch / "user-data", scratch / "meta-data")


def reboot_evidence(lines):
    payloads = [json.loads(line.split(MARKER, 1)[1]) for line in lines if MARKER in line]
    if len(payloads) != 1:
        raise RuntimeError("guest did not report one verified full reboot")
    data = payloads[0]
    if (data["previous_boot_id"] == data["current_boot_id"]
            or data["asserted_ids"] != ["qa:71", "qa:72"]
            or data["last_cursor"] != "qa-cursor-B"
            or data["first_poll_cursor"] != "qa-cursor-A"
            or type(data["pending_before_replay"]) is not int
            or data["pending_before_replay"] != 1):
        raise RuntimeError("guest reboot evidence did not establish persistence before replay")
    return data


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("binary", nargs="?", type=Path, help="compiled Linux amd64 wx-bot")
    p.add_argument("unit", nargs="?", type=Path, help="adapters/muse/wx-bot.service template")
    p.add_argument("--probe-only", action="store_true",
                   help="boot with a tiny NoCloud seed, without wx-bot or reboot claims")
    a = p.parse_args()
    if a.probe_only and (a.binary is not None or a.unit is not None):
        p.error("--probe-only does not take binary or unit arguments")
    if not a.probe_only and (a.binary is None or a.unit is None):
        p.error("the full reboot check requires both binary and unit")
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
        payload = None
        setup = None
        if not a.probe_only:
            payload = work / "payload.iso"
            setup = full_setup(a.unit, payload_image(payload, a.binary, work))
        seed(cidata, work, setup)
        console = work / "guest-console.log"
        try:
            accelerated = os.access("/dev/kvm", os.R_OK | os.W_OK)
            print("Guest acceleration:", "kvm" if accelerated else "tcg", flush=True)
            payload_drive = ("-drive", f"if=virtio,format=raw,readonly=on,file={payload}") if payload else ()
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
                *payload_drive, timeout=180 if a.probe_only else 620)
            lines = console.read_text(errors="replace").splitlines()
            if a.probe_only:
                probe_pattern = rf"{PROBE_MARKER} ([0-9a-f]{{8}}-(?:[0-9a-f]{{4}}-){{3}}[0-9a-f]{{12}})"
                markers = [re.fullmatch(probe_pattern, line.strip()) for line in lines]
                boot_ids = [match[1] for match in markers if match is not None]
                if len(boot_ids) != 1 or any(MARKER in line for line in lines):
                    raise RuntimeError("guest did not report one verified cloud-init probe")
                print(f"{PROBE_MARKER} {boot_ids[0]} (cloud-init only; wx-bot and reboot untested)", flush=True)
                return
            print(MARKER + json.dumps(reboot_evidence(lines), sort_keys=True), flush=True)
        except BaseException:
            if console.exists():
                bootlog = console.read_text(errors="replace").splitlines()
                for line in bootlog:
                    if any(x in line for x in ("WX_GUEST_", "Traceback", "RuntimeError", "cloud-init", "wx-guest-assert")):
                        print(line, flush=True)
                print("\n".join(bootlog[-120:]), flush=True)
            try:
                print_cloud_init_diagnostics(disk, work)
            except Exception:
                print("guest diag: unexpected diagnostic error", flush=True)
            raise


if __name__ == "__main__":
    main()
