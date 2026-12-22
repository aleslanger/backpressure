import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "bin/bp-run"
loader = importlib.machinery.SourceFileLoader("runner", str(SCRIPT))
bp = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(bp)


class RunnerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        bp.ROOT = Path(tmp.name)

    def test_history_and_spikes(self):
        def row(t, busy, temp=None):
            return dict(time=t, load=10, busy=busy, temperature=temp)
        bp.record(row(1, 50))
        self.assertFalse(bp.pressure(bp.record(row(3, 60))))
        self.assertTrue(bp.pressure(bp.record(row(5, 75))))
        self.assertTrue((bp.ROOT / "cooldown").exists())
        self.assertEqual(len(bp.record(row(400, 20))), 1)
        self.assertTrue(bp.pressure([row(401, 20, 86)]))
        self.assertTrue(bp.pressure([row(402, 90)]))
        self.assertTrue(bp.pressure([row(403, None)]))

    def test_recovery(self):
        cooldown = bp.ROOT / "cooldown"
        row = dict(time=1, load=130, busy=25, temperature=None)
        bp.record(row)
        self.assertTrue(cooldown.exists())
        os.utime(cooldown, (1, 1))
        bp.record(dict(row, time=2, load=65))
        self.assertGreater(cooldown.stat().st_mtime, 1)
        bp.record(dict(row, time=3, load=25))
        self.assertTrue(cooldown.exists())
        os.utime(cooldown, (1, 1))
        bp.record(dict(row, time=4, load=25))
        self.assertFalse(cooldown.exists())

    def test_process_limits_and_release(self):
        with bp.lock("slot-0") as slot:
            with bp.lock("slot-0", False) as other:
                self.assertIsNone(other)
            program = "import os; assert len(os.sched_getaffinity(0)) == 1; assert os.getenv('GOMAXPROCS') == '1'; exit(7)"
            cpus = [min(os.sched_getaffinity(0))]
            self.assertEqual(bp.run_job([sys.executable, "-c", program], cpus, 0, slot, bp.counters()), 7)
            with self.assertRaises(FileNotFoundError):
                bp.run_job(["/missing-command"], cpus, 0, slot, bp.counters())
        self.assertFalse((bp.ROOT / "active-0").exists())
        with bp.lock("slot-0", False) as free:
            self.assertIsNotNone(free)

    def test_interprocess_queue(self):
        # Use synthetic pressure so CI load cannot affect the concurrency check.
        code = """
import runpy, sys, pathlib, time
run = runpy.run_path(sys.argv[1])['run']
run.__globals__.update(ROOT=pathlib.Path(sys.argv[2]), INTERVAL=.05,
    sample=lambda prev: (prev, dict(time=time.time(), load=0, busy=0, temperature=None)))
sys.exit(run([sys.executable, '-c', sys.argv[3]]))
"""
        log = bp.ROOT / "events"
        job = f"""import time
with open({str(log)!r}, 'a', buffering=1) as f:
    print(1, file=f)
    time.sleep(.8)
    print(-1, file=f)
"""
        procs = [subprocess.Popen([sys.executable, "-c", code, str(SCRIPT), str(bp.ROOT), job]) for _ in range(3)]
        for proc in procs:
            self.assertEqual(proc.wait(timeout=10), 0)
        active = 0
        for line in log.read_text().splitlines():
            active += int(line)
            self.assertLessEqual(active, 2)
        self.assertEqual(active, 0)
        self.assertEqual(len(log.read_text().splitlines()), 6)

    @patch.object(bp, "docker")
    def test_container_limits(self, docker):
        docker.return_value = ""
        argv, _ = bp.command(["docker", "img", "go", "test"], 2, 0)
        self.assertIn("--cpus=2", argv)
        self.assertIn("--rm", argv)
        self.assertEqual(argv[-3:], ["img", "go", "test"])
        docker.return_value = "existing"
        self.assertFalse(bp.slot_available(0, True))
        for limit in [None, 4, 1]:
            service = {} if limit is None else dict(cpus=limit)
            docker.side_effect = [json.dumps(dict(services=dict(api=service)))]
            if limit == 1:
                argv, _ = bp.command(["compose", "api"], 2, 0)
                self.assertIn("--no-deps", argv)
                self.assertIn("GOMAXPROCS=1", argv)
            else:
                with self.assertRaises(ValueError):
                    bp.command(["compose", "api"], 2, 0)

    def test_hot_quiet_job_only_warns_after_sustained_activity(self):
        watch = bp.Watch("test", 0, 0, 10)
        with patch.object(watch, "warn") as warn:
            for now, cpu in [(0, 100), (5, None), (11, 99), (19, 99)]:
                watch.observe(now, cpu)
            warn.assert_not_called()
            watch.observe(21, 100)
            watch.observe(22, 100)
            warn.assert_called_once()
            watch.progress = 80
            watch.observe(82, 100)
            warn.assert_called_once()
            watch.observe(95, 10)
            warn.assert_called_once()

    def test_repeated_output_and_resume(self):
        import io
        watch = bp.Watch("test", 0, 0, 10)
        stream = io.BytesIO(b"private EOF error\n" * 6)
        with patch.object(bp.os, "read", side_effect=[stream.getvalue(), b""]), \
                patch.object(bp.os, "write", return_value=200), \
                patch.object(bp.time, "monotonic", return_value=2):
            stream.fileno = lambda: 10
            watch.relay(stream, 2)
        watch.observe(14, None)
        path = bp.ROOT / "diagnostic-0.json"
        self.assertNotIn("private", path.read_text())
        data = json.loads(path.read_text())
        self.assertEqual(data["repeats"], 5)
        self.assertIsNone(data["cpu_percent"])
        self.assertEqual(data["last_progress"], 2)
        self.assertIn("repeated", data["reason"])

    def job(self, program, **opts):
        with bp.lock("slot-0") as slot:
            return bp.run_job([sys.executable, "-c", program], [min(os.sched_getaffinity(0))],
                              0, slot, bp.counters(), **opts)

    def test_timeout_and_ignored_term(self):
        ready = bp.ROOT / "ready"
        program = f"""import signal, time, pathlib
signal.signal(signal.SIGTERM, signal.SIG_IGN)
pathlib.Path({str(ready)!r}).touch()
time.sleep(10)"""
        self.assertEqual(self.job(program, timeout=.4, grace=.05), 124)
        self.assertTrue(ready.exists())
        self.assertFalse((bp.ROOT / "active-0").exists())
        snapshot = json.loads((bp.ROOT / "diagnostic-0.json").read_text())
        self.assertGreaterEqual(snapshot["elapsed"], .4)
        self.assertNotIn("ready", str(snapshot))
        self.assertEqual(self.job("exit(9)", timeout=2), 9)

    def test_graceful_stop(self):
        stopped = bp.ROOT / "stopped"
        program = f"""import signal, time, pathlib
def stop(*args):
    pathlib.Path({str(stopped)!r}).touch()
    exit(0)
signal.signal(signal.SIGTERM, stop)
time.sleep(10)"""
        self.assertEqual(self.job(program, timeout=.4, grace=.15), 124)
        self.assertTrue(stopped.exists())

    def test_watchdog_passes_both_streams_and_never_kills(self):
        program = """import os,time
os.write(1, b'hello\\x00')
os.write(2, b'EOF\\n' * 10)
time.sleep(.35)
exit(17)"""
        code = """
import runpy, sys, pathlib
run = runpy.run_path(sys.argv[1])['run']
run.__globals__.update(ROOT=pathlib.Path(sys.argv[2]),
    sample=lambda prev: (prev, dict(time=1, load=0, busy=0, temperature=None)))
sys.exit(run(['--stall-after', '.1', sys.executable, '-c', sys.argv[3]]))
"""
        r = subprocess.run([sys.executable, "-c", code, str(SCRIPT), str(bp.ROOT), program],
                           capture_output=True, timeout=5)
        self.assertEqual(r.returncode, 17, r.stderr)
        self.assertEqual(r.stdout, b"hello\x00")
        self.assertIn(b"EOF\n" * 10, r.stderr)
        self.assertEqual(r.stderr.count(b"repeated output"), 1)

    @patch.object(bp, "docker")
    def test_container_stop_requires_exact_run(self, docker):
        cid = "a" * 64
        docker.side_effect = [cid, "", cid, ""]
        bp.stop_container("unique", 0)
        calls = [call.args for call in docker.call_args_list]
        self.assertIn("label=io.backpressure.run=unique", calls[0])
        self.assertEqual(calls[1], ("kill", "--signal=TERM", cid))
        self.assertEqual(calls[3], ("kill", "--signal=KILL", cid))
        docker.reset_mock()
        docker.side_effect = [cid, "", "b" * 64]
        with self.assertRaises(ValueError):
            bp.stop_container("unique", 0)
        self.assertEqual(docker.call_count, 3)
        docker.reset_mock()
        docker.side_effect = [""]
        bp.stop_container("another", 0)
        self.assertEqual(docker.call_count, 1)
        docker.side_effect = [cid + "\n" + "b" * 64]
        with self.assertRaises(ValueError):
            bp.stop_container("ambiguous", 0)

    @patch.object(bp, "docker", side_effect=OSError("daemon unavailable"))
    @patch.object(bp, "signal_group")
    def test_docker_unavailable_reports_incomplete_cleanup(self, signal_group, docker):
        from unittest.mock import Mock
        child = Mock(pid=9999)
        watch = bp.Watch("unique", 0, 0, 0)
        self.assertFalse(bp.expire(child, watch, True, 0))
        signal_group.assert_called_once_with(child.pid, bp.signal.SIGKILL)
        self.assertTrue(all(call.args[0] == "ps" for call in docker.call_args_list))

    def test_deadline_stops_descendant_after_leader_exits(self):
        ready = bp.ROOT / "descendant"
        program = f"""import os, signal, pathlib, time
if os.fork() == 0:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    pathlib.Path({str(ready)!r}).write_text(str(os.getpid()))
time.sleep(10)"""
        self.assertEqual(self.job(program, timeout=.4, grace=.1), 124)
        self.assertFalse((bp.ROOT / "active-0").exists())
        pid = int(ready.read_text())
        for _ in range(50):
            try:
                if Path(f"/proc/{pid}/stat").read_text().split()[2] == "Z":
                    break
            except FileNotFoundError:
                break
            bp.time.sleep(.01)
        else:
            self.fail("descendant survived deadline")

    @patch.object(bp, "docker")
    def test_docker_labels_and_natural_exit(self, docker):
        docker.return_value = ""
        argv, _ = bp.command(["docker", "img"], 1, 0, "job-one")
        self.assertIn("io.backpressure.run=job-one", argv)
        self.assertIn(f"io.backpressure.slot={os.getuid()}-0", argv)
        docker.reset_mock()
        docker.side_effect = ["a" * 64, "", ""]
        bp.stop_container("job-one", 1)
        self.assertEqual([c.args[0] for c in docker.call_args_list], ["ps", "kill", "ps"])

    @patch.object(bp, "docker")
    def test_container_cpu_and_missing_stats(self, docker):
        watch = bp.Watch("test", 0, 0, 10)
        docker.side_effect = ["a" * 64, "99.5%", "a" * 64, OSError()]
        readings = []

        def observe(now, cpu):
            readings.append(cpu)
            if len(readings) == 2:
                watch.done.set()

        with patch.object(watch.done, "wait"), patch.object(watch, "observe", side_effect=observe):
            watch.monitor(1, True)
        self.assertEqual(readings, [99.5, None])

    @patch.object(bp, "docker")
    def test_orphan_blocks_local_reuse_until_verified(self, docker):
        reservation = bp.ROOT / "container-0"
        reservation.write_text("prior-run")
        docker.side_effect = ["running", OSError(), ""]
        self.assertFalse(bp.slot_available(0, False))
        self.assertFalse(bp.slot_available(0, False))
        self.assertTrue(reservation.exists())
        self.assertTrue(bp.slot_available(1, False))
        self.assertTrue(bp.slot_available(0, False))
        self.assertFalse(reservation.exists())
        self.assertTrue(all(call.args[0] == "ps" for call in docker.call_args_list))

    def test_history_contention_cannot_block_deadline(self):
        with bp.lock("history.lock"), patch.object(bp, "INTERVAL", .05):
            self.assertEqual(self.job("import time; time.sleep(2)", timeout=.2, grace=.1), 124)

    @patch.object(bp, "docker")
    def test_status_reports_pressure_and_leftovers(self, docker):
        import io
        docker.side_effect = ["id", "job 99% 64MiB", "/job 4 restarting", "orphan", ""]
        with patch("sys.stdout", new_callable=io.StringIO) as out:
            bp.status()
        self.assertIn("99%", out.getvalue())
        self.assertIn("restarts: 4", out.getvalue())
        self.assertIn("Possible leftover: orphan", out.getvalue())

    def test_preflight_history_lock_respects_queue_deadline(self):
        with bp.lock("history.lock"):
            with self.assertRaisesRegex(ValueError, "Timed out in admission queue"):
                bp.record({}, deadline=bp.time.monotonic())

    def test_corrupt_history_triggers_conservative_recovery(self):
        path = bp.ROOT / "history.json"
        path.write_text("[{")
        row = dict(time=1, load=10, busy=25, temperature=None)
        bp.record(row)
        self.assertEqual(json.loads(path.read_text()), [row])
        self.assertTrue((bp.ROOT / "cooldown").exists())

    def test_pressure_during_daemon_check_prevents_launch(self):
        row = dict(time=1, load=10, busy=25, temperature=None)

        def reserve(index, needs_docker):
            (bp.ROOT / "cooldown").touch()
            return True

        with patch.object(bp, "sample", side_effect=[(None, row), InterruptedError()]), \
                patch.object(bp, "slot_available", side_effect=reserve), \
                patch.object(bp.time, "sleep"), patch.object(bp, "run_job") as launch:
            with self.assertRaises(InterruptedError):
                bp.run(["docker", "img"])
            launch.assert_not_called()

    def test_compose_preparation_rechecks_pressure(self):
        def slow_config(*args):
            (bp.ROOT / "cooldown").touch()
            return json.dumps({"services": {"test": {"cpus": 1}}})

        with patch.object(bp, "docker", side_effect=slow_config), patch.object(subprocess, "Popen") as start:
            with self.assertRaisesRegex(ValueError, "Pressure rose"):
                bp.run_job(["compose", "test"], [0], 0, None, None,
                           admission_deadline=bp.time.monotonic() + 10)
            start.assert_not_called()
            self.assertFalse((bp.ROOT / "container-0").exists())

    @patch.object(bp, "docker")
    def test_compose_uses_same_interpolation_environment_at_launch(self, docker):
        docker.return_value = json.dumps({"services": {"test": {"cpus": 1}}})
        with patch.dict(os.environ, GOMAXPROCS="8", MAKEFLAGS="-s"):
            argv, env = bp.command(["compose", "test"], 2, 0)
            self.assertEqual(env["GOMAXPROCS"], "8")
            self.assertEqual(env["MAKEFLAGS"], "-s")
            self.assertIn("GOMAXPROCS=1", argv)
            self.assertIn("MAKEFLAGS=-j1", argv)

    def test_closed_warning_stream_cannot_cancel_deadline(self):
        from unittest.mock import Mock
        child = Mock(pid=9999)
        watch = bp.Watch("test", 0, bp.time.monotonic(), 0)
        with patch.object(bp, "signal_group") as send, patch.object(bp, "container_id", return_value=None), \
                patch("builtins.print", side_effect=BrokenPipeError):
            self.assertTrue(bp.expire(child, watch, True, 0))
            send.assert_called_once_with(child.pid, bp.signal.SIGKILL)
        self.assertTrue((bp.ROOT / "diagnostic-0.json").exists())
