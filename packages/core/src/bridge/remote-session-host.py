#!/usr/bin/env python3
"""
Pure-memory, zero-install VPS session host for The Team (奇迹小组).

Decouples the remote Claude CLI lifecycle and MCP reverse-tunnel traffic from
transient SSH connections:
  - Runs Claude CLI inside an independent process session so SSH drops / proxy
    node switches never kill the active turn.
  - Buffers stdout JSONL lines in RAM with monotonic sequence numbers; a fresh
    SSH connection re-attaches from `fromSeq` and resumes seamlessly.
  - Exposes a stable local MCP proxy port to Claude's `relay.py` and hot-swaps
    the upstream SSH `-R` port whenever a new SSH connection attaches,
    replaying any in-flight JSON-RPC requests (deduplicated on the local host).
  - Uses `/dev/shm` (RAM tmpfs) when available and self-destructs with full
    cleanup on EOF, explicit abort, or prolonged client disconnect.
"""
from __future__ import annotations
from collections import OrderedDict
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time

MAX_BUFFERED_LINES = 20000
MAX_STDERR_LINES = 120
ORPHAN_RUNNING_TIMEOUT_SEC = 240.0
ORPHAN_FINISHED_TIMEOUT_SEC = 90.0
EOF_GRACE_SEC = 2.0
MCP_DISCONNECT_FAIL_SEC = float(os.environ.get("MYHARNESS_MCP_DISCONNECT_FAIL_SEC", "25.0"))


def _build_mcp_error_line(raw_req_line: bytes, message: str) -> bytes | None:
    try:
        parsed = json.loads(raw_req_line.decode("utf-8"))
    except Exception:
        return None
    if not isinstance(parsed, dict) or parsed.get("id") is None:
        return None
    req_id = parsed.get("id")
    method = str(parsed.get("method") or "")
    if method == "tools/call":
        resp = {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{"type": "text", "text": f"Error: {message}"}],
                "isError": True,
            },
        }
    else:
        resp = {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32001, "message": message},
        }
    return (json.dumps(resp) + "\n").encode("utf-8")


def _pick_ram_temp_base() -> str | None:
    shm = "/dev/shm"
    try:
        if os.path.isdir(shm) and os.access(shm, os.W_OK):
            return shm
    except Exception:
        pass
    return None


def _kill_process_group(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGTERM)
        else:
            proc.terminate()
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass


