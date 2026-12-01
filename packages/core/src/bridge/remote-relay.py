#!/usr/bin/env python3
"""
Minimal zero-dependency MCP stdio-to-TCP relay injected onto VPS per SSH session.
Bridges Claude CLI's stdio MCP transport to the reverse-forwarded local MyHarness MCP server.
"""
import json
import os
import socket
import sys
import threading


def main() -> int:
    port = int(os.environ.get("MYHARNESS_MCP_PORT", "0"))
    token = os.environ.get("MYHARNESS_MCP_TOKEN", "")
    if port <= 0 or not token:
        sys.stderr.write("Missing MYHARNESS_MCP_PORT or MYHARNESS_MCP_TOKEN\n")
        return 2

    sock = socket.create_connection(("127.0.0.1", port), timeout=15)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
    except Exception:
        pass
    sock.settimeout(None)

    # Authenticate the reverse tunnel with per-run ephemeral token
    handshake = json.dumps({"type": "myharness.auth", "token": token}) + "\n"
    sock.sendall(handshake.encode("utf-8"))

    sock_r = sock.makefile("rb", buffering=0)

    def pump_sock_to_stdout() -> None:
        try:
            while True:
                line = sock_r.readline()
                if not line:
                    break
                sys.stdout.buffer.write(line)
                sys.stdout.buffer.flush()
        except Exception:
            pass
        finally:
            try:
                sys.stdout.buffer.flush()
            except Exception:
                pass

    t = threading.Thread(target=pump_sock_to_stdout, daemon=True)
    t.start()

    try:
        while True:
            line = sys.stdin.buffer.readline()
            if not line:
                break
            sock.sendall(line)
    except Exception:
        pass
    finally:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        sock.close()

    t.join(timeout=1.0)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
