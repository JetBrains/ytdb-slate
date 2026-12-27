"""Check reset notices in the active pane of a private tmux server."""
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import time


def interrupted(_signal, _frame):
    raise SystemExit("reset screen check interrupted")


signal.signal(signal.SIGTERM, interrupted)
tmux, kind, *pi = sys.argv[1:]
deadline = time.monotonic() + 9

# Keep the socket path short on macOS.
with tempfile.TemporaryDirectory(prefix="slate-screen-", dir="/tmp") as socket_dir:
    command = [tmux, "-S", str(Path(socket_dir) / "sock"), "-f", "/dev/null"]

    def run(*args, check=True):
        return subprocess.run(command + list(args), check=check, text=True,
                              capture_output=True, timeout=2).stdout

    def screen():
        return run("capture-pane", "-p", "-t", "reset")

    def wait_for(condition, label, until=deadline):
        while time.monotonic() < until:
            if condition():
                return
            time.sleep(.025)
        raise AssertionError(f"{label}\n{screen()}")

    def submit(text):
        run("send-keys", "-t", "reset", "-l", text)
        run("send-keys", "-t", "reset", "Enter")

    def check_screen(stage):
        notice = f"slate: {kind} handoff reset complete."
        wait_for(lambda: notice in screen(),
                 f"Expected one visible {kind} completion notice {stage}",
                 min(deadline, time.monotonic() + 1.5))
        pane = screen()
        assert pane.count(notice) == 1, pane
        assert "EARLIER_TERMINAL_" not in pane, pane
        if kind == "hard":
            warning = "Warning: slate: the reset is in effect, but Slate could not save its state: Error: SCREEN_SAVE_FAULT"
            assert pane.count(warning) == 1, pane

    try:
        run("new-session", "-d", "-s", "reset", "-x", "160", "-y", "32",
            "exec " + " ".join(map(shlex.quote, pi)))
        wait_for(lambda: "PAUSED" in screen(), "Pi did not show the starting pause")
        submit("/slate handoff --hard" if kind == "hard" else "/slate handoff")
        wait_for(lambda: Path("hold").exists(), "Pi did not start the reset")
        if kind == "hard":
            submit("TERMINAL_QUEUE_INPUT")
            wait_for(lambda: "Queued message for after compaction" in screen(), "Pi did not queue the input")
        Path("release").touch()
        wait_for(lambda: Path("next-run").exists(), "Pi did not start the next run")
        check_screen("after the redraw")
        Path("reply").touch()
        wait_for(lambda: "Terminal reply" in screen(), "Pi did not show the next reply")
        check_screen("after the next run")
    finally:
        run("kill-server", check=False)
