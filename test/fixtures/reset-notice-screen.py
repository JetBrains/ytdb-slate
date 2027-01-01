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
tmux, scenario, *pi = sys.argv[1:]
kind = "normal" if scenario in ("normal screen", "overlap screen") else "hard"
replacement = scenario == "replacement screen"
deadline = time.monotonic() + 9

# Keep the socket path short on macOS.
with tempfile.TemporaryDirectory(prefix="slate-screen-", dir="/tmp") as socket_dir:
    command = [tmux, "-S", str(Path(socket_dir) / "sock"), "-f", "/dev/null"]

    def run(*args, check=True):
        return subprocess.run(command + list(args), check=check, text=True,
                              capture_output=True, timeout=2).stdout

    def screen():
        return run("capture-pane", "-p", "-t", "reset")

    def wait_for(condition, label):
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(.025)
        raise AssertionError(f"{label}\n{screen()}")

    def submit(text):
        run("send-keys", "-t", "reset", "-l", text)
        run("send-keys", "-t", "reset", "Enter")

    expected = [] if replacement else [f"slate: {kind} handoff reset complete."]
    if scenario == "hard screen":
        expected.append("Warning: slate: the reset is in effect, but Slate could not save its state: Error: SCREEN_SAVE_FAULT")
    elif scenario == "overlap screen":
        expected.append("Warning: slate: a run started before Pi stored the reset.")
    elif replacement:
        expected.append("Warning: slate: pi stored a replacement compaction.")

    def check_screen(stage, replied=False):
        def complete():
            pane = screen()
            if "Compacted from " not in pane or "EARLIER_TERMINAL_" in pane:
                return False
            reply = "Overlap reply" if scenario == "overlap screen" else "Terminal reply"
            if replied and reply not in pane:
                return False
            if any(pane.count(notice) != 1 for notice in expected):
                return False
            if replacement:
                warning = pane.split(expected[0], 1)[1].split("\n\n", 1)[0]
                return (replied or "PAUSED" in pane) and all(
                    choice in warning for choice in ("/slate handoff", "/slate resume"))
            return True

        wait_for(complete, f"Expected each notice exactly once {stage}: {expected}"
                 + (" with both recovery commands" if replacement else ""))

    try:
        run("new-session", "-d", "-s", "reset", "-x", "160", "-y", "32",
            "exec " + " ".join(map(shlex.quote, pi)))
        wait_for(lambda: "PAUSED" in screen(), "Pi did not show the starting pause")
        submit("/slate handoff --hard" if kind == "hard" else "/slate handoff")
        wait_for(lambda: Path("hold").exists(), "Pi did not start the reset")
        if scenario == "hard screen":
            submit("TERMINAL_QUEUE_INPUT")
            wait_for(lambda: "Queued message for after compaction" in screen(), "Pi did not queue the input")
        Path("release").touch()
        if replacement:
            check_screen("after the redraw")
            assert not Path("next-run").exists(), "The replacement started a run"
            submit("/slate resume")
            wait_for(lambda: "PAUSED" not in screen(), "Pi did not clear the pause")
            submit("TERMINAL_AFTER_REPLACEMENT")
        wait_for(lambda: Path("next-run").exists(), "Pi did not start the next run")
        if not replacement:
            check_screen("after the redraw")
        Path("reply").touch()
        check_screen("after the next run", replied=True)
    finally:
        run("kill-server", check=False)