def _force_kill_process_group(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


class McpProxyForwarder:
    """
    Stable local TCP proxy for Claude's `relay.py` that transparently survives
    SSH `-R` tunnel drops and upstream port swaps.
    """

    def __init__(self, initial_upstream_port: int, mcp_token: str) -> None:
        self._mcp_token = mcp_token
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._upstream_port = initial_upstream_port
        self._upstream_gen = 0
        self._stopped = False

        self._relay_sock: socket.socket | None = None
        self._upstream_sock: socket.socket | None = None
        self._pending: OrderedDict[str, bytes] = OrderedDict()
        self._notifications: list[bytes] = []
        self._disconnected_since: float | None = None

        self._server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(8)
        self.proxy_port: int = self._server.getsockname()[1]

        threading.Thread(target=self._accept_loop, daemon=True).start()
        threading.Thread(target=self._upstream_loop, daemon=True).start()

    def set_upstream_port(self, new_port: int) -> None:
        if new_port <= 0:
            return
        with self._cond:
            self._disconnected_since = None
            if new_port != self._upstream_port:
                self._upstream_port = new_port
                self._upstream_gen += 1
                old = self._upstream_sock
                self._upstream_sock = None
                if old is not None:
                    try:
                        old.shutdown(socket.SHUT_RDWR)
                    except Exception:
                        pass
                    try:
                        old.close()
                    except Exception:
                        pass
                self._cond.notify_all()
            else:
                self._cond.notify_all()

    def _fail_all_pending(self, message: str) -> None:
        with self._cond:
            pending_lines = list(self._pending.values())
            self._pending.clear()
            self._disconnected_since = None
            relay = self._relay_sock
        if relay is None or not pending_lines:
            return
        for raw_line in pending_lines:
            err_line = _build_mcp_error_line(raw_line, message)
            if err_line is not None:
                try:
                    relay.sendall(err_line)
                except Exception:
                    break

    def stop(self) -> None:
        self._fail_all_pending("The Team harness session closed -- please retry this tool call.")
        with self._cond:
            self._stopped = True
            socks = [self._relay_sock, self._upstream_sock, self._server]
            self._relay_sock = None
            self._upstream_sock = None
            self._cond.notify_all()
        for s in socks:
            if s is not None:
                try:
                    s.close()
                except Exception:
                    pass

    def _accept_loop(self) -> None:
        while True:
            try:
                conn, _ = self._server.accept()
            except Exception:
                break
            threading.Thread(target=self._handle_relay, args=(conn,), daemon=True).start()

    def _handle_relay(self, conn: socket.socket) -> None:
        try:
            conn.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        except Exception:
            pass
        rfile = conn.makefile("rb", buffering=0)
        authed = False
        try:
            while True:
                line = rfile.readline()
                if not line:
                    break
                if not authed:
                    try:
                        msg = json.loads(line.decode("utf-8"))
                    except Exception:
                        break
                    if msg.get("type") == "myharness.auth" and msg.get("token") == self._mcp_token:
                        authed = True
                        with self._cond:
                            self._relay_sock = conn
                            self._cond.notify_all()
                        continue
                    break

                self._enqueue_from_relay(line)
        except Exception:
            pass
        finally:
            with self._cond:
                if self._relay_sock is conn:
                    self._relay_sock = None
            try:
                conn.close()
            except Exception:
                pass

    def _enqueue_from_relay(self, raw_line: bytes) -> None:
        req_key: str | None = None
        try:
            parsed = json.loads(raw_line.decode("utf-8"))
            if isinstance(parsed, dict) and parsed.get("id") is not None:
                req_key = json.dumps(parsed["id"], sort_keys=True)
        except Exception:
            pass

        with self._cond:
            if req_key is not None:
                self._pending[req_key] = raw_line
            else:
                self._notifications.append(raw_line)
            upstream = self._upstream_sock
            if upstream is not None:
                try:
                    upstream.sendall(raw_line)
                    if req_key is None and self._notifications:
                        self._notifications.pop()
                except Exception:
                    try:
                        upstream.close()
                    except Exception:
                        pass
                    self._upstream_sock = None
                    if self._pending and self._disconnected_since is None:
                        self._disconnected_since = time.monotonic()
                    self._cond.notify_all()
            else:
                if self._pending and self._disconnected_since is None:
                    self._disconnected_since = time.monotonic()
                self._cond.notify_all()

    def _upstream_loop(self) -> None:
        while True:
            with self._cond:
                if self._stopped:
                    return
                port = self._upstream_port
                gen = self._upstream_gen

            sock: socket.socket | None = None
            try:
                sock = socket.create_connection(("127.0.0.1", port), timeout=5.0)
                try:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
                except Exception:
                    pass
                sock.settimeout(None)
                handshake = (json.dumps({"type": "myharness.auth", "token": self._mcp_token}) + "\n").encode("utf-8")
                sock.sendall(handshake)

                with self._cond:
                    if self._stopped or self._upstream_gen != gen:
                        sock.close()
                        continue
                    self._upstream_sock = sock
                    # Replay any in-flight JSON-RPC requests & queued notifications
                    for pending_line in list(self._pending.values()):
                        sock.sendall(pending_line)
                    for notif_line in list(self._notifications):
                        sock.sendall(notif_line)
                    self._notifications.clear()

                connected_at = time.monotonic()
                rfile = sock.makefile("rb", buffering=0)
                while True:
                    resp_line = rfile.readline()
                    if not resp_line:
                        break
                    self._deliver_to_relay(resp_line)
                if time.monotonic() - connected_at >= 2.0:
                    with self._cond:
                        self._disconnected_since = None
            except Exception:
                pass
            finally:
                if sock is not None:
                    with self._cond:
                        if self._upstream_sock is sock:
                            self._upstream_sock = None
                    try:
                        sock.close()
                    except Exception:
                        pass

            # Fail pending calls promptly if local harness stays disconnected beyond MCP_DISCONNECT_FAIL_SEC
            # (instead of letting Claude wait 180s for MCP_TOOL_TIMEOUT when desktop restarted/crashed).
            should_fail_msg: str | None = None
            with self._cond:
                if self._stopped:
                    return
                if self._pending:
                    if self._disconnected_since is None:
                        self._disconnected_since = time.monotonic()
                    elif time.monotonic() - self._disconnected_since >= MCP_DISCONNECT_FAIL_SEC:
                        should_fail_msg = (
                            f"The Team local harness disconnected or is restarting "
                            f"(no reconnect after {MCP_DISCONNECT_FAIL_SEC:g}s). "
                            f"This tool call may not have executed; please retry once reconnected."
                        )
                else:
                    self._disconnected_since = None
            if should_fail_msg is not None:
                self._fail_all_pending(should_fail_msg)

            # Brief wait before reconnect attempt (wakes immediately on set_upstream_port)
            with self._cond:
                if self._stopped:
                    return
                if self._upstream_gen == gen:
                    self._cond.wait(timeout=0.5)

    def _deliver_to_relay(self, resp_line: bytes) -> None:
        resp_key: str | None = None
        try:
            parsed = json.loads(resp_line.decode("utf-8"))
            if isinstance(parsed, dict) and parsed.get("id") is not None:
                resp_key = json.dumps(parsed["id"], sort_keys=True)
        except Exception:
            pass

        with self._cond:
            self._disconnected_since = None
            if resp_key is not None:
                self._pending.pop(resp_key, None)
            relay = self._relay_sock
        if relay is not None:
            try:
                relay.sendall(resp_line)
            except Exception:
                pass


def run_daemon(tmp_dir: str) -> int:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw)
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        return 2

    host_token: str = str(payload["hostToken"])
    mcp_token: str = str(payload["mcpToken"])
    initial_remote_port: int = int(payload["remotePort"])

    mcp_proxy = McpProxyForwarder(initial_remote_port, mcp_token)

    relay_path = os.path.join(tmp_dir, "relay.py")
    mcp_path = os.path.join(tmp_dir, "mcp.json")
    prompt_path = os.path.join(tmp_dir, "prompt.txt")

    with open(relay_path, "w", encoding="utf-8") as f:
        f.write(payload["relay"])
    try:
        os.chmod(relay_path, 0o700)
    except Exception:
        pass

    mcp_cfg = {
        "mcpServers": {
            "myharness": {
                "command": sys.executable,
                "args": ["-I", "-B", "-u", relay_path],
                "env": {
                    "MYHARNESS_MCP_PORT": str(mcp_proxy.proxy_port),
                    "MYHARNESS_MCP_TOKEN": mcp_token,
                },
            }
        }
    }
    for em in payload.get("extraHttpMcps") or []:
        ename = str(em.get("name") or "").strip()
        eurl = str(em.get("url") or "").strip()
        if ename and eurl and ename not in ("myharness", "workspace"):
            mcp_cfg["mcpServers"][ename] = {"type": "http", "url": eurl}

    with open(mcp_path, "w", encoding="utf-8") as f:
        json.dump(mcp_cfg, f)
    with open(prompt_path, "w", encoding="utf-8") as f:
        f.write(payload["prompt"])

    # Control server for attach / abort commands over SSH
    ctrl_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    ctrl_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    ctrl_srv.bind(("127.0.0.1", 0))
    ctrl_srv.listen(8)
    ctrl_port: int = ctrl_srv.getsockname()[1]

    state_lock = threading.Lock()
    state_cond = threading.Condition(state_lock)
    lines: list[str] = []
    base_seq = 0
    stderr_lines: list[str] = []
    done = False
    exit_code: int = 1
    eof_delivered = False
    eof_delivered_at = 0.0
    finished_at = 0.0
    attach_gen = 0
    active_attaches = 0
    last_detach_at = time.monotonic()
    shutdown_requested = False

    cmd = [payload["claudeBin"]] + list(payload["args"]) + [
        "--strict-mcp-config",
        "--mcp-config",
        mcp_path,
        "--append-system-prompt",
        payload["systemAppend"],
    ]
    home = os.environ.get("HOME") or os.environ.get("USERPROFILE") or tmp_dir

    proc_env = os.environ.copy()
    # Prevent Claude Code CLI from truncating or spilling large peer_consult / workspace_read
    # MCP tool responses to a VPS /tmp file (VPS built-in Read is intentionally disabled),
    # and raise MCP tool call timeout (30 min) so patient mid-turn ask_user_question / approval
    # waits never time out prematurely (broken links still fast-fail in 25s / <1s on restart).
    proc_env.setdefault("MAX_MCP_OUTPUT_TOKENS", "100000")
    proc_env.setdefault("MCP_TOOL_TIMEOUT", "1800000")

    popen_kwargs: dict = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "cwd": home,
        "env": proc_env,
    }
    if os.name == "posix":
        popen_kwargs["start_new_session"] = True

    pin = open(prompt_path, "rb")
    try:
        proc = subprocess.Popen(cmd, stdin=pin, **popen_kwargs)
    except Exception as exc:
        pin.close()
        with state_cond:
            stderr_lines.append(f"Failed to launch Claude CLI: {exc}")
            done = True
            exit_code = 127
            finished_at = time.monotonic()
        proc = None

    def _pump_stdout() -> None:
        nonlocal base_seq
        if proc is None or proc.stdout is None:
            return
        try:
            for raw_line in iter(proc.stdout.readline, b""):
                text = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                with state_cond:
                    lines.append(text)
                    if len(lines) > MAX_BUFFERED_LINES:
                        drop = len(lines) - MAX_BUFFERED_LINES
                        del lines[:drop]
                        base_seq += drop
                    state_cond.notify_all()
        except Exception:
            pass

    def _pump_stderr() -> None:
        if proc is None or proc.stderr is None:
            return
        try:
            for raw_line in iter(proc.stderr.readline, b""):
                text = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                if not text:
                    continue
                with state_cond:
                    stderr_lines.append(text)
                    if len(stderr_lines) > MAX_STDERR_LINES:
                        del stderr_lines[:-MAX_STDERR_LINES]
        except Exception:
            pass

    def _wait_proc() -> None:
        nonlocal done, exit_code, finished_at
        if proc is None:
            return
        rc = proc.wait()
        try:
            pin.close()
        except Exception:
            pass
        t_out.join(timeout=2.0)
        t_err.join(timeout=2.0)
        with state_cond:
            done = True
            exit_code = rc
            finished_at = time.monotonic()
            state_cond.notify_all()

    t_out = threading.Thread(target=_pump_stdout, daemon=True)
    t_err = threading.Thread(target=_pump_stderr, daemon=True)
    t_wait = threading.Thread(target=_wait_proc, daemon=True)
    if proc is not None:
        t_out.start()
        t_err.start()
        t_wait.start()

    def _handle_ctrl(conn: socket.socket) -> None:
        nonlocal attach_gen, active_attaches, last_detach_at, eof_delivered, eof_delivered_at, shutdown_requested
        try:
            conn.settimeout(15.0)
            rfile = conn.makefile("rb", buffering=0)
            first = rfile.readline()
            if not first:
                return
            req = json.loads(first.decode("utf-8"))
            if req.get("token") != host_token:
                return
            cmd_name = req.get("cmd")
            if cmd_name == "abort":
                _kill_process_group(proc)
                with state_cond:
                    shutdown_requested = True
                    state_cond.notify_all()
                try:
                    conn.sendall(b'{"ok":true}\n')
                except Exception:
                    pass
                return

            if cmd_name != "attach":
                return

            from_seq = int(req.get("fromSeq") or 0)
            mcp_port = int(req.get("mcpPort") or 0)
            if mcp_port > 0:
                mcp_proxy.set_upstream_port(mcp_port)

            conn.settimeout(None)
            try:
                conn.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
            except Exception:
                pass

            with state_cond:
                attach_gen += 1
                my_gen = attach_gen
                active_attaches += 1
                state_cond.notify_all()

            try:
                cursor = max(from_seq, 0)
                while True:
                    batch: list[tuple[int, str]] = []
                    send_eof = False
                    rc_snapshot = 0
                    stderr_snapshot: list[str] = []

                    with state_cond:
                        if shutdown_requested or my_gen != attach_gen:
                            break
                        if cursor < base_seq:
                            cursor = base_seq
                        total_seq = base_seq + len(lines)
                        if cursor < total_seq:
                            start_idx = cursor - base_seq
                            for idx in range(start_idx, len(lines)):
                                batch.append((base_seq + idx, lines[idx]))
                            cursor = total_seq
                        elif done:
                            send_eof = True
                            rc_snapshot = exit_code
                            stderr_snapshot = list(stderr_lines[-20:])
                        else:
                            state_cond.wait(timeout=10.0)
                            if shutdown_requested or my_gen != attach_gen:
                                break
                            if cursor == base_seq + len(lines) and not done:
                                # Send lightweight keepalive frame to prevent idle NAT drops
                                conn.sendall(b'{"__theteam_hb__":true}\n')
                                continue

                    for seq_num, text in batch:
                        frame = json.dumps({"__theteam_seq__": seq_num, "line": text}, ensure_ascii=False) + "\n"
                        conn.sendall(frame.encode("utf-8"))

                    if send_eof:
                        eof_frame = (
                            json.dumps(
                                {
                                    "__theteam_eof__": True,
                                    "exitCode": rc_snapshot,
                                    "stderr": stderr_snapshot,
                                },
                                ensure_ascii=False,
                            )
                            + "\n"
                        )
                        conn.sendall(eof_frame.encode("utf-8"))
                        with state_cond:
                            eof_delivered = True
                            eof_delivered_at = time.monotonic()
                            state_cond.notify_all()
                        break
            finally:
                with state_cond:
                    active_attaches = max(0, active_attaches - 1)
                    if active_attaches == 0:
                        last_detach_at = time.monotonic()
                    state_cond.notify_all()
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def _accept_ctrl() -> None:
        while True:
            try:
                conn, _ = ctrl_srv.accept()
            except Exception:
                break
            threading.Thread(target=_handle_ctrl, args=(conn,), daemon=True).start()

    threading.Thread(target=_accept_ctrl, daemon=True).start()

    # Announce readiness to the launcher and detach stdio immediately
    ready_msg = json.dumps({"ctrlPort": ctrl_port, "pid": os.getpid()}) + "\n"
    sys.stdout.write(ready_msg)
    sys.stdout.flush()
    try:
        sys.stdout.close()
    except Exception:
        pass

    # Watchdog loop for zero-leak automatic cleanup
    try:
        while True:
            with state_cond:
                state_cond.wait(timeout=2.0)
                now = time.monotonic()
                if shutdown_requested:
                    break
                if done and eof_delivered and (now - eof_delivered_at) >= EOF_GRACE_SEC:
                    break
                if done and active_attaches == 0 and finished_at > 0 and (now - finished_at) >= ORPHAN_FINISHED_TIMEOUT_SEC:
                    break
                if not done and active_attaches == 0 and (now - last_detach_at) >= ORPHAN_RUNNING_TIMEOUT_SEC:
                    _kill_process_group(proc)
                    break
    finally:
        if proc is not None and proc.poll() is None:
            _kill_process_group(proc)
            time.sleep(0.5)
            _force_kill_process_group(proc)
        mcp_proxy.stop()
        try:
            ctrl_srv.close()
        except Exception:
            pass
        shutil.rmtree(tmp_dir, ignore_errors=True)

    return 0


