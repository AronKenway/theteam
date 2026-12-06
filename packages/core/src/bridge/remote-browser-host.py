#!/usr/bin/env python3
"""
The Team - Pure-memory VPS Browser Host.
Launched over SSH stdin as an unprivileged user (e.g. theteam / claudeweb).
Starts a private loopback-only Xtigervnc + openbox + Chromium/Chrome session
(NO public port, NO remote debugging / CDP port), prints a ready JSON line,
accepts newline-delimited JSON commands on stdin (open_url, close), and cleanly
terminates all child processes on exit or SSH disconnect.
"""
import glob
import json
import os
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time

OPENBOX_RC = """<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <resistance><strength>0</strength><screen_edge_strength>0</screen_edge_strength></resistance>
  <focus><focusNew>yes</focusNew></focus>
  <desktops><number>1</number></desktops>
  <keyboard/>
  <applications>
    <application class="*">
      <maximized>yes</maximized>
      <decor>no</decor>
    </application>
  </applications>
</openbox_config>
"""


def find_browser_bin(home_dir: str) -> str | None:
    for name in ("google-chrome-stable", "google-chrome", "chromium", "chromium-browser"):
        p = shutil.which(name)
        if p and os.path.isfile(p) and not p.startswith("/snap/"):
            try:
                if os.path.getsize(p) < 4096:
                    head = open(p, "rb").read(1024)
                    if b"snap" in head:
                        continue
            except Exception:
                pass
            return p
    for pat in (
        os.path.join(home_dir, ".cache/ms-playwright/chromium-*/chrome-linux*/chrome"),
        os.path.join(home_dir, ".cache/ms-playwright/chromium-*/chrome-linux/chrome"),
    ):
        for hit in sorted(glob.glob(pat), reverse=True):
            if os.path.isfile(hit) and os.access(hit, os.X_OK):
                return hit
    return None


def pick_free_display() -> tuple[int, int]:
    for num in range(42, 99):
        if os.path.exists(f"/tmp/.X{num}-lock") or os.path.exists(f"/tmp/.X11-unix/X{num}"):
            continue
        port = 5900 + num
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", port))
            s.close()
            return num, port
        except OSError:
            s.close()
    raise RuntimeError("No free X display / VNC port available (:42..:98)")


