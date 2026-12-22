"""Opt-in integration test using a locally installed node:22-alpine image."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import uuid

RUNNER = Path(__file__).resolve().parents[1] / "bin/bp-run"
IMAGE = "node:22-alpine"


def main():
    subprocess.run(["docker", "image", "inspect", IMAGE], stdout=subprocess.DEVNULL, check=True)
    with tempfile.TemporaryDirectory() as tmp:
        project = "bp" + uuid.uuid4().hex
        compose = Path(tmp) / "compose.yaml"
        compose.write_text(json.dumps({"services": {"test": {
            "image": IMAGE, "cpus": 1, "network_mode": "none", "pull_policy": "never",
            "environment": {"BP_INTERPOLATED": "${GOMAXPROCS}"}
        }}}))
        env = dict(os.environ, GOMAXPROCS="8", COMPOSE_FILE=str(compose), COMPOSE_PROJECT_NAME=project)
        check = """
            set -eu
            test "$GOMAXPROCS" -le 2 && test "$GOMAXPROCS" -gt 0 || exit 31
            if test -r /sys/fs/cgroup/cpu.max; then
                read quota period < /sys/fs/cgroup/cpu.max
            else
                quota=$(cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us)
                period=$(cat /sys/fs/cgroup/cpu/cpu.cfs_period_us)
            fi
            test "$quota" -eq "$((period * GOMAXPROCS))" || exit 32
            exit 17
        """
        for args in [["docker", IMAGE], ["compose", "test"]]:
            script = check
            if args[0] == "compose":
                script = 'test "$BP_INTERPOLATED" = 8 || exit 33\n' + check
            result = subprocess.run([RUNNER, "--timeout", "20", *args, "sh", "-c", script],
                                    env=env, cwd=tmp)
            assert result.returncode == 17, result
        result = subprocess.run([RUNNER, "--timeout", "4", "--grace", "1", "compose", "test",
                                 "sh", "-c", "trap '' TERM; echo started; sleep 15"],
                                cwd=tmp, env=env, stdout=subprocess.PIPE)
        assert b"started" in result.stdout and result.returncode == 124, result
        leftovers = subprocess.check_output(["docker", "ps", "-aq", "--filter",
                                            f"label=com.docker.compose.project={project}"])
        assert not leftovers.strip(), leftovers
        print("Docker and Compose exit codes, deadline and cleanup passed")


if __name__ == "__main__":
    main()
