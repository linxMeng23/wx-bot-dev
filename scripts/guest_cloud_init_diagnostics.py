"""Read bounded cloud-init diagnostics from a stopped synthetic CI guest."""

from pathlib import Path
import re
import shutil
import subprocess
import tempfile

_LOG_PATHS = (
    "/var/log/cloud-init.log",
    "/var/log/cloud-init-output.log",
    "/var/lib/cloud/data/status.json",
    "/var/lib/cloud/data/result.json",
)
_MAX_LOG_BYTES = 4 * 1024 * 1024
_TAIL_BYTES = 16 * 1024


def _run(*argv, timeout, capture=False):
    return subprocess.run(
        [str(arg) for arg in argv],
        check=True,
        capture_output=capture,
        timeout=timeout,
    ).stdout


def _partition_extent(raw):
    # The pinned amd64 Ubuntu cloud image uses partition 1 for its root.
    output = _run(
        "partx", "--raw", "--noheadings", "--nr", "1",
        "--output", "START,SECTORS", raw, timeout=5, capture=True,
    )
    start, sectors = map(int, output.split())
    offset, size = start * 512, sectors * 512
    if offset <= 0 or size <= 0 or offset + size > raw.stat().st_size:
        raise ValueError("root partition is outside the extracted disk")
    return offset, size


def _debugfs(fs, command):
    # No -w: open the disposable ext4 partition copy read-only.
    return _run("debugfs", "-R", command, fs, timeout=4, capture=True)


def _print_tail(fs, guest_path):
    info = _debugfs(fs, f"stat {guest_path}")
    match = re.search(rb"\bSize:\s*(\d+)\b", info)
    if b"Type: regular" not in info or not match:
        print(f"guest diag: {guest_path} not available", flush=True)
        return
    if int(match.group(1)) > _MAX_LOG_BYTES:
        print(f"guest diag: {guest_path} exceeds diagnostic limit", flush=True)
        return
    data = _debugfs(fs, f"cat {guest_path}")[-_TAIL_BYTES:]
    print(f"guest diag: ==== {guest_path} (bounded tail) ====", flush=True)
    for line in data.decode("utf-8", errors="replace").splitlines()[-60:]:
        safe = "".join(char if char.isprintable() else "?" for char in line)
        print(f"guest diag: {safe}", flush=True)


def print_cloud_init_diagnostics(disk: Path, work: Path):
    """Best-effort after QEMU exits; never modify the overlay or its backing image."""
    if not all(shutil.which(tool) for tool in ("qemu-img", "partx", "dd", "debugfs")):
        print("guest diag: offline extractor tools unavailable", flush=True)
        return
    try:
        with tempfile.TemporaryDirectory(prefix="guest-diag-", dir=work) as directory:
            raw = Path(directory) / "disk.raw"
            fs = Path(directory) / "root.raw"
            _run(
                "qemu-img", "convert", "-f", "qcow2", "-O", "raw", "-S", "4k",
                disk, raw, timeout=40,
            )
            offset, size = _partition_extent(raw)
            _run(
                "dd", f"if={raw}", f"of={fs}", "bs=256K",
                "iflag=skip_bytes,count_bytes,fullblock", f"skip={offset}",
                f"count={size}", "conv=sparse", "status=none", timeout=35,
            )
            if b"Type: regular" not in _debugfs(fs, "stat /etc/cloud/cloud.cfg"):
                print("guest diag: root filesystem could not be confirmed", flush=True)
                return
            for guest_path in _LOG_PATHS:
                try:
                    _print_tail(fs, guest_path)
                except (OSError, subprocess.SubprocessError):
                    print(f"guest diag: {guest_path} could not be read", flush=True)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"guest diag: offline extraction unavailable ({type(exc).__name__})", flush=True)