def wait_tcp(port: int, timeout: float = 10.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(0.3)
        try:
            s.connect(("127.0.0.1", port))
            s.close()
            return True
        except OSError:
            s.close()
            time.sleep(0.12)
    return False


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main() -> int:
    # Read initial JSON launch line from stdin (keep stdin open for control commands!)
    first_line = sys.stdin.readline()
    if not first_line:
        emit({"ready": False, "error": "Missing launch payload on stdin"})
        return 1

    try:
        cfg = json.loads(first_line)
    except Exception as exc:
        emit({"ready": False, "error": f"Invalid launch JSON: {exc}"})
        return 1

    width = max(640, min(1920, int(cfg.get("width", 1280))))
    height = max(480, min(1200, int(cfg.get("height", 800))))
    initial_url = str(cfg.get("url") or "https://claude.ai")
    vnc_password = str(cfg.get("vncPassword") or "")

    home_dir = os.path.expanduser("~")
    xvnc_bin = shutil.which("Xtigervnc") or ("/usr/bin/Xtigervnc" if os.path.isfile("/usr/bin/Xtigervnc") else None)
    openbox_bin = shutil.which("openbox") or ("/usr/bin/openbox" if os.path.isfile("/usr/bin/openbox") else None)
    browser_bin = find_browser_bin(home_dir)

    missing = []
    if not xvnc_bin:
        missing.append("Xtigervnc")
    if not openbox_bin:
        missing.append("openbox")
    if not browser_bin:
        missing.append("Chromium/Chrome")
    if missing:
        emit({
            "ready": False,
            "error": f"VPS 缺少内置浏览器组件：{', '.join(missing)}。请先在设置中运行「一键初始化 VPS（勾选浏览器组件）」。",
        })
        return 1

    runtime_dir = tempfile.mkdtemp(prefix="theteam-browser-")
    os.chmod(runtime_dir, 0o700)
    profile_dir = os.path.join(home_dir, ".theteam-browser-profile")
    os.makedirs(profile_dir, mode=0o700, exist_ok=True)
    # Remove stale SingletonLock left by a previous abrupt power-off if process no longer exists
    for lock_name in ("SingletonLock", "SingletonCookie", "SingletonSocket"):
        lock_p = os.path.join(profile_dir, lock_name)
        if os.path.islink(lock_p) or os.path.exists(lock_p):
            try:
                if os.path.islink(lock_p):
                    target = os.readlink(lock_p)
                    parts = target.rsplit("-", 1)
                    if len(parts) == 2 and parts[1].isdigit():
                        pid = int(parts[1])
                        try:
                            os.kill(pid, 0)
                            continue
                        except OSError:
                            pass
                os.unlink(lock_p)
            except OSError:
                pass

    procs: list[subprocess.Popen] = []

    def cleanup(*_args) -> None:
        for p in reversed(procs):
            if p.poll() is None:
                try:
                    p.terminate()
                except Exception:
                    pass
        deadline = time.time() + 2.0
        for p in reversed(procs):
            if p.poll() is None:
                rem = max(0.05, deadline - time.time())
                try:
                    p.wait(timeout=rem)
                except Exception:
                    try:
                        p.kill()
                    except Exception:
                        pass
        shutil.rmtree(runtime_dir, ignore_errors=True)

    signal.signal(signal.SIGTERM, lambda *_: (cleanup(), sys.exit(0)))
    signal.signal(signal.SIGINT, lambda *_: (cleanup(), sys.exit(0)))

    try:
        disp_num, vnc_port = pick_free_display()
        display = f":{disp_num}"

        xauth_file = os.path.join(runtime_dir, "Xauthority")
        xauth_bin = shutil.which("xauth")
        if xauth_bin:
            cookie = os.urandom(16).hex()
            subprocess.run(
                [xauth_bin, "-f", xauth_file, "add", display, ".", cookie],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )

        vnc_args = [
            xvnc_bin,
            display,
            "-localhost",
            "yes",
            "-rfbport",
            str(vnc_port),
            "-geometry",
            f"{width}x{height}",
            "-depth",
            "24",
            "-AlwaysShared=1",
            "-AcceptSetDesktopSize=1",
            "-nolisten",
            "tcp",
        ]
        if os.path.isfile(xauth_file):
            vnc_args.extend(["-auth", xauth_file])

        use_auth = False
        vncpasswd_bin = shutil.which("vncpasswd")
        if vncpasswd_bin and vnc_password:
            pass_file = os.path.join(runtime_dir, "vncpasswd")
            p_pw = subprocess.run(
                [vncpasswd_bin, "-f"],
                input=(vnc_password[:8] + "\n").encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                check=False,
            )
            if p_pw.returncode == 0 and p_pw.stdout:
                with open(pass_file, "wb") as fh:
                    fh.write(p_pw.stdout)
                os.chmod(pass_file, 0o600)
                vnc_args.extend(["-SecurityTypes", "VncAuth", "-rfbauth", pass_file])
                use_auth = True
        if not use_auth:
            vnc_args.extend(["-SecurityTypes", "None"])

        vnc_log = open(os.path.join(runtime_dir, "vnc.log"), "wb")
        p_vnc = subprocess.Popen(vnc_args, stdout=vnc_log, stderr=subprocess.STDOUT)
        procs.append(p_vnc)

        if not wait_tcp(vnc_port, timeout=10.0):
            vnc_log.close()
            err_tail = ""
            try:
                err_tail = open(os.path.join(runtime_dir, "vnc.log"), "r", errors="ignore").read()[-400:]
            except Exception:
                pass
            emit({"ready": False, "error": f"Xtigervnc 启动超时: {err_tail.strip()}"})
            cleanup()
            return 1

        x_env = os.environ.copy()
        x_env["DISPLAY"] = display
        if os.path.isfile(xauth_file):
            x_env["XAUTHORITY"] = xauth_file
        x_env["LANG"] = "C.UTF-8"

        ob_rc = os.path.join(runtime_dir, "openbox-rc.xml")
        with open(ob_rc, "w", encoding="utf-8") as fh:
            fh.write(OPENBOX_RC)
        p_ob = subprocess.Popen(
            [openbox_bin, "--config-file", ob_rc],
            env=x_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        procs.append(p_ob)
        time.sleep(0.25)

        def build_browser_cmd(url: str) -> list[str]:
            return [
                browser_bin,
                f"--user-data-dir={profile_dir}",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-dev-shm-usage",
                "--disable-gpu",
                "--disable-software-rasterizer",
                "--password-store=basic",
                "--window-position=0,0",
                f"--window-size={width},{height}",
                "--start-maximized",
                url,
            ]

        p_browser = subprocess.Popen(
            build_browser_cmd(initial_url),
            env=x_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        procs.append(p_browser)

        emit({
            "ready": True,
            "display": display,
            "vncPort": vnc_port,
            "browserBin": browser_bin,
            "useAuth": use_auth,
        })

        # Control loop: watch stdin for commands & watch Xtigervnc health
        stdin_fd = sys.stdin.fileno()
        buf = b""
        while True:
            if p_vnc.poll() is not None:
                emit({"event": "closed", "reason": "vnc_exited"})
                break
            r, _, _ = select.select([stdin_fd], [], [], 1.0)
            if stdin_fd in r:
                chunk = os.read(stdin_fd, 4096)
                if not chunk:
                    # SSH control channel closed -> tear down cleanly so 0 RAM leaks on VPS
                    break
                buf += chunk
                while b"\n" in buf:
                    line_b, buf = buf.split(b"\n", 1)
                    line_s = line_b.decode("utf-8", errors="ignore").strip()
                    if not line_s:
                        continue
                    try:
                        cmd_obj = json.loads(line_s)
                    except Exception:
                        continue
                    cmd_name = cmd_obj.get("cmd")
                    if cmd_name == "close":
                        cleanup()
                        return 0
                    if cmd_name == "open_url":
                        new_url = str(cmd_obj.get("url") or "").strip()
                        if new_url.startswith(("http://", "https://")):
                            subprocess.Popen(
                                [browser_bin, f"--user-data-dir={profile_dir}", new_url],
                                env=x_env,
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                            )
                            emit({"event": "url_opened", "url": new_url})
    except Exception as exc:
        emit({"ready": False, "error": str(exc)})
        cleanup()
        return 1

    cleanup()
    return 0


if __name__ == "__main__":
    sys.exit(main())