def attach_stream(ctrl_port: int, host_token: str, from_seq: int, mcp_port: int) -> int:
    sock = socket.create_connection(("127.0.0.1", ctrl_port), timeout=10.0)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
    except Exception:
        pass
    sock.settimeout(None)
    req = {
        "cmd": "attach",
        "token": host_token,
        "fromSeq": from_seq,
        "mcpPort": mcp_port,
    }
    sock.sendall((json.dumps(req) + "\n").encode("utf-8"))
    rfile = sock.makefile("rb", buffering=0)
    try:
        while True:
            line = rfile.readline()
            if not line:
                break
            sys.stdout.buffer.write(line)
            sys.stdout.buffer.flush()
    except BrokenPipeError:
        return 0
    finally:
        try:
            sock.close()
        except Exception:
            pass
    return 0


def run_launcher() -> int:
    raw = globals().get("__theteam_raw_payload__")
    if raw is None:
        raw = sys.stdin.read()
    payload = json.loads(raw)
    base = _pick_ram_temp_base()
    tmp_dir = tempfile.mkdtemp(prefix="theteam.", dir=base)

    # Copy our own script into tmp_dir so the detached daemon is self-contained
    host_script = payload.get("hostScript")
    host_path = os.path.join(tmp_dir, "host.py")
    if host_script:
        with open(host_path, "w", encoding="utf-8") as f:
            f.write(host_script)
    else:
        shutil.copyfile(os.path.abspath(__file__), host_path)

    popen_kwargs: dict = {
        "stdin": subprocess.PIPE,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.DEVNULL,
    }
    if os.name == "posix":
        popen_kwargs["start_new_session"] = True
    elif hasattr(subprocess, "CREATE_NEW_PROCESS_GROUP"):
        popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP

    daemon = subprocess.Popen(
        [sys.executable, "-I", "-B", "-u", host_path, "--daemon", tmp_dir],
        **popen_kwargs,
    )
    assert daemon.stdin is not None and daemon.stdout is not None
    daemon.stdin.write(raw.encode("utf-8"))
    daemon.stdin.close()

    ready_line = daemon.stdout.readline().decode("utf-8", errors="replace").strip()
    daemon.stdout.close()
    if not ready_line:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        sys.stderr.write("The Team VPS session host failed to start\n")
        return 1

    ready = json.loads(ready_line)
    ctrl_port = int(ready["ctrlPort"])
    host_pid = int(ready["pid"])

    announce = json.dumps({"__theteam_host__": True, "ctrlPort": ctrl_port, "pid": host_pid}) + "\n"
    sys.stdout.write(announce)
    sys.stdout.flush()

    return attach_stream(
        ctrl_port=ctrl_port,
        host_token=str(payload["hostToken"]),
        from_seq=0,
        mcp_port=int(payload["remotePort"]),
    )


def main() -> int:
    if len(sys.argv) >= 3 and sys.argv[1] == "--daemon":
        return run_daemon(sys.argv[2])
    return run_launcher()


if __name__ == "__main__":
    raise SystemExit(main())
