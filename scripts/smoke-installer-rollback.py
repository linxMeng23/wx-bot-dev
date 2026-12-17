#!/usr/bin/env python3
"""Offline wx-bot installer/rollback drill. Run: python3 scripts/smoke-installer-rollback.py .

Uses a synthetic HOME, local stub executables, and a SQLite fixture only.
This tests installer preservation, not historical binary/schema compatibility.
"""
import hashlib
import json
import os
import pathlib
import platform
import sqlite3
import subprocess
import sys
import tempfile

def sha(data):
    return hashlib.sha256(data).hexdigest()

def make_artifacts(base, name, tag):
    dest = base / tag
    dest.mkdir()
    binary = ("#!/bin/sh\nprintf '%s\\n' 'wx-bot " + tag + "'\n").encode()
    ka = ("#!/bin/sh\nprintf '%s\\n' 'fixture-" + tag + "' \"$HOME/.local/bin/wx-bot\"\n").encode()
    (dest/name).write_bytes(binary)
    (dest/'wx-bot-keepalive').write_bytes(ka)
    (dest/'checksums.txt').write_text(f'{sha(binary)}  {name}\n{sha(ka)}  wx-bot-keepalive\n')
    return dest, binary

checkout = pathlib.Path(sys.argv[1]).resolve()
sysname = platform.system().lower()
arch = {'x86_64': 'amd64', 'amd64': 'amd64', 'aarch64': 'arm64', 'arm64': 'arm64'}[platform.machine().lower()]
assert sysname in ('linux','darwin')
ldd = subprocess.run(['/bin/sh','-c','command -v ldd >/dev/null && ldd --version 2>&1'], capture_output=True, text=True)
libc = '_musl' if sysname == 'linux' and (list(pathlib.Path('/lib').glob('ld-musl-*')) or 'musl' in ldd.stdout.lower()) else ''
asset = f'wx-bot_{sysname}_{arch}{libc}'
with tempfile.TemporaryDirectory(prefix='wx-rollback-fixture-') as data:
    root = pathlib.Path(data)
    home = root/'home'
    home.mkdir()
    binstub = root/'bin'
    binstub.mkdir()
    audit = root/'unexpected-invocation'
    # Reject every network/external restart action; allow read-only inactive probes.
    for tool in ('curl','wget','sudo','systemctl','launchctl','pgrep'):
        stub = binstub/tool
        stub.write_text('''#!/bin/sh
case "${0##*/}:$*" in
  systemctl:*is-active*|launchctl:list*|pgrep:*) exit 1 ;;
esac
printf '%s\\n' "${0##*/}" >> "$FIXTURE_UNEXPECTED"
exit 98
''')
        stub.chmod(0o755)
    tag_a, tag_b = 'v1.2.3', 'v1.2.4'
    artifact_a, binary_a = make_artifacts(root, asset, tag_a)
    artifact_b, binary_b = make_artifacts(root, asset, tag_b)
    true_env = {'HOME': str(home), 'PATH': f'{binstub}:/usr/bin:/bin', 'FIXTURE_UNEXPECTED': str(audit), 'TMPDIR': str(root)}
    target = home/'.local/bin/wx-bot'
    helper = home/'.local/bin/wx-bot-keepalive'
    state_root = home/'.local/state/wx-bot'
    state = state_root/'qa'
    media = state_root/'media'
    cfg = home/'.config/wx-bot'
    activate = lambda tag, artifacts: subprocess.run(['bash', str(checkout/'install.sh'), '--version', tag], env={**true_env,'WXBOT_ARTIFACT_DIR':str(artifacts)}, cwd=checkout, capture_output=True, text=True, timeout=20)
    def available(tag, artifacts, binary):
        out = activate(tag, artifacts)
        assert out.returncode == 0, (out.stdout,out.stderr)
        assert target.read_bytes() == binary
        assert str(target).encode() in helper.read_bytes() and ('fixture-'+tag).encode() in helper.read_bytes()
        assert not audit.exists()
    available(tag_a, artifact_a, binary_a)
    state.mkdir(parents=True)
    media.mkdir(parents=True)
    (state/'cursor').write_text('synthetic-cursor-through-71')
    (state/'session.json').write_text(json.dumps({'ilink_user_id':'wxid_SYNTHETIC_ONLY','base_url':'http://127.0.0.1:9','bot_token':'fixture-token'}))
    (state/'context_tokens.json').write_text(json.dumps({'wxid_SYNTHETIC_ONLY':'fixture-context'}))
    (media/'local.bin').write_bytes(b'fixture-media')
    (cfg/'config.json').write_text(json.dumps({'state_dir':str(state_root),'media_dir':str(media),'bindings':[{'name':'qa','delivery':'pull'}]}))
    (cfg/'env').write_text('# fixture; no keys\n')
    inbox = state_root/'inbox.db'
    def make_inbox():
        db = sqlite3.connect(inbox)
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,binding TEXT NOT NULL,payload BLOB NOT NULL,state TEXT NOT NULL DEFAULT \'pending\',created_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT \'\',done_at INTEGER NOT NULL DEFAULT 0)')
        db.execute('CREATE INDEX IF NOT EXISTS events_ready ON events (state, binding, seq)')
        db.execute('INSERT INTO events(event_id,binding,payload,created_at) VALUES(?,?,?,?)', ('qa:71','qa',b'{"text":"before-upgrade"}',71))
        db.commit();db.close()
    make_inbox()
    def evidence():
        tracked = (cfg/'config.json',cfg/'env',state/'cursor',state/'session.json',state/'context_tokens.json',media/'local.bin',inbox)
        return [(x.stat().st_ino, x.stat().st_mode, sha(x.read_bytes())) for x in tracked]
    old_state = evidence()
    available(tag_b, artifact_b, binary_b)
    assert evidence()==old_state
    print('PASS: v1.2.3 -> v1.2.4 validated both local assets and preserved config, session, context, cursor, inbox and media files')
    db=sqlite3.connect(inbox)
    db.execute('INSERT INTO events(event_id,binding,payload,created_at) VALUES(?,?,?,?)', ('qa:72','qa',b'{"text":"created-after-upgrade"}',72))
    db.commit();db.close()
    (state/'cursor').write_text('synthetic-cursor-through-72')
    new_state=evidence()
    helper_b=helper.read_bytes()
    (artifact_a/'wx-bot-keepalive').write_bytes(b'not-checksummed')
    bad=activate(tag_a,artifact_a)
    assert bad.returncode!=0 and 'sha256 mismatch' in bad.stderr,(bad.stdout,bad.stderr)
    assert target.read_bytes()==binary_b and helper.read_bytes()==helper_b
    assert evidence()==new_state and not audit.exists()
    print('PASS: tampered rollback helper rejected without replacing binary, helper or state')
    for child in artifact_a.iterdir(): child.unlink()
    artifact_a.rmdir()
    artifact_a,_=make_artifacts(root,asset,tag_a)
    available(tag_a,artifact_a,binary_a)
    assert evidence()==new_state
    with sqlite3.connect(f'file:{inbox}?mode=ro', uri=True) as db:
       assert db.execute('SELECT event_id,state FROM events ORDER BY seq').fetchall()==[('qa:71','pending'),('qa:72','pending')]
    print('PASS: validated v1.2.4 -> v1.2.3 rollback retained latest cursor and both pending rows')
