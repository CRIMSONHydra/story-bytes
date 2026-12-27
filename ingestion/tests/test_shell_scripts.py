"""The shell scripts' reading of .env, and the volume upgrade against a stand-in `docker`."""

import os
import shutil
import stat
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("line, expected", [
    ("ADMIN_TOKEN=plain", "plain"),
    ("ADMIN_TOKEN=example # API token", "example"),
    ("ADMIN_TOKEN=ab#cd", "ab#cd"),
    ('ADMIN_TOKEN="with # hash" # comment', "with # hash"),
    ("ADMIN_TOKEN='single $quoted'", "single $quoted"),
    ("export ADMIN_TOKEN = spaced  \r", "spaced"),
    ("ADMIN_TOKEN=#only a comment", ""),
    ("OTHER=1", ""),
])
def test_env_value(tmp_path, line, expected):
    env = tmp_path / ".env"
    env.write_text(f"ADMIN_TOKEN=overridden\n{line}\n" if line.startswith(("ADMIN", "export")) else f"{line}\n")
    done = subprocess.run(
        ["bash", "-c", 'source "$1"; env_value ADMIN_TOKEN "$2"', "_", str(ROOT / "scripts/lib/env_file.sh"), str(env)],
        capture_output=True, text=True, check=True,
    )
    assert done.stdout == expected


FAKE_DOCKER = r"""#!/usr/bin/env bash
echo "$*" >> "$LOG"
case "$1 $2" in
  "compose config") printf 'DB_NAME=books\nDB_PASSWORD=resolved-by-compose\n' ;;
  "volume inspect") ;;
  "ps -q") ;;
  "run --rm")
    case "$*" in
      *"--entrypoint test"*) case "$*" in *pg18-backup*) exit 1 ;; esac ;;
      *"--entrypoint cat"*) echo 18 ;;
    esac ;;
  "exec "*) case "$*" in *pg_dump*) echo dump ;; *psql*) echo "public.stories 1" ;; esac ;;
esac
"""


def _upgrade(tmp_path, *args):
    (tmp_path / "scripts").mkdir()
    shutil.copy(ROOT / "scripts/upgrade_pg_volume.sh", tmp_path / "scripts")
    fake = tmp_path / "bin" / "docker"
    fake.parent.mkdir()
    fake.write_text(FAKE_DOCKER)
    fake.chmod(0o755)
    log = tmp_path / "docker.log"
    env = {**os.environ, "PATH": f"{fake.parent}:{os.environ['PATH']}", "LOG": str(log)}
    subprocess.run(["bash", "-c", 'umask 022; bash "$@"', "_", str(tmp_path / "scripts/upgrade_pg_volume.sh"), *args],
                   env=env, capture_output=True, text=True, check=True)
    return log.read_text()


def test_upgrade_uses_composes_password_and_keeps_the_dump_private(tmp_path):
    calls = _upgrade(tmp_path, "--yes", "vol")
    assert "POSTGRES_PASSWORD=resolved-by-compose" in calls
    [dump] = (tmp_path / "backups").iterdir()
    assert stat.S_IMODE(dump.stat().st_mode) == 0o600
    assert stat.S_IMODE((tmp_path / "backups").stat().st_mode) == 0o700
    # The upgrade never removes a volume or anything in it.
    assert "volume rm" not in calls and "--entrypoint rm" not in calls


def test_upgrade_dry_run_writes_nothing(tmp_path):
    calls = _upgrade(tmp_path, "--dry-run", "vol")
    assert not (tmp_path / "backups").exists()
    assert "exec " not in calls and "--entrypoint mv" not in calls


@pytest.mark.parametrize("url, extra, refused", [
    ("http://192.168.1.20", {}, True),
    ("http://localhost:pw@evil.example", {}, True),
    ("http://192.168.1.20", {"ALLOW_INSECURE": "1"}, False),
    ("https://books.example", {}, False),
    ("http://localhost:5001", {}, False),
    ("http://127.0.0.1", {}, False),
])
def test_seed_demo_keeps_the_cookie_off_plain_http(tmp_path, url, extra, refused):
    (tmp_path / "scripts/lib").mkdir(parents=True)
    shutil.copy(ROOT / "scripts/seed_demo.sh", tmp_path / "scripts")
    shutil.copy(ROOT / "scripts/lib/env_file.sh", tmp_path / "scripts/lib")
    (tmp_path / "dataset/gutenberg-1342").mkdir(parents=True)
    (tmp_path / "dataset/gutenberg-1342/pg1342.epub").write_bytes(b"x")
    log = tmp_path / "curl.log"
    fake = tmp_path / "bin/curl"
    fake.parent.mkdir()
    fake.write_text('#!/usr/bin/env bash\necho "$*" >> "$LOG"\ncat >/dev/null\n')
    fake.chmod(0o755)
    env = {**os.environ, "PATH": f"{fake.parent}:{os.environ['PATH']}", "LOG": str(log),
           "SESSION_COOKIE": "sb_session=secret", "ADMIN_TOKEN": "", **extra}
    done = subprocess.run(["bash", str(tmp_path / "scripts/seed_demo.sh"), url], env=env,
                          capture_output=True, text=True)
    assert (done.returncode == 2) is refused
    assert log.exists() is not refused
