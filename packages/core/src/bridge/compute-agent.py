#!/usr/bin/env python3
"""
The Team — Zero-Dependency Compute Agent (Python 3.9+ stdlib only).
Runs on Windows, Linux, or macOS workstations (e.g. lab GPU machines).
- Auth: constant-time Bearer token check on every request.
- Sandbox: strictly confines workspaces, datasets, and jobs inside --work-root.
- Telemetry: live CPU, RAM, Disk, NVIDIA GPU (nvidia-smi), and runtimes.
- Jobs: detached long-running MATLAB (-batch), Python, and Shell execution with
  persistent log files and full process-tree termination (zero zombie GPU leaks).
- Sync: SHA-256 incremental file push/pull between local PC and compute node.
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import datetime
import hashlib
import hmac
import json
import os
import platform
import re
import secrets
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

AGENT_VERSION = "1.7.7"
USER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,31}$")
ADMIN_IDENTITY: Dict[str, str] = {"userId": "admin", "role": "admin", "label": "管理员"}
IS_WINDOWS = os.name == "nt"
CREATE_NO_WINDOW = 0x08000000 if IS_WINDOWS else 0
CREATE_NEW_PROCESS_GROUP = 0x00000200 if IS_WINDOWS else 0


def utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def iso_after_seconds(seconds: float) -> str:
    dt = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=float(seconds))
    return dt.isoformat().replace("+00:00", "Z")


def parse_iso_utc(raw: Optional[str]) -> Optional[datetime.datetime]:
    if not raw or not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    try:
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        dt = datetime.datetime.fromisoformat(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return dt.astimezone(datetime.timezone.utc)
    except Exception:
        return None


def is_iso_expired(raw: Optional[str]) -> bool:
    dt = parse_iso_utc(raw)
    if dt is None:
        return False
    return datetime.datetime.now(datetime.timezone.utc) > dt


def decode_mixed_bytes(raw: bytes) -> str:
    """Decode bytes that may mix UTF-8 (agent headers/Python) and GB18030/CP936 (Windows MATLAB/CMD)."""
    if not raw:
        return ""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        pass
    out: List[str] = []
    for line in raw.splitlines(keepends=True):
        try:
            out.append(line.decode("utf-8"))
        except UnicodeDecodeError:
            out.append(line.decode("gb18030", errors="replace"))
    return "".join(out)


def run_hidden(cmd: List[str], timeout: float = 8.0) -> Tuple[int, str, str]:
    kwargs: Dict[str, Any] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "timeout": timeout,
    }
    if IS_WINDOWS:
        kwargs["creationflags"] = CREATE_NO_WINDOW
    try:
        proc = subprocess.run(cmd, **kwargs)
        out = decode_mixed_bytes(proc.stdout).strip()
        err = decode_mixed_bytes(proc.stderr).strip()
        return proc.returncode, out, err
    except Exception as exc:
        return 1, "", str(exc)


# ---- Hardware & Runtime Telemetry ----


def get_memory_mb() -> Tuple[Optional[int], Optional[int]]:
    if IS_WINDOWS:
        try:
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                total_mb = int(stat.ullTotalPhys // (1024 * 1024))
                used_mb = int((stat.ullTotalPhys - stat.ullAvailPhys) // (1024 * 1024))
                return used_mb, total_mb
        except Exception:
            pass
    else:
        try:
            meminfo: Dict[str, int] = {}
            with open("/proc/meminfo", "r", encoding="utf-8") as fh:
                for line in fh:
                    if ":" in line:
                        k, v = line.split(":", 1)
                        parts = v.strip().split()
                        if parts and parts[0].isdigit():
                            meminfo[k.strip()] = int(parts[0])
            if "MemTotal" in meminfo:
                total_kb = meminfo["MemTotal"]
                avail_kb = meminfo.get("MemAvailable", meminfo.get("MemFree", 0))
                return int((total_kb - avail_kb) // 1024), int(total_kb // 1024)
        except Exception:
            pass
    return None, None


def get_cpu_hardware_info() -> Tuple[Optional[str], Optional[float]]:
    """Returns (cpu_model_name, base_speed_ghz) using stdlib only."""
    model: Optional[str] = None
    speed_ghz: Optional[float] = None
    if IS_WINDOWS:
        try:
            import winreg  # type: ignore

            with winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE,
                r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
            ) as key:
                try:
                    raw_name, _ = winreg.QueryValueEx(key, "ProcessorNameString")
                    if raw_name:
                        model = " ".join(str(raw_name).split())
                except Exception:
                    pass
                try:
                    mhz, _ = winreg.QueryValueEx(key, "~MHz")
                    if isinstance(mhz, (int, float)) and mhz > 0:
                        speed_ghz = round(float(mhz) / 1000.0, 2)
                except Exception:
                    pass
        except Exception:
            pass
    else:
        try:
            with open("/proc/cpuinfo", "r", encoding="utf-8", errors="ignore") as fh:
                for line in fh:
                    if not model and line.lower().startswith("model name") and ":" in line:
                        model = " ".join(line.split(":", 1)[1].split())
                    elif speed_ghz is None and line.lower().startswith("cpu mhz") and ":" in line:
                        val = float(line.split(":", 1)[1].strip())
                        if val > 0:
                            speed_ghz = round(val / 1000.0, 2)
                    if model and speed_ghz is not None:
                        break
        except Exception:
            pass
    if not model:
        proc = platform.processor().strip()
        if proc:
            model = proc
    return model, speed_ghz


def get_uptime_seconds() -> Optional[int]:
    if IS_WINDOWS:
        try:
            get_tick = ctypes.windll.kernel32.GetTickCount64
            get_tick.restype = ctypes.c_uint64
            return int(get_tick() // 1000)
        except Exception:
            return None
    try:
        with open("/proc/uptime", "r", encoding="utf-8") as fh:
            first = fh.read().strip().split()[0]
        return max(0, int(float(first)))
    except Exception:
        return None


class CpuSampler:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._last_sample: Optional[Tuple[int, int, int]] = None
        self._last_pct: Optional[float] = None
        self._last_cores: Optional[List[Tuple[int, int, int]]] = None
        self._last_core_pcts: Optional[List[float]] = None

    def _read_windows_times(self) -> Optional[Tuple[int, int, int]]:
        try:
            class FILETIME(ctypes.Structure):
                _fields_ = [("dwLowDateTime", ctypes.c_uint32), ("dwHighDateTime", ctypes.c_uint32)]

            idle, kernel, user = FILETIME(), FILETIME(), FILETIME()
            if not ctypes.windll.kernel32.GetSystemTimes(
                ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)
            ):
                return None

            def to_int(ft: FILETIME) -> int:
                return (ft.dwHighDateTime << 32) | ft.dwLowDateTime

            return to_int(idle), to_int(kernel), to_int(user)
        except Exception:
            return None

    def _read_windows_per_core_times(self) -> Optional[List[Tuple[int, int, int]]]:
        try:
            class SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION(ctypes.Structure):
                _fields_ = [
                    ("IdleTime", ctypes.c_int64),
                    ("KernelTime", ctypes.c_int64),
                    ("UserTime", ctypes.c_int64),
                    ("DpcTime", ctypes.c_int64),
                    ("InterruptTime", ctypes.c_int64),
                    ("InterruptCount", ctypes.c_uint32),
                    ("Reserved", ctypes.c_uint32),
                ]

            ntdll = ctypes.windll.ntdll
            struct_size = ctypes.sizeof(SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION)
            slots = max(os.cpu_count() or 1, 64)
            arr_type = SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION * slots
            buf = arr_type()
            ret_len = ctypes.c_ulong(0)
            status = ntdll.NtQuerySystemInformation(
                8,  # SystemProcessorPerformanceInformation
                ctypes.byref(buf),
                ctypes.sizeof(buf),
                ctypes.byref(ret_len),
            )
            if status != 0 and ret_len.value > ctypes.sizeof(buf):
                slots = max(1, (ret_len.value + struct_size - 1) // struct_size)
                arr_type = SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION * slots
                buf = arr_type()
                ret_len = ctypes.c_ulong(0)
                status = ntdll.NtQuerySystemInformation(
                    8,
                    ctypes.byref(buf),
                    ctypes.sizeof(buf),
                    ctypes.byref(ret_len),
                )
            if status != 0:
                return None
            count = ret_len.value // struct_size
            if count <= 0:
                return None
            return [(buf[i].IdleTime, buf[i].KernelTime, buf[i].UserTime) for i in range(count)]
        except Exception:
            return None

    def _read_linux_times(self) -> Optional[Tuple[int, int, int]]:
        try:
            with open("/proc/stat", "r", encoding="utf-8") as fh:
                first = fh.readline().strip().split()
            if first and first[0] == "cpu":
                nums = [int(x) for x in first[1:9]]
                idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
                total = sum(nums)
                return idle, total, 0
        except Exception:
            return None
        return None

    def _read_linux_per_core_times(self) -> Optional[List[Tuple[int, int, int]]]:
        try:
            rows: List[Tuple[int, int, int]] = []
            with open("/proc/stat", "r", encoding="utf-8") as fh:
                for line in fh:
                    parts = line.strip().split()
                    if not parts:
                        continue
                    if parts[0].startswith("cpu") and len(parts[0]) > 3 and parts[0][3:].isdigit():
                        nums = [int(x) for x in parts[1:9]]
                        idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
                        total = sum(nums)
                        rows.append((idle, total, 0))
            return rows if rows else None
        except Exception:
            return None

    def sample(self) -> Tuple[Optional[float], Optional[List[float]]]:
        with self._lock:
            now_sample = self._read_windows_times() if IS_WINDOWS else self._read_linux_times()
            now_cores = self._read_windows_per_core_times() if IS_WINDOWS else self._read_linux_per_core_times()
            if now_sample is None and now_cores is None:
                return self._last_pct, self._last_core_pcts
            if self._last_sample is None:
                self._last_sample = now_sample
                self._last_cores = now_cores
                time.sleep(0.12)
                now_sample = self._read_windows_times() if IS_WINDOWS else self._read_linux_times()
                now_cores = self._read_windows_per_core_times() if IS_WINDOWS else self._read_linux_per_core_times()

            if now_sample is not None and self._last_sample is not None:
                prev = self._last_sample
                self._last_sample = now_sample
                if IS_WINDOWS:
                    idle_d = now_sample[0] - prev[0]
                    total_d = (now_sample[1] - prev[1]) + (now_sample[2] - prev[2])
                else:
                    idle_d = now_sample[0] - prev[0]
                    total_d = now_sample[1] - prev[1]
                if total_d > 0:
                    self._last_pct = max(0.0, min(100.0, round((1.0 - idle_d / total_d) * 100.0, 1)))

            if now_cores is not None and self._last_cores is not None and len(now_cores) == len(self._last_cores):
                prev_cores = self._last_cores
                self._last_cores = now_cores
                core_pcts: List[float] = []
                for idx, cur in enumerate(now_cores):
                    prv = prev_cores[idx]
                    if IS_WINDOWS:
                        idle_d = cur[0] - prv[0]
                        total_d = (cur[1] - prv[1]) + (cur[2] - prv[2])
                    else:
                        idle_d = cur[0] - prv[0]
                        total_d = cur[1] - prv[1]
                    if total_d > 0:
                        core_pcts.append(max(0.0, min(100.0, round((1.0 - idle_d / total_d) * 100.0, 1))))
                    else:
                        core_pcts.append(0.0)
                if core_pcts:
                    self._last_core_pcts = core_pcts
            elif now_cores is not None:
                self._last_cores = now_cores

            return self._last_pct, self._last_core_pcts

    def sample_percent(self) -> Optional[float]:
        pct, _ = self.sample()
        return pct


def query_nvidia_gpus() -> List[Dict[str, Any]]:
    smi = shutil.which("nvidia-smi")
    if not smi and IS_WINDOWS:
        candidate = Path(r"C:\Windows\System32\nvidia-smi.exe")
        if candidate.exists():
            smi = str(candidate)
    if not smi:
        return []
    code, out, _ = run_hidden(
        [
            smi,
            "--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu,driver_version",
            "--format=csv,noheader,nounits",
        ],
        timeout=5.0,
    )
    if code != 0 or not out:
        return []
    gpus: List[Dict[str, Any]] = []
    for raw_line in out.splitlines():
        parts = [p.strip() for p in raw_line.split(",")]
        if len(parts) < 5:
            continue
        try:
            gpu: Dict[str, Any] = {
                "index": int(parts[0]),
                "name": parts[1],
                "memoryUsedMiB": int(float(parts[2])),
                "memoryTotalMiB": int(float(parts[3])),
                "utilizationPct": int(float(parts[4])),
            }
            if len(parts) > 5 and parts[5].replace(".", "", 1).isdigit():
                gpu["temperatureC"] = int(float(parts[5]))
            if len(parts) > 6 and parts[6]:
                gpu["driverVersion"] = parts[6]
            gpus.append(gpu)
        except Exception:
            continue
    return gpus


def find_matlab_binary() -> Optional[str]:
    found = shutil.which("matlab")
    if found:
        return found
    if IS_WINDOWS:
        for drive in ("C", "D", "E", "F"):
            base = Path(f"{drive}:\\Program Files\\MATLAB")
            if base.exists():
                versions = sorted(base.iterdir(), reverse=True)
                for ver_dir in versions:
                    cand = ver_dir / "bin" / "matlab.exe"
                    if cand.exists():
                        return str(cand)
    return None


def discover_runtimes() -> Dict[str, str]:
    runtimes: Dict[str, str] = {
        "python": f"Python {platform.python_version()} ({sys.executable})",
    }
    matlab_bin = find_matlab_binary()
    if matlab_bin:
        runtimes["matlab"] = matlab_bin
    node_bin = shutil.which("node")
    if node_bin:
        code, out, _ = run_hidden([node_bin, "-v"], timeout=3.0)
        runtimes["node"] = f"{out} ({node_bin})" if code == 0 and out else node_bin
    return runtimes


# ---- Sandboxed Compute State & Job Manager ----


class ComputeAgentState:
    def __init__(self, work_root: Path, auth_token: str) -> None:
        self.work_root = work_root.resolve()
        self.workspaces_dir = self.work_root / "workspaces"
        self.datasets_dir = self.work_root / "datasets"
        self.jobs_dir = self.work_root / "jobs"
        self.users_path = self.work_root / "users.json"
        for d in (self.work_root, self.workspaces_dir, self.datasets_dir, self.jobs_dir):
            d.mkdir(parents=True, exist_ok=True)

        self.auth_token = auth_token
        self.cpu_sampler = CpuSampler()
        self._runtimes_cache: Tuple[float, Dict[str, str]] = (0.0, {})
        self._users_lock = threading.Lock()
        self._users: Dict[str, Dict[str, Any]] = {}
        self._jobs_lock = threading.Lock()
        self._jobs: Dict[str, Dict[str, Any]] = {}
        self._procs: Dict[str, subprocess.Popen[bytes]] = {}
        self._nas_transfers: Dict[str, Dict[str, Any]] = {}
        self._nas_transfer_cancels: Dict[str, threading.Event] = {}
        self._nas_transfer_procs: Dict[str, subprocess.Popen[bytes]] = {}
        self._nas_host_cache: Dict[Tuple[str, str, int], Tuple[str, bool, float]] = {}
        self._last_reconcile_ts: float = 0.0
        self._server: Optional[ThreadingHTTPServer] = None
        self._load_users()
        self._load_persisted_jobs()

    def _load_users(self) -> None:
        if not self.users_path.is_file():
            return
        try:
            raw = json.loads(self.users_path.read_text(encoding="utf-8"))
            items = raw.get("users", []) if isinstance(raw, dict) else []
            loaded: Dict[str, Dict[str, Any]] = {}
            for item in items:
                if not isinstance(item, dict):
                    continue
                uid = str(item.get("userId") or "").strip().lower()
                tok = str(item.get("token") or "").strip()
                claim_hash = str(item.get("claimTokenHash") or "").strip()
                if not uid or uid == "admin" or not USER_ID_RE.match(uid):
                    continue
                if not tok and not claim_hash:
                    continue
                rec: Dict[str, Any] = {
                    "userId": uid,
                    "label": str(item.get("label") or uid).strip()[:64] or uid,
                    "token": tok,
                    "createdAt": str(item.get("createdAt") or utc_now_iso()),
                }
                for opt_key in (
                    "rotatedAt",
                    "claimTokenHash",
                    "claimExpiresAt",
                    "accessTtlDays",
                    "accessTtlSeconds",
                    "pendingAccessTtlDays",
                    "pendingAccessTtlSeconds",
                    "accessExpiresAt",
                    "deviceId",
                    "deviceName",
                    "claimedAt",
                    "lastSeenAt",
                    "lastSeenIp",
                    "includesNas",
                    "pendingNasConfig",
                ):
                    if opt_key in item and item[opt_key] is not None:
                        rec[opt_key] = item[opt_key]
                loaded[uid] = rec
            with self._users_lock:
                self._users = loaded
        except Exception:
            pass

    def _persist_users_locked(self) -> None:
        payload = {"version": 2, "users": list(self._users.values())}
        tmp = self.users_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        if not IS_WINDOWS:
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
        os.replace(tmp, self.users_path)

    def authenticate_token(
        self,
        provided: str,
        client_ip: Optional[str] = None,
        device_id: Optional[str] = None,
    ) -> Tuple[Optional[Dict[str, str]], Optional[str]]:
        tok = (provided or "").strip()
        if not tok:
            return None, "Unauthorized"
        if hmac.compare_digest(tok, self.auth_token):
            return dict(ADMIN_IDENTITY), None
        matched_uid: Optional[str] = None
        matched_label: str = ""
        expired = False
        device_mismatch = False
        provided_dev = (device_id or "").strip()
        now_ts = time.time()
        with self._users_lock:
            for user in self._users.values():
                stored_tok = str(user.get("token") or "")
                if not stored_tok:
                    continue
                if hmac.compare_digest(tok, stored_tok):
                    if is_iso_expired(user.get("accessExpiresAt")):
                        expired = True
                        break
                    bound_dev = str(user.get("deviceId") or "").strip()
                    if bound_dev and provided_dev and not hmac.compare_digest(provided_dev, bound_dev):
                        device_mismatch = True
                        break
                    matched_uid = str(user["userId"])
                    matched_label = str(user.get("label") or matched_uid)
                    # Throttled lastSeenAt/lastSeenIp update (write to disk at most once per 60s per member)
                    prev_ts = float(user.get("_lastSeenPersistTs") or 0.0)
                    user["lastSeenAt"] = utc_now_iso()
                    if client_ip:
                        user["lastSeenIp"] = str(client_ip)[:64]
                    if now_ts - prev_ts >= 60.0:
                        user["_lastSeenPersistTs"] = now_ts
                        try:
                            self._persist_users_locked()
                        except Exception:
                            pass
                    break
        if expired:
            return None, "访问权限已到期，请联系管理员续期"
        if device_mismatch:
            return None, "设备绑定不匹配：该访问凭证已绑定至其他设备"
        if matched_uid:
            return {
                "userId": matched_uid,
                "role": "member",
                "label": matched_label,
            }, None
        return None, "Invalid token"

    def _compute_user_status(self, u: Dict[str, Any]) -> str:
        tok = str(u.get("token") or "")
        if tok:
            return "expired" if is_iso_expired(u.get("accessExpiresAt")) else "active"
        if u.get("claimTokenHash"):
            return "expired" if is_iso_expired(u.get("claimExpiresAt")) else "pending-claim"
        return "expired"

    def _format_user_public(
        self,
        u: Dict[str, Any],
        running_by_owner: Optional[Dict[str, int]] = None,
        total_by_owner: Optional[Dict[str, int]] = None,
    ) -> Dict[str, Any]:
        uid = str(u["userId"])
        tok = str(u.get("token") or "")
        status = self._compute_user_status(u)
        preview = (
            f"{tok[:6]}...{tok[-4:]}"
            if len(tok) >= 12
            else ("待兑换" if status == "pending-claim" else "已失效")
        )
        claim_exp_dt = parse_iso_utc(u.get("claimExpiresAt")) if u.get("claimTokenHash") else None
        claim_remaining_sec: Optional[int] = None
        if claim_exp_dt is not None:
            diff_sec = (claim_exp_dt - datetime.datetime.now(datetime.timezone.utc)).total_seconds()
            claim_remaining_sec = max(0, int(diff_sec + 0.999))
        has_active_pending_claim = bool(
            u.get("claimTokenHash") and claim_remaining_sec is not None and claim_remaining_sec > 0
        )
        out: Dict[str, Any] = {
            "userId": uid,
            "label": str(u.get("label") or uid),
            "createdAt": str(u.get("createdAt") or ""),
            "tokenPreview": preview,
            "status": status,
            "activeJobsCount": (running_by_owner or {}).get(uid, 0),
            "totalJobsCount": (total_by_owner or {}).get(uid, 0),
            "accessExpiresAt": u.get("accessExpiresAt"),
            "accessTtlDays": u.get("accessTtlDays"),
            "includesNas": bool(u.get("includesNas") or u.get("pendingNasConfig")),
            "pendingClaim": has_active_pending_claim,
        }
        if u.get("deviceName"):
            out["deviceName"] = str(u["deviceName"])
        if u.get("deviceId"):
            out["deviceId"] = str(u["deviceId"])
        if u.get("claimedAt"):
            out["claimedAt"] = str(u["claimedAt"])
        if u.get("lastSeenAt"):
            out["lastSeenAt"] = str(u["lastSeenAt"])
        if u.get("lastSeenIp"):
            out["lastSeenIp"] = str(u["lastSeenIp"])
        if status == "pending-claim" or has_active_pending_claim:
            if u.get("claimExpiresAt"):
                out["claimExpiresAt"] = str(u["claimExpiresAt"])
            if claim_remaining_sec is not None:
                out["claimRemainingSeconds"] = claim_remaining_sec
        return out

    def list_users(self) -> List[Dict[str, Any]]:
        self._reconcile_adopted_jobs()
        with self._jobs_lock:
            running_by_owner: Dict[str, int] = {}
            total_by_owner: Dict[str, int] = {}
            for meta in self._jobs.values():
                owner = str(meta.get("owner") or "admin")
                total_by_owner[owner] = total_by_owner.get(owner, 0) + 1
                if meta.get("status") == "running":
                    running_by_owner[owner] = running_by_owner.get(owner, 0) + 1
        with self._users_lock:
            items = list(self._users.values())
        out = [self._format_user_public(u, running_by_owner, total_by_owner) for u in items]
        out.sort(key=lambda x: x.get("createdAt", ""), reverse=True)
        return out

    def create_or_rotate_user(self, user_id: str, label: Optional[str] = None, rotate: bool = False) -> Dict[str, Any]:
        uid = str(user_id or "").strip().lower()
        if not uid or uid == "admin" or not USER_ID_RE.match(uid):
            raise ValueError("成员 ID 需为 2~32 位小写字母、数字、下划线或连字符，且不能为 admin")
        clean_label = str(label or uid).strip()[:64] or uid
        new_token = secrets.token_hex(24)
        now = utc_now_iso()
        with self._users_lock:
            existing = self._users.get(uid)
            if existing and not rotate:
                raise ValueError(f"成员 {uid} 已存在；如需重置其邀请码与密钥，请启用 rotate=true。")
            record = {
                "userId": uid,
                "label": clean_label,
                "token": new_token,
                "createdAt": existing["createdAt"] if existing else now,
                "rotatedAt": now if existing else None,
            }
            self._users[uid] = record
            self._persist_users_locked()
        return {
            "ok": True,
            "user": self._format_user_public(record),
            "token": new_token,
            "rotated": bool(existing),
        }

    def create_one_time_invite(
        self,
        user_id: str,
        label: Optional[str] = None,
        rotate: bool = False,
        claim_ttl_minutes: float = 30.0,
        claim_ttl_seconds: Optional[float] = None,
        access_ttl_days: Optional[int] = None,
        access_ttl_seconds: Optional[float] = None,
        nas_config: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        uid = str(user_id or "").strip().lower()
        if not uid or uid == "admin" or not USER_ID_RE.match(uid):
            raise ValueError("成员 ID 需为 2~32 位小写字母、数字、下划线或连字符，且不能为 admin")
        clean_label = str(label or uid).strip()[:64] or uid

        if claim_ttl_seconds is not None and claim_ttl_seconds > 0:
            eff_claim_sec = max(1.0, min(86400.0, float(claim_ttl_seconds)))
            eff_claim_min = max(1, round(eff_claim_sec / 60.0))
        else:
            eff_claim_min = max(1, min(1440, int(round(float(claim_ttl_minutes or 30)))))
            eff_claim_sec = float(eff_claim_min * 60)

        norm_access_days: Optional[int] = None
        norm_access_sec: Optional[float] = None
        if access_ttl_seconds is not None and float(access_ttl_seconds) > 0:
            norm_access_sec = float(access_ttl_seconds)
        elif access_ttl_days is not None and int(access_ttl_days) > 0:
            norm_access_days = max(1, min(3650, int(access_ttl_days)))

        claim_token = secrets.token_hex(24)
        claim_hash = hashlib.sha256(claim_token.encode("utf-8")).hexdigest()
        now = utc_now_iso()
        claim_expires_at = iso_after_seconds(eff_claim_sec)

        with self._users_lock:
            existing = self._users.get(uid)
            if existing and not rotate:
                raise ValueError(f"成员 {uid} 已存在；如需为其重签一次性邀请码，请点击该成员右侧的「重签邀请码」。")
            existing_tok = str(existing.get("token") or "").strip() if existing else ""
            keep_active_session = bool(existing and existing_tok and not is_iso_expired(existing.get("accessExpiresAt")))
            if keep_active_session and existing is not None:
                # Safe non-disruptive rotation: keep the member's currently bound device working
                # until the new one-time invite is actually redeemed (atomic swap in claim_one_time_invite).
                record = dict(existing)
                record["label"] = clean_label
                record["claimTokenHash"] = claim_hash
                record["claimExpiresAt"] = claim_expires_at
                record["pendingAccessTtlDays"] = norm_access_days
                if norm_access_sec is not None:
                    record["pendingAccessTtlSeconds"] = norm_access_sec
                else:
                    record.pop("pendingAccessTtlSeconds", None)
                record["rotatedAt"] = now
                if nas_config and isinstance(nas_config, dict):
                    record["pendingNasConfig"] = nas_config
                    record["includesNas"] = True
                else:
                    record.pop("pendingNasConfig", None)
            else:
                record = {
                    "userId": uid,
                    "label": clean_label,
                    "token": "",
                    "claimTokenHash": claim_hash,
                    "claimExpiresAt": claim_expires_at,
                    "accessTtlDays": norm_access_days,
                    "accessExpiresAt": None,
                    "includesNas": bool(nas_config),
                    "createdAt": existing["createdAt"] if existing else now,
                    "rotatedAt": now if existing else None,
                }
                if norm_access_sec is not None:
                    record["accessTtlSeconds"] = norm_access_sec
                if nas_config and isinstance(nas_config, dict):
                    record["pendingNasConfig"] = nas_config
            self._users[uid] = record
            self._persist_users_locked()

        return {
            "ok": True,
            "user": self._format_user_public(record),
            "claimToken": claim_token,
            "claimExpiresAt": claim_expires_at,
            "claimTtlMinutes": eff_claim_min,
            "accessTtlDays": norm_access_days,
            "includesNas": bool(nas_config),
            "rotated": bool(existing),
        }

    def claim_one_time_invite(
        self,
        claim_token: str,
        expected_user_id: Optional[str] = None,
        device_id: Optional[str] = None,
        device_name: Optional[str] = None,
        client_ip: Optional[str] = None,
    ) -> Dict[str, Any]:
        raw_tok = str(claim_token or "").strip()
        if not raw_tok:
            raise LookupError("邀请码无效或缺少一次性兑换凭证")
        provided_hash = hashlib.sha256(raw_tok.encode("utf-8")).hexdigest()
        exp_uid = str(expected_user_id or "").strip().lower()
        clean_dev_id = str(device_id or "").strip()[:80] or uuid.uuid4().hex[:16]
        clean_dev_name = str(device_name or "").strip()[:80] or "未命名设备"

        with self._users_lock:
            target: Optional[Dict[str, Any]] = None
            for rec in self._users.values():
                stored_hash = str(rec.get("claimTokenHash") or "")
                if stored_hash and hmac.compare_digest(stored_hash, provided_hash):
                    target = rec
                    break
            if target is None:
                raise LookupError("该邀请码已被使用或已失效，请联系管理员重新签发")
            if exp_uid and str(target.get("userId") or "") != exp_uid:
                raise LookupError("邀请码成员标识不匹配，请联系管理员重新签发")
            if is_iso_expired(target.get("claimExpiresAt")):
                target.pop("claimTokenHash", None)
                target.pop("claimExpiresAt", None)
                target.pop("pendingAccessTtlDays", None)
                target.pop("pendingAccessTtlSeconds", None)
                target.pop("pendingNasConfig", None)
                self._persist_users_locked()
                raise TimeoutError("该邀请码已超过有效期，请联系管理员重新签发")

            device_token = secrets.token_hex(24)
            now = utc_now_iso()
            target["token"] = device_token
            target.pop("claimTokenHash", None)
            target.pop("claimExpiresAt", None)
            target["deviceId"] = clean_dev_id
            target["deviceName"] = clean_dev_name
            target["claimedAt"] = now
            target["lastSeenAt"] = now
            if client_ip:
                target["lastSeenIp"] = str(client_ip)[:64]

            has_pending_access_days = "pendingAccessTtlDays" in target
            pending_access_days = target.pop("pendingAccessTtlDays", None)
            pending_access_sec = target.pop("pendingAccessTtlSeconds", None)
            access_sec = pending_access_sec if pending_access_sec is not None else target.pop("accessTtlSeconds", None)
            if has_pending_access_days:
                target["accessTtlDays"] = pending_access_days
            access_days = target.get("accessTtlDays")
            if access_sec is not None and float(access_sec) > 0:
                target["accessExpiresAt"] = iso_after_seconds(float(access_sec))
            elif access_days is not None and int(access_days) > 0:
                target["accessExpiresAt"] = iso_after_seconds(float(int(access_days) * 86400))
            else:
                target["accessExpiresAt"] = None

            nas_cfg = target.pop("pendingNasConfig", None)
            self._persist_users_locked()

            return {
                "ok": True,
                "userId": str(target["userId"]),
                "label": str(target.get("label") or target["userId"]),
                "token": device_token,
                "deviceId": clean_dev_id,
                "deviceName": clean_dev_name,
                "claimedAt": now,
                "accessExpiresAt": target.get("accessExpiresAt"),
                "nas": nas_cfg,
            }

    def extend_user_access(
        self,
        user_id: str,
        access_ttl_days: Optional[int] = None,
    ) -> Dict[str, Any]:
        uid = str(user_id or "").strip().lower()
        if not uid or uid == "admin":
            raise ValueError("无效的成员 ID")
        with self._users_lock:
            rec = self._users.get(uid)
            if rec is None:
                raise KeyError(f"User not found: {uid}")
            if access_ttl_days is None or int(access_ttl_days) <= 0:
                rec["accessTtlDays"] = None
                rec["accessExpiresAt"] = None
            else:
                days = max(1, min(3650, int(access_ttl_days)))
                rec["accessTtlDays"] = days
                rec["accessExpiresAt"] = iso_after_seconds(float(days * 86400))
            self._persist_users_locked()
            return {"ok": True, "user": self._format_user_public(rec)}

    def revoke_user(self, user_id: str) -> Dict[str, Any]:
        uid = str(user_id or "").strip().lower()
        if not uid or uid == "admin":
            raise ValueError("无效的成员 ID")
        with self._users_lock:
            removed = self._users.pop(uid, None)
            if removed is None:
                raise KeyError(f"User not found: {uid}")
            self._persist_users_locked()
        return {"ok": True, "revokedUserId": uid}

    def _member_workspace_root(self, user_id: str) -> Path:
        root = self.safe_resolve(f"u_{user_id}", must_stay_under=self.workspaces_dir)
        root.mkdir(parents=True, exist_ok=True)
        return root

    def resolve_scoped_subdir(self, subdir: Optional[str], auth: Optional[Dict[str, str]], require_workspaces: bool = False) -> Path:
        identity = auth or ADMIN_IDENTITY
        rel = (subdir or "workspaces/default").replace("\\", "/").strip().lstrip("/")
        if identity.get("role") != "admin":
            uid = str(identity.get("userId") or "")
            if not uid or not USER_ID_RE.match(uid):
                raise PermissionError("Invalid member identity")
            member_root = self._member_workspace_root(uid)
            stripped = rel
            if stripped.startswith("workspaces/"):
                stripped = stripped[len("workspaces/"):]
            elif stripped == "workspaces":
                stripped = ""
            user_prefix = f"u_{uid}/"
            if stripped.startswith(user_prefix):
                stripped = stripped[len(user_prefix):]
            stripped = stripped.strip("/") or "default"
            return self.safe_resolve(stripped, must_stay_under=member_root)

        if require_workspaces:
            if not rel.startswith("workspaces/"):
                rel = f"workspaces/{rel}"
            base = self.safe_resolve(rel)
            try:
                base.relative_to(self.workspaces_dir.resolve())
            except ValueError as exc:
                raise ValueError(f"Push subdir must stay under workspaces/: {subdir}") from exc
            return base
        return self.safe_resolve(rel or "workspaces/default")

    def _assert_job_access(self, meta: Dict[str, Any], auth: Optional[Dict[str, str]]) -> None:
        identity = auth or ADMIN_IDENTITY
        if identity.get("role") == "admin":
            return
        owner = str(meta.get("owner") or "admin")
        if owner != str(identity.get("userId") or ""):
            raise PermissionError("Forbidden: cannot access another user's compute job")

    def get_runtimes(self) -> Dict[str, str]:
        now = time.time()
        if now - self._runtimes_cache[0] > 300:
            self._runtimes_cache = (now, discover_runtimes())
        return dict(self._runtimes_cache[1])

    def safe_resolve(self, rel_path: str, must_stay_under: Optional[Path] = None) -> Path:
        root = (must_stay_under or self.work_root).resolve()
        cleaned = rel_path.replace("\\", "/").lstrip("/")
        target = (root / cleaned).resolve()
        try:
            target.relative_to(root)
        except ValueError as exc:
            raise ValueError(f"Path escapes sandbox root: {rel_path}") from exc
        return target

    def _meta_path(self, job_id: str) -> Path:
        return self.jobs_dir / job_id / "meta.json"

    def _log_path(self, job_id: str) -> Path:
        return self.jobs_dir / job_id / "output.log"

    def _persist_job_locked(self, job: Dict[str, Any]) -> None:
        mp = self._meta_path(job["id"])
        mp.parent.mkdir(parents=True, exist_ok=True)
        tmp = mp.with_suffix(".tmp")
        tmp.write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(mp)

    def _is_pid_alive(self, pid: int) -> bool:
        if pid <= 0:
            return False
        if IS_WINDOWS:
            code, out, _ = run_hidden(["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"], timeout=4.0)
            return code == 0 and f'"{pid}"' in out
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False

    def _exit_code_path(self, job_id: str) -> Path:
        return self.jobs_dir / job_id / "exit.code"

    def _read_exit_code_file(self, job_id: str) -> Optional[int]:
        ep = self._exit_code_path(job_id)
        if not ep.is_file():
            return None
        try:
            return int(ep.read_text(encoding="utf-8").strip())
        except Exception:
            return None

    def _infer_exit_code_from_log(self, job_id: str) -> Optional[int]:
        file_rc = self._read_exit_code_file(job_id)
        if file_rc is not None:
            return file_rc
        lp = self._log_path(job_id)
        if not lp.exists():
            return None
        try:
            size = lp.stat().st_size
            with open(lp, "rb") as fh:
                fh.seek(max(0, size - 2048))
                tail = decode_mixed_bytes(fh.read(2048))
            m = re.search(r"\[EXIT\]\s+code=(-?\d+)", tail)
            if m:
                return int(m.group(1))
        except Exception:
            pass
        return None

    def _reconcile_adopted_jobs(self, force: bool = False) -> None:
        now = time.time()
        if not force and (now - self._last_reconcile_ts) < 3.0:
            return
        self._last_reconcile_ts = now
        with self._jobs_lock:
            adopted = [
                (jid, int(meta.get("pid") or 0))
                for jid, meta in self._jobs.items()
                if meta.get("status") == "running"
                and jid not in self._procs
                and self._nas_transfers.get(jid, {}).get("status") != "running"
            ]
        for jid, pid in adopted:
            if self._is_pid_alive(pid):
                continue
            inferred_rc = self._infer_exit_code_from_log(jid)
            with self._jobs_lock:
                cur = self._jobs.get(jid)
                if (
                    cur
                    and cur.get("status") == "running"
                    and jid not in self._procs
                    and self._nas_transfers.get(jid, {}).get("status") != "running"
                ):
                    # Never silently mark an exited job with an exit-wrapper and no verified exit code as
                    # completed (0): if neither exit.code nor [EXIT] footer exists, the process died unexpectedly.
                    # Legacy pre-1.7.7 adopted jobs (hasExitWrapper=False) had no wrapper across hot-upgrade.
                    known_rc = inferred_rc if inferred_rc is not None else cur.get("exitCode")
                    if known_rc is None:
                        if cur.get("hasExitWrapper"):
                            cur["exitCode"] = -1
                            cur["status"] = "failed"
                        else:
                            cur["exitCode"] = 0
                            cur["status"] = "completed"
                    else:
                        cur["exitCode"] = int(known_rc)
                        cur["status"] = "completed" if int(known_rc) == 0 else "failed"
                    cur["finishedAt"] = cur.get("finishedAt") or utc_now_iso()
                    self._persist_job_locked(cur)

    def _load_persisted_jobs(self) -> None:
        if not self.jobs_dir.exists():
            return
        adopted_any = False
        for entry in self.jobs_dir.iterdir():
            mp = entry / "meta.json"
            if not mp.is_file():
                continue
            try:
                meta = json.loads(mp.read_text(encoding="utf-8"))
                if meta.get("status") == "running":
                    pid = int(meta.get("pid") or 0)
                    if not self._is_pid_alive(pid):
                        inferred_rc = self._infer_exit_code_from_log(meta["id"])
                        known_rc = inferred_rc if inferred_rc is not None else meta.get("exitCode")
                        if known_rc is None:
                            if meta.get("hasExitWrapper"):
                                meta["exitCode"] = -1
                                meta["status"] = "failed"
                            else:
                                meta["exitCode"] = 0
                                meta["status"] = "completed"
                        else:
                            meta["exitCode"] = int(known_rc)
                            meta["status"] = "completed" if int(known_rc) == 0 else "failed"
                        meta["finishedAt"] = meta.get("finishedAt") or utc_now_iso()
                        self._persist_job_locked(meta)
                    else:
                        adopted_any = True
                self._jobs[meta["id"]] = meta
            except Exception:
                continue
        if adopted_any:
            def adopted_watcher() -> None:
                while True:
                    time.sleep(5.0)
                    self._reconcile_adopted_jobs(force=True)
                    with self._jobs_lock:
                        still_adopted = any(
                            m.get("status") == "running" and jid not in self._procs
                            for jid, m in self._jobs.items()
                        )
                    if not still_adopted:
                        return
            threading.Thread(target=adopted_watcher, daemon=True).start()

    def list_jobs(self, auth: Optional[Dict[str, str]] = None) -> List[Dict[str, Any]]:
        self._reconcile_adopted_jobs()
        identity = auth or ADMIN_IDENTITY
        is_admin = identity.get("role") == "admin"
        uid = str(identity.get("userId") or "admin")
        with self._jobs_lock:
            items = [
                dict(m)
                for m in self._jobs.values()
                if is_admin or str(m.get("owner") or "admin") == uid
            ]
        items.sort(key=lambda x: x.get("startedAt", ""), reverse=True)
        return items[:50]

    def active_jobs_count(self, owner: Optional[str] = None) -> int:
        self._reconcile_adopted_jobs()
        with self._jobs_lock:
            if owner is None:
                return sum(1 for j in self._jobs.values() if j.get("status") == "running")
            return sum(
                1
                for j in self._jobs.values()
                if j.get("status") == "running" and str(j.get("owner") or "admin") == owner
            )

    def get_metrics(self, auth: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        identity = auth or ADMIN_IDENTITY
        used_mb, total_mb = get_memory_mb()
        usage = shutil.disk_usage(self.work_root)
        uid = str(identity.get("userId") or "admin")
        role = str(identity.get("role") or "admin")
        cpu_pct, cpu_per_core = self.cpu_sampler.sample()
        cpu_model, cpu_speed_ghz = get_cpu_hardware_info()
        payload: Dict[str, Any] = {
            "online": True,
            "agentVersion": AGENT_VERSION,
            "role": role,
            "userId": uid,
            "hostname": socket.gethostname(),
            "platform": f"{platform.system()} {platform.release()} ({platform.machine()})",
            "cpuCores": os.cpu_count() or 0,
            "cpuPercent": cpu_pct,
            "memoryUsedMB": used_mb,
            "memoryTotalMB": total_mb,
            "diskFreeGB": round(usage.free / (1024 ** 3), 1),
            "diskTotalGB": round(usage.total / (1024 ** 3), 1),
            "workRoot": str(self.work_root if role == "admin" else self._member_workspace_root(uid)),
            "gpus": query_nvidia_gpus(),
            "runtimes": self.get_runtimes(),
            "activeJobsCount": self.active_jobs_count(),
            "myActiveJobsCount": self.active_jobs_count(owner=uid),
            "checkedAt": utc_now_iso(),
        }
        if cpu_model:
            payload["cpuModel"] = cpu_model
        if cpu_speed_ghz is not None:
            payload["cpuSpeedGHz"] = cpu_speed_ghz
        if cpu_per_core:
            payload["cpuPerCorePercent"] = cpu_per_core
        uptime = get_uptime_seconds()
        if uptime is not None:
            payload["uptimeSeconds"] = uptime
        return payload

    def start_job(
        self,
        kind: str,
        command: str,
        label: Optional[str] = None,
        subdir: Optional[str] = None,
        extra_env: Optional[Dict[str, str]] = None,
        auth: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        identity = auth or ADMIN_IDENTITY
        cmd_text = (command or "").strip()
        if not cmd_text:
            raise ValueError("command is required")
        norm_kind = kind if kind in ("matlab", "python", "shell") else "shell"
        cwd_path = self.resolve_scoped_subdir(subdir, identity)
        cwd_path.mkdir(parents=True, exist_ok=True)

        job_id = uuid.uuid4().hex[:12]
        job_dir = self.jobs_dir / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        log_path = self._log_path(job_id)

        argv: List[str]
        if norm_kind == "matlab":
            matlab_bin = find_matlab_binary()
            if not matlab_bin:
                raise RuntimeError("未在此算力机上找到 matlab 可执行文件")
            argv = [matlab_bin, "-batch", cmd_text]
        elif norm_kind == "python":
            if cmd_text.endswith(".py") or ".py " in cmd_text:
                parts = shlex.split(cmd_text, posix=not IS_WINDOWS)
                if parts and parts[0].lower() in ("python", "python3", "py", "python.exe"):
                    parts = parts[1:]
                argv = [sys.executable, "-u", *parts]
            else:
                argv = [sys.executable, "-u", "-c", cmd_text]
        else:
            if IS_WINDOWS:
                ps_script = (
                    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
                    "$OutputEncoding = [System.Text.Encoding]::UTF8; "
                    + cmd_text
                )
                argv = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script]
            else:
                argv = ["/bin/bash", "-lc", cmd_text]

        env = os.environ.copy()
        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        env["THETEAM_WORK_ROOT"] = str(self.work_root)
        env["THETEAM_DATASETS_DIR"] = str(self.datasets_dir)
        env["THETEAM_JOB_ID"] = job_id
        env["THETEAM_AGENT_PID"] = str(os.getpid())
        env["THETEAM_USER_ID"] = str(identity.get("userId") or "admin")
        if extra_env:
            for k, v in extra_env.items():
                if isinstance(k, str) and isinstance(v, str):
                    env[k] = v

        log_fh = open(log_path, "wb")
        header = (
            f"[The Team Compute Agent] Job {job_id} ({norm_kind})\n"
            f"[CWD] {cwd_path}\n"
            f"[CMD] {cmd_text}\n"
            f"[START] {utc_now_iso()}\n"
            + ("-" * 60)
            + "\n"
        )
        log_fh.write(header.encode("utf-8"))
        log_fh.flush()

        popen_kwargs: Dict[str, Any] = {
            "cwd": str(cwd_path),
            "env": env,
            "stdout": log_fh,
            "stderr": subprocess.STDOUT,
            "stdin": subprocess.DEVNULL,
        }
        if IS_WINDOWS:
            popen_kwargs["creationflags"] = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
        else:
            popen_kwargs["start_new_session"] = True

        exit_code_path = self._exit_code_path(job_id)
        wrapper_code = (
            "import pathlib, subprocess, sys; "
            "ep = pathlib.Path(sys.argv[1]); "
            "rc = subprocess.call(sys.argv[2:]); "
            "ep.write_text(str(rc), encoding='utf-8'); "
            "sys.exit(rc)"
        )
        wrapped_argv = [sys.executable, "-u", "-c", wrapper_code, str(exit_code_path), *argv]

        try:
            proc = subprocess.Popen(wrapped_argv, **popen_kwargs)
        except Exception:
            log_fh.close()
            raise

        meta: Dict[str, Any] = {
            "id": job_id,
            "label": (label or cmd_text.splitlines()[0])[:80],
            "kind": norm_kind,
            "command": cmd_text,
            "cwd": str(cwd_path),
            "owner": str(identity.get("userId") or "admin"),
            "ownerLabel": str(identity.get("label") or identity.get("userId") or "admin"),
            "status": "running",
            "pid": proc.pid,
            "exitCode": None,
            "hasExitWrapper": True,
            "startedAt": utc_now_iso(),
            "finishedAt": None,
        }

        with self._jobs_lock:
            self._jobs[job_id] = meta
            self._procs[job_id] = proc
            self._persist_job_locked(meta)

        def waiter() -> None:
            rc = proc.wait()
            try:
                self._exit_code_path(job_id).write_text(str(rc), encoding="utf-8")
            except Exception:
                pass
            try:
                footer = f"\n" + ("-" * 60) + f"\n[EXIT] code={rc} at {utc_now_iso()}\n"
                log_fh.write(footer.encode("utf-8"))
                log_fh.flush()
            except Exception:
                pass
            finally:
                try:
                    log_fh.close()
                except Exception:
                    pass
            with self._jobs_lock:
                cur = self._jobs.get(job_id)
                self._procs.pop(job_id, None)
                if cur:
                    cur["exitCode"] = rc
                    if cur.get("status") != "killed":
                        cur["status"] = "completed" if rc == 0 else "failed"
                    cur["finishedAt"] = utc_now_iso()
                    self._persist_job_locked(cur)

        threading.Thread(target=waiter, daemon=True).start()
        return dict(meta)

    def read_job_logs(
        self,
        job_id: str,
        offset: int = 0,
        limit: int = 65536,
        tail: bool = False,
        auth: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        self._reconcile_adopted_jobs()
        with self._jobs_lock:
            meta = self._jobs.get(job_id)
            if not meta:
                raise KeyError(f"Job not found: {job_id}")
            self._assert_job_access(meta, auth)
            meta_copy = dict(meta)

        lp = self._log_path(job_id)
        if not lp.exists():
            return {"job": meta_copy, "offset": 0, "nextOffset": 0, "content": ""}

        file_size = lp.stat().st_size
        safe_limit = max(1024, min(limit, 262144))
        if tail or offset < 0:
            safe_offset = max(0, file_size - safe_limit)
            with open(lp, "rb") as fh:
                fh.seek(safe_offset)
                chunk = fh.read(safe_limit)
            if safe_offset > 0 and chunk:
                first_nl = chunk.find(b"\n")
                if 0 <= first_nl < len(chunk) // 2:
                    safe_offset += first_nl + 1
                    chunk = chunk[first_nl + 1 :]
            return {
                "job": meta_copy,
                "offset": safe_offset,
                "nextOffset": safe_offset + len(chunk),
                "content": decode_mixed_bytes(chunk),
                "truncated": False,
            }

        safe_offset = max(0, min(offset, file_size))
        with open(lp, "rb") as fh:
            fh.seek(safe_offset)
            chunk = fh.read(safe_limit)
        truncated = (safe_offset + len(chunk)) < file_size
        # When more bytes remain, align chunk end to a newline boundary if possible so we never
        # split a multi-byte UTF-8 or GB18030 Chinese character across incremental log polls.
        if truncated and chunk:
            last_nl = chunk.rfind(b"\n")
            if last_nl >= len(chunk) // 2:
                chunk = chunk[: last_nl + 1]
        return {
            "job": meta_copy,
            "offset": safe_offset,
            "nextOffset": safe_offset + len(chunk),
            "content": decode_mixed_bytes(chunk),
            "truncated": (safe_offset + len(chunk)) < file_size,
        }

    def kill_job(self, job_id: str, auth: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        with self._jobs_lock:
            meta = self._jobs.get(job_id)
            if not meta:
                raise KeyError(f"Job not found: {job_id}")
            self._assert_job_access(meta, auth)
            pid = int(meta.get("pid") or 0)
            proc = self._procs.get(job_id)
            nas_cancel = self._nas_transfer_cancels.get(job_id)
            nas_proc = self._nas_transfer_procs.get(job_id)
            meta["status"] = "killed"
            meta["finishedAt"] = utc_now_iso()
            self._persist_job_locked(meta)
            meta_copy = dict(meta)

        if nas_cancel is not None:
            nas_cancel.set()
        if nas_proc is not None and nas_proc.poll() is None:
            try:
                if IS_WINDOWS:
                    run_hidden(["taskkill", "/PID", str(nas_proc.pid), "/T", "/F"], timeout=6.0)
                else:
                    nas_proc.terminate()
            except Exception:
                pass
        if pid > 0:
            if IS_WINDOWS:
                run_hidden(["taskkill", "/PID", str(pid), "/T", "/F"], timeout=8.0)
            else:
                try:
                    os.killpg(pid, signal.SIGTERM)
                    time.sleep(0.5)
                    os.killpg(pid, signal.SIGKILL)
                except OSError:
                    pass
        elif proc and proc.poll() is None:
            proc.terminate()
        return meta_copy

    def _remove_job_dir(self, job_id: str) -> None:
        if not job_id or "/" in job_id or "\\" in job_id or job_id in (".", ".."):
            return
        try:
            target = self.safe_resolve(job_id, must_stay_under=self.jobs_dir)
            if target.exists() and target != self.jobs_dir.resolve():
                shutil.rmtree(target, ignore_errors=True)
        except Exception:
            pass

    def delete_job(self, job_id: str, auth: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        clean_id = str(job_id or "").strip()
        if not clean_id or "/" in clean_id or "\\" in clean_id or clean_id in (".", ".."):
            raise ValueError(f"Invalid job id: {job_id}")
        self._reconcile_adopted_jobs(force=True)
        with self._jobs_lock:
            meta = self._jobs.get(clean_id)
            if not meta:
                raise KeyError(f"Job not found: {clean_id}")
            self._assert_job_access(meta, auth)
            if meta.get("status") == "running":
                raise ValueError("运行中的任务不能直接删除，请先终止任务后再删除。")
            self._jobs.pop(clean_id, None)
            self._procs.pop(clean_id, None)
        self._remove_job_dir(clean_id)
        return {"ok": True, "deletedJobId": clean_id}

    def cleanup_jobs(
        self,
        statuses: Optional[List[str]] = None,
        job_ids: Optional[List[str]] = None,
        owner_scope: Optional[str] = None,
        auth: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        self._reconcile_adopted_jobs(force=True)
        identity = auth or ADMIN_IDENTITY
        is_admin = identity.get("role") == "admin"
        uid = str(identity.get("userId") or "admin")
        allowed_statuses = {"failed", "killed", "completed"}
        target_statuses = (
            {str(s).strip().lower() for s in statuses if str(s).strip().lower() in allowed_statuses}
            if statuses
            else set()
        )
        target_ids = {str(j).strip() for j in job_ids if str(j).strip()} if job_ids else set()
        if not target_statuses and not target_ids:
            target_statuses = {"failed", "killed"}

        scope = str(owner_scope or "").strip()
        deleted: List[str] = []
        with self._jobs_lock:
            for jid, meta in list(self._jobs.items()):
                job_owner = str(meta.get("owner") or "admin")
                if not is_admin:
                    if job_owner != uid:
                        continue
                elif scope == "mine":
                    if job_owner != uid:
                        continue
                elif scope and scope != "all":
                    if job_owner != scope:
                        continue
                status = str(meta.get("status") or "").lower()
                if status == "running":
                    continue
                if (target_ids and jid in target_ids) or (target_statuses and status in target_statuses):
                    self._jobs.pop(jid, None)
                    self._procs.pop(jid, None)
                    deleted.append(jid)

        for jid in deleted:
            self._remove_job_dir(jid)
        return {"ok": True, "deletedIds": deleted, "deletedCount": len(deleted)}

    def manifest(self, subdir: str, auth: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        base = self.resolve_scoped_subdir(subdir, auth)
        files: Dict[str, Dict[str, Any]] = {}
        if base.exists():
            for p in base.rglob("*"):
                if not p.is_file():
                    continue
                rel = p.relative_to(base).as_posix()
                st = p.stat()
                if st.st_size > 20 * 1024 * 1024:
                    files[rel] = {"size": st.st_size, "mtime": int(st.st_mtime), "sha256": None}
                    continue
                h = hashlib.sha256()
                with open(p, "rb") as fh:
                    for block in iter(lambda: fh.read(65536), b""):
                        h.update(block)
                files[rel] = {"size": st.st_size, "mtime": int(st.st_mtime), "sha256": h.hexdigest()}
        return {"subdir": subdir, "root": str(base), "files": files}

    def push_files(self, subdir: str, files: List[Dict[str, Any]], auth: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        base = self.resolve_scoped_subdir(subdir, auth, require_workspaces=True)
        base.mkdir(parents=True, exist_ok=True)
        written: List[str] = []
        total_bytes = 0
        for item in files:
            rel = str(item.get("path") or "").strip()
            b64 = str(item.get("contentBase64") or "")
            if not rel:
                continue
            target = self.safe_resolve(rel, must_stay_under=base)
            target.parent.mkdir(parents=True, exist_ok=True)
            raw = base64.b64decode(b64)
            target.write_bytes(raw)
            written.append(rel)
            total_bytes += len(raw)
        return {"ok": True, "writtenCount": len(written), "totalBytes": total_bytes, "files": written}

    def upgrade_self(self, source_b64: str, expected_sha256: str) -> Dict[str, Any]:
        if not source_b64:
            raise ValueError("sourceBase64 is required")
        raw_bytes = base64.b64decode(source_b64.encode("ascii"))
        actual_sha = hashlib.sha256(raw_bytes).hexdigest().lower()
        if expected_sha256 and actual_sha != expected_sha256.strip().lower():
            raise ValueError(f"SHA-256 mismatch: expected {expected_sha256}, got {actual_sha}")
        src_text = raw_bytes.decode("utf-8")
        # Syntax-verify before touching the live script
        compile(src_text, "compute-agent.py", "exec")
        m = re.search(r'^AGENT_VERSION\s*=\s*"([^"]+)"', src_text, re.M)
        target_version = m.group(1) if m else "unknown"

        script_path = Path(__file__).resolve()
        tmp_path = script_path.with_suffix(".py.new")
        tmp_path.write_bytes(raw_bytes)
        os.replace(tmp_path, script_path)

        server_ref = self._server
        restart_argv = [sys.executable, "-u", str(script_path), *sys.argv[1:]]
        log_path = script_path.parent / "agent-service.log"

        def do_hot_restart() -> None:
            time.sleep(0.35)
            try:
                if server_ref is not None:
                    server_ref.shutdown()
                    server_ref.server_close()
            except Exception:
                pass
            time.sleep(0.25)
            try:
                log_fh = open(log_path, "ab")
            except Exception:
                log_fh = None
            popen_kwargs: Dict[str, Any] = {
                "cwd": str(script_path.parent),
                "stdin": subprocess.DEVNULL,
                "stdout": log_fh if log_fh is not None else subprocess.DEVNULL,
                "stderr": subprocess.STDOUT,
            }
            if IS_WINDOWS:
                popen_kwargs["creationflags"] = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
            else:
                popen_kwargs["start_new_session"] = True
                popen_kwargs["close_fds"] = True
            try:
                subprocess.Popen(restart_argv, **popen_kwargs)
            finally:
                if log_fh is not None:
                    try:
                        log_fh.close()
                    except Exception:
                        pass
                os._exit(0)

        threading.Thread(target=do_hot_restart, daemon=False).start()
        return {
            "ok": True,
            "previousVersion": AGENT_VERSION,
            "targetVersion": target_version,
            "restarting": True,
        }

    def pull_files(
        self,
        subdir: str,
        paths: List[str],
        max_bytes_per_file: int = 25 * 1024 * 1024,
        auth: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        base = self.resolve_scoped_subdir(subdir, auth)
        results: List[Dict[str, Any]] = []
        for rel in paths:
            clean = str(rel or "").strip()
            if not clean:
                continue
            target = self.safe_resolve(clean, must_stay_under=base)
            if not target.is_file():
                results.append({"path": clean, "ok": False, "error": "not_found"})
                continue
            size = target.stat().st_size
            if size > max_bytes_per_file:
                results.append({"path": clean, "ok": False, "size": size, "error": "too_large"})
                continue
            raw = target.read_bytes()
            results.append(
                {
                    "path": clean,
                    "ok": True,
                    "size": size,
                    "contentBase64": base64.b64encode(raw).decode("ascii"),
                }
            )
        return {"ok": True, "files": results}

    # ---- Direct SFTP Transfer to Shared NAS (datatransfer) ----

    @staticmethod
    def _find_sftp_bin() -> str:
        if IS_WINDOWS:
            win_sftp = Path(os.environ.get("WINDIR", r"C:\Windows")) / "System32" / "OpenSSH" / "sftp.exe"
            if win_sftp.is_file():
                return str(win_sftp)
        found = shutil.which("sftp.exe" if IS_WINDOWS else "sftp")
        if found:
            return found
        raise RuntimeError("未找到系统自带的 sftp 客户端（请确认已启用 OpenSSH Client）")

    @staticmethod
    def _sanitize_nas_path(raw_path: str, allow_root: bool = False) -> str:
        text = str(raw_path or "").strip().replace("\\", "/")
        if not text:
            text = "/"
        if not text.startswith("/"):
            text = "/" + text
        if any(ch in text for ch in ("\r", "\n", '"', "'", "\x00")):
            raise ValueError(f"非法的 NAS 路径字符: {raw_path}")
        parts = [p for p in text.split("/") if p]
        if any(p in (".", "..") for p in parts):
            raise ValueError(f"禁止目录穿越的 NAS 路径: {raw_path}")
        norm = "/" + "/".join(parts)
        if allow_root and norm == "/":
            return "/"
        allowed_roots = ("/_inbox", "/projects", "/_staging")
        if not any(norm == root or norm.startswith(root + "/") for root in allowed_roots):
            raise ValueError(f"NAS 路径必须位于 /_inbox、/projects 或 /_staging 下：{norm}")
        return norm

    @staticmethod
    def _sftp_quote(val: str) -> str:
        clean = str(val).replace('"', "")
        return f'"{clean}"'

    @staticmethod
    def _probe_tcp_reachable(host: str, port: int, timeout: float = 1.5) -> bool:
        try:
            sock = socket.create_connection((host, port), timeout=timeout)
            try:
                sock.close()
            except Exception:
                pass
            return True
        except Exception:
            return False

    def _resolve_nas_host(
        self,
        nas_cfg: Dict[str, Any],
        force_fresh: bool = False,
    ) -> Tuple[str, bool]:
        primary = str(nas_cfg.get("host") or "").strip()
        fallback = str(nas_cfg.get("fallbackHost") or "").strip()
        port = int(nas_cfg.get("port") or 2222)
        if not primary or not re.match(r"^[A-Za-z0-9._-]+$", primary):
            raise ValueError(f"无效的 NAS 主机地址: {primary}")
        if fallback and not re.match(r"^[A-Za-z0-9._-]+$", fallback):
            raise ValueError(f"无效的 NAS 备用主机地址: {fallback}")
        if not fallback or fallback == primary:
            return primary, False

        cache_key = (primary, fallback, port)
        now = time.monotonic()
        if not force_fresh:
            cached = self._nas_host_cache.get(cache_key)
            if cached and cached[2] > now:
                return cached[0], cached[1]

        if self._probe_tcp_reachable(primary, port, timeout=1.5):
            self._nas_host_cache[cache_key] = (primary, False, now + 60.0)
            return primary, False
        if self._probe_tcp_reachable(fallback, port, timeout=6.0):
            self._nas_host_cache[cache_key] = (fallback, True, now + 60.0)
            return fallback, True
        return primary, False

    def _run_sftp_batch(
        self,
        nas_cfg: Dict[str, Any],
        batch_lines: List[str],
        timeout: float = 300.0,
        cancel_event: Optional[threading.Event] = None,
        job_id: Optional[str] = None,
        resolved_host: Optional[str] = None,
    ) -> Tuple[int, str, str]:
        if resolved_host:
            host = str(resolved_host).strip()
        else:
            host, _used_fb = self._resolve_nas_host(nas_cfg, force_fresh=False)
        port = int(nas_cfg.get("port") or 2222)
        username = str(nas_cfg.get("username") or "datatransfer").strip()
        auth_method = str(nas_cfg.get("authMethod") or "key").strip().lower()
        private_key_pem = str(nas_cfg.get("privateKeyPem") or "")
        password = str(nas_cfg.get("password") or "")

        if not host or not re.match(r"^[A-Za-z0-9._-]+$", host):
            raise ValueError(f"无效的 NAS 主机地址: {host}")
        if not username or not re.match(r"^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$", username):
            raise ValueError(f"无效的 NAS 用户名: {username}")

        sftp_bin = self._find_sftp_bin()
        tmp_dir = Path(tempfile.mkdtemp(prefix="theteam-nas-"))
        try:
            batch_file = tmp_dir / "batch.txt"
            batch_file.write_text("\n".join(batch_lines) + "\n", encoding="utf-8")

            env = dict(os.environ)
            args: List[str] = [
                sftp_bin,
                "-B",
                "262144",
                "-R",
                "64",
                "-P",
                str(port),
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-o",
                "ConnectTimeout=15",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=4",
            ]

            if auth_method == "key" and private_key_pem.strip():
                key_file = tmp_dir / "id_nas_ed25519"
                key_text = private_key_pem.replace("\r\n", "\n").strip() + "\n"
                key_file.write_bytes(key_text.encode("utf-8"))
                if IS_WINDOWS:
                    owner_principal = ""
                    try:
                        w_rc, w_out, _w_err = run_hidden(["whoami", "/user", "/fo", "csv", "/nh"], timeout=4.0)
                        if w_rc == 0 and w_out:
                            # Output format: "nt authority\system","S-1-5-18"
                            parts = [p.strip().strip('"') for p in w_out.strip().split(",")]
                            if len(parts) >= 2 and parts[-1].startswith("S-1-"):
                                owner_principal = f"*{parts[-1]}"
                    except Exception:
                        pass
                    if not owner_principal:
                        uname = os.environ.get("USERNAME", "")
                        owner_principal = "*S-1-5-18" if uname.endswith("$") or not uname else uname
                    run_hidden(
                        ["icacls", str(key_file), "/inheritance:r", "/grant:r", f"{owner_principal}:(R,W)"],
                        timeout=6.0,
                    )
                else:
                    os.chmod(key_file, 0o600)
                args.extend(["-i", str(key_file), "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes"])
            elif password:
                ask_py = tmp_dir / "askpass.py"
                ask_py.write_text(
                    "import os, sys\nsys.stdout.write(os.environ.get('THETEAM_NAS_SFTP_PASS', ''))\n",
                    encoding="utf-8",
                )
                if IS_WINDOWS:
                    ask_cmd = tmp_dir / "askpass.cmd"
                    ask_cmd.write_text(f'@echo off\r\n"{sys.executable}" "{ask_py}"\r\n', encoding="utf-8")
                    askpass_bin = str(ask_cmd)
                else:
                    ask_sh = tmp_dir / "askpass.sh"
                    ask_sh.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{ask_py}"\n', encoding="utf-8")
                    os.chmod(ask_sh, 0o700)
                    askpass_bin = str(ask_sh)
                env["SSH_ASKPASS"] = askpass_bin
                env["SSH_ASKPASS_REQUIRE"] = "force"
                env["DISPLAY"] = "theteam:0"
                env["THETEAM_NAS_SFTP_PASS"] = password
                args.extend([
                    "-o",
                    "BatchMode=no",
                    "-o",
                    "PubkeyAuthentication=no",
                    "-o",
                    "PreferredAuthentications=password,keyboard-interactive",
                ])
            else:
                raise ValueError("缺少 NAS SFTP 认证凭据（私钥或密码）")

            args.extend(["-b", str(batch_file), f"{username}@{host}"])
            kwargs: Dict[str, Any] = {
                "stdout": subprocess.PIPE,
                "stderr": subprocess.PIPE,
                "env": env,
            }
            if IS_WINDOWS:
                kwargs["creationflags"] = CREATE_NO_WINDOW
            proc = subprocess.Popen(args, **kwargs)
            if job_id:
                with self._jobs_lock:
                    self._nas_transfer_procs[job_id] = proc
            out_chunks: List[bytes] = []
            err_chunks: List[bytes] = []

            def _drain(stream: Any, bucket: List[bytes]) -> None:
                try:
                    while True:
                        blk = stream.read(65536)
                        if not blk:
                            break
                        bucket.append(blk)
                except Exception:
                    pass

            t_out = threading.Thread(target=_drain, args=(proc.stdout, out_chunks), daemon=True)
            t_err = threading.Thread(target=_drain, args=(proc.stderr, err_chunks), daemon=True)
            t_out.start()
            t_err.start()

            deadline = time.monotonic() + max(5.0, float(timeout))
            cancelled = False
            timed_out = False
            try:
                while proc.poll() is None:
                    if cancel_event is not None and cancel_event.is_set():
                        cancelled = True
                        break
                    if time.monotonic() > deadline:
                        timed_out = True
                        break
                    time.sleep(0.25)
                if cancelled or timed_out:
                    try:
                        if IS_WINDOWS:
                            run_hidden(["taskkill", "/PID", str(proc.pid), "/T", "/F"], timeout=6.0)
                        else:
                            proc.terminate()
                            proc.wait(timeout=3.0)
                    except Exception:
                        try:
                            proc.kill()
                        except Exception:
                            pass
                proc.wait(timeout=5.0)
            finally:
                if job_id:
                    with self._jobs_lock:
                        if self._nas_transfer_procs.get(job_id) is proc:
                            self._nas_transfer_procs.pop(job_id, None)
                t_out.join(timeout=2.0)
                t_err.join(timeout=2.0)

            stdout_text = decode_mixed_bytes(b"".join(out_chunks))
            stderr_text = decode_mixed_bytes(b"".join(err_chunks))
            if cancelled:
                return 137, stdout_text, (stderr_text + "\nNAS transfer cancelled by user").strip()
            if timed_out:
                return 124, stdout_text, (stderr_text + f"\nSFTP transfer timed out after {int(timeout)}s").strip()
            return int(proc.returncode or 0), stdout_text, stderr_text
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    @staticmethod
    def _parse_sftp_ls_sizes(raw_output: str) -> Dict[str, int]:
        sizes: Dict[str, int] = {}
        for line in raw_output.splitlines():
            s = line.strip()
            if not s or s.startswith("sftp>") or s.startswith("total "):
                continue
            # Supports both POSIX (`-rw-r--r-- 1 user group 1234 ...`) and Windows OpenSSH (`-rw-****** ? 1026 100 1234 ...`)
            m = re.match(r"^([-l])[rwxstST@*-]{9}\s+\S+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$", s)
            if not m:
                continue
            size_val = int(m.group(2))
            name = m.group(3).strip()
            if name and name not in (".", "..") and not name.endswith(".part"):
                leaf = name.rsplit("/", 1)[-1]
                sizes[leaf] = size_val
                if name.startswith("/"):
                    sizes[name] = size_val
        return sizes

    @staticmethod
    def _per_file_sftp_timeout(size_bytes: int) -> float:
        # Generous per-file timeout: >= 10 min, scaling with file size (256 KB/s floor -> ~11h for 10 GB)
        return max(600.0, float(size_bytes) / (256.0 * 1024.0) + 300.0)

    def _probe_nas_existing_sizes(
        self,
        nas_cfg: Dict[str, Any],
        remote_dirs: List[str],
        cancel_event: Optional[threading.Event] = None,
        job_id: Optional[str] = None,
    ) -> Dict[str, int]:
        existing: Dict[str, int] = {}
        unique_dirs = list(dict.fromkeys(d for d in remote_dirs if d))
        if not unique_dirs:
            return existing
        # Probe each directory with a marker echo or individual ls so we can attribute paths cleanly
        for rdir in unique_dirs[:80]:
            if cancel_event is not None and cancel_event.is_set():
                break
            code, out, _err = self._run_sftp_batch(
                nas_cfg,
                [f"-ls -l {self._sftp_quote(rdir)}"],
                timeout=30.0,
                cancel_event=cancel_event,
                job_id=job_id,
            )
            if code != 0 and not out:
                continue
            parsed = self._parse_sftp_ls_sizes(out)
            for name_or_path, sz in parsed.items():
                if name_or_path.startswith("/"):
                    existing[name_or_path] = sz
                else:
                    existing[f"{rdir.rstrip('/')}/{name_or_path}"] = sz
        return existing

    def nas_test(self, nas_cfg: Dict[str, Any]) -> Dict[str, Any]:
        tmp_dir = Path(tempfile.mkdtemp(prefix="theteam-nas-bench-"))
        try:
            effective_host, used_fallback = self._resolve_nas_host(nas_cfg, force_fresh=True)
            # Use 32 MiB on LAN (amortizes ~400ms SSH handshake so Gigabit throughput is accurate);
            # 2 MiB on WAN/Tailscale fallback for fast, reliable probing.
            blob_size = (2 if used_fallback else 32) * 1024 * 1024
            blob_file = tmp_dir / "probe.bin"
            blob_file.write_bytes(os.urandom(blob_size))
            probe_name = f".tt_probe_{uuid.uuid4().hex[:10]}"
            part_remote = f"/_staging/{probe_name}.part"
            final_remote = f"/_staging/{probe_name}.bin"
            batch = [
                "ls -1 /",
                f"put {self._sftp_quote(str(blob_file))} {self._sftp_quote(part_remote)}",
                f"rename {self._sftp_quote(part_remote)} {self._sftp_quote(final_remote)}",
                f"-rm {self._sftp_quote(final_remote)}",
            ]
            t0 = time.monotonic()
            code, out, err = self._run_sftp_batch(
                nas_cfg,
                batch,
                timeout=60.0 if used_fallback else 45.0,
                resolved_host=effective_host,
            )
            elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))
            if code != 0:
                msg = (err or out or f"sftp exit {code}").strip().splitlines()[-3:]
                return {
                    "ok": False,
                    "resolvedHost": effective_host,
                    "usedFallback": used_fallback,
                    "latencyMs": elapsed_ms,
                    "detail": " | ".join(msg),
                    "checkedAt": utc_now_iso(),
                }
            dirs: List[str] = []
            for line in out.splitlines():
                s = line.strip().lstrip("/")
                if s in ("_inbox", "projects", "_staging") and s not in dirs:
                    dirs.append(s)
            upload_mbps = round((blob_size / (1024 * 1024)) / max(0.05, elapsed_ms / 1000.0), 2)
            route_tag = f"备用地址 {effective_host}" if used_fallback else f"局域网 {effective_host}"
            return {
                "ok": True,
                "resolvedHost": effective_host,
                "usedFallback": used_fallback,
                "latencyMs": elapsed_ms,
                "uploadMBps": upload_mbps,
                "directories": dirs,
                "detail": f"直连 NAS SFTP 正常（{route_tag} · 实测 {upload_mbps} MB/s，目录：{', '.join(dirs) or '已验证'}）",
                "checkedAt": utc_now_iso(),
            }
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    @staticmethod
    def _build_mkdir_lines(remote_dir: str) -> List[str]:
        parts = [p for p in remote_dir.split("/") if p]
        lines: List[str] = []
        cur = ""
        for idx, p in enumerate(parts):
            cur = f"{cur}/{p}"
            if idx == 0:
                # Top-level chroot subdirs (_inbox, projects, _staging) already exist
                continue
            lines.append(f'-mkdir "{cur}"')
        return lines

    def nas_push(
        self,
        nas_cfg: Dict[str, Any],
        payload: Dict[str, Any],
        auth: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        remote_dir = self._sanitize_nas_path(str(payload.get("remoteDir") or ""), allow_root=False)
        min_mb = float(payload.get("minFileSizeMb") or 0)
        min_bytes = int(max(0.0, min_mb) * 1024 * 1024)
        job_id = str(payload.get("jobId") or "").strip()
        req_paths = payload.get("paths") if isinstance(payload.get("paths"), list) else []
        subdir = str(payload.get("subdir") or "").strip()

        job_meta: Optional[Dict[str, Any]] = None
        job_log_path: Optional[Path] = None
        base_dir: Optional[Path] = None

        if job_id:
            with self._jobs_lock:
                meta = self._jobs.get(job_id)
                if not meta:
                    raise KeyError(f"Job not found: {job_id}")
                self._assert_job_access(meta, auth)
                job_meta = dict(meta)
            cwd_str = str(job_meta.get("cwd") or "")
            if cwd_str:
                base_dir = self.safe_resolve(cwd_str)
            lp = self.jobs_dir / job_id / "output.log"
            if lp.is_file():
                job_log_path = lp

        if base_dir is None:
            base_dir = self.resolve_scoped_subdir(subdir or "workspaces/default", auth)

        skip_dirs = {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache"}
        candidates: List[Tuple[str, Path, int]] = []
        seen_rels: set[str] = set()

        def add_file(fp: Path, rel_root: Path) -> None:
            if not fp.is_file():
                return
            try:
                rel = fp.relative_to(rel_root).as_posix()
            except ValueError:
                rel = fp.name
            if rel in seen_rels:
                return
            st = fp.stat()
            if min_bytes > 0 and st.st_size < min_bytes:
                return
            seen_rels.add(rel)
            candidates.append((rel, fp, st.st_size))

        if req_paths:
            for raw_rel in req_paths:
                clean = str(raw_rel or "").strip()
                if not clean:
                    continue
                target = self.safe_resolve(clean, must_stay_under=base_dir)
                if target.is_file():
                    add_file(target, base_dir)
                elif target.is_dir():
                    for root, dirnames, filenames in os.walk(target):
                        dirnames[:] = [d for d in dirnames if d not in skip_dirs]
                        for fn in filenames:
                            add_file(Path(root) / fn, base_dir)
        else:
            if base_dir.exists():
                for root, dirnames, filenames in os.walk(base_dir):
                    dirnames[:] = [d for d in dirnames if d not in skip_dirs]
                    for fn in filenames:
                        add_file(Path(root) / fn, base_dir)

        if not candidates and job_log_path is None:
            return {
                "ok": True,
                "direction": "push",
                "remoteNasDir": remote_dir,
                "transferredFiles": [],
                "failedFiles": [],
                "totalBytes": 0,
                "durationMs": 0,
                "speedMBps": 0.0,
                "error": "未找到满足条件的可同步文件",
            }

        # Cap file count per push batch for safety
        candidates = candidates[:500]
        transferred_meta: List[Dict[str, Any]] = []
        total_bytes = 0
        mkdir_set: List[str] = []
        seen_dirs: set[str] = set()

        def register_dir(d: str) -> None:
            for line in self._build_mkdir_lines(d):
                if line not in seen_dirs:
                    seen_dirs.add(line)
                    mkdir_set.append(line)

        register_dir(remote_dir)
        outputs_root = f"{remote_dir}/outputs"
        if candidates:
            register_dir(outputs_root)

        put_lines: List[str] = []
        for rel, fp, size in candidates:
            sha: Optional[str] = None
            if size <= 100 * 1024 * 1024:
                h = hashlib.sha256()
                with open(fp, "rb") as fh:
                    for blk in iter(lambda: fh.read(131072), b""):
                        h.update(blk)
                sha = h.hexdigest()
            transferred_meta.append({"relPath": rel, "size": size, **({"sha256": sha} if sha else {})})
            total_bytes += size
            remote_file = f"{outputs_root}/{rel}"
            parent_remote = remote_file.rsplit("/", 1)[0]
            register_dir(parent_remote)
            part_remote = f"{remote_file}.part"
            put_lines.append(f"put {self._sftp_quote(str(fp))} {self._sftp_quote(part_remote)}")
            put_lines.append(f"-rm {self._sftp_quote(remote_file)}")
            put_lines.append(f"rename {self._sftp_quote(part_remote)} {self._sftp_quote(remote_file)}")

        if job_log_path is not None and job_log_path.is_file():
            log_size = job_log_path.stat().st_size
            total_bytes += log_size
            log_remote = f"{remote_dir}/job.log"
            put_lines.append(f"put {self._sftp_quote(str(job_log_path))} {self._sftp_quote(log_remote + '.part')}")
            put_lines.append(f"-rm {self._sftp_quote(log_remote)}")
            put_lines.append(f"rename {self._sftp_quote(log_remote + '.part')} {self._sftp_quote(log_remote)}")

        tmp_manifest_dir = Path(tempfile.mkdtemp(prefix="theteam-nas-manifest-"))
        try:
            manifest_obj = {
                "schemaVersion": 1,
                "archivedAt": utc_now_iso(),
                "sourceHostname": socket.gethostname(),
                "sourcePlatform": platform.system(),
                "remoteNasDir": remote_dir,
                "job": (
                    {
                        "id": job_meta.get("id"),
                        "label": job_meta.get("label"),
                        "kind": job_meta.get("kind"),
                        "command": job_meta.get("command"),
                        "status": job_meta.get("status"),
                        "exitCode": job_meta.get("exitCode"),
                        "startedAt": job_meta.get("startedAt"),
                        "finishedAt": job_meta.get("finishedAt"),
                    }
                    if job_meta
                    else None
                ),
                "totalBytes": total_bytes,
                "fileCount": len(transferred_meta),
                "files": transferred_meta,
            }
            manifest_local = tmp_manifest_dir / "manifest.json"
            manifest_local.write_text(json.dumps(manifest_obj, ensure_ascii=False, indent=2), encoding="utf-8")
            manifest_remote = f"{remote_dir}/manifest.json"
            put_lines.append(f"put {self._sftp_quote(str(manifest_local))} {self._sftp_quote(manifest_remote + '.part')}")
            put_lines.append(f"-rm {self._sftp_quote(manifest_remote)}")
            put_lines.append(f"rename {self._sftp_quote(manifest_remote + '.part')} {self._sftp_quote(manifest_remote)}")

            t0 = time.monotonic()
            code, out, err = self._run_sftp_batch(nas_cfg, mkdir_set + put_lines, timeout=600.0)
            elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))
            if code != 0:
                msg = (err or out or f"sftp exit {code}").strip().splitlines()[-4:]
                return {
                    "ok": False,
                    "direction": "push",
                    "remoteNasDir": remote_dir,
                    "transferredFiles": [],
                    "failedFiles": [{"relPath": "*", "error": " | ".join(msg)}],
                    "totalBytes": 0,
                    "durationMs": elapsed_ms,
                    "speedMBps": 0.0,
                    "error": " | ".join(msg),
                }
            speed = round((total_bytes / (1024 * 1024)) / max(0.05, elapsed_ms / 1000.0), 2)
            return {
                "ok": True,
                "direction": "push",
                "remoteNasDir": remote_dir,
                "transferredFiles": transferred_meta,
                "failedFiles": [],
                "totalBytes": total_bytes,
                "durationMs": elapsed_ms,
                "speedMBps": speed,
                "manifestPath": manifest_remote,
            }
        finally:
            shutil.rmtree(tmp_manifest_dir, ignore_errors=True)

    def nas_pull(
        self,
        nas_cfg: Dict[str, Any],
        payload: Dict[str, Any],
        auth: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        remote_path = self._sanitize_nas_path(str(payload.get("remotePath") or ""), allow_root=False)
        dest_subdir = str(payload.get("destSubdir") or "datasets/from-nas").strip()
        dest_dir = self.resolve_scoped_subdir(dest_subdir, auth, require_workspaces=False)
        dest_dir.mkdir(parents=True, exist_ok=True)

        # First probe whether remote_path is a directory or file by trying `get -r` then fallback `get`
        t0 = time.monotonic()
        batch_dir = [f"get -r {self._sftp_quote(remote_path)} {self._sftp_quote(str(dest_dir))}"]
        code, out, err = self._run_sftp_batch(nas_cfg, batch_dir, timeout=600.0)
        if code != 0:
            batch_file = [f"get {self._sftp_quote(remote_path)} {self._sftp_quote(str(dest_dir))}"]
            code, out, err = self._run_sftp_batch(nas_cfg, batch_file, timeout=600.0)
        elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))
        if code != 0:
            msg = (err or out or f"sftp exit {code}").strip().splitlines()[-4:]
            return {
                "ok": False,
                "direction": "pull",
                "remoteNasDir": remote_path,
                "localTargetDir": str(dest_dir),
                "transferredFiles": [],
                "failedFiles": [{"relPath": remote_path, "error": " | ".join(msg)}],
                "totalBytes": 0,
                "durationMs": elapsed_ms,
                "speedMBps": 0.0,
                "error": " | ".join(msg),
            }

        leaf_name = remote_path.rsplit("/", 1)[-1]
        pulled_root = dest_dir / leaf_name
        files_out: List[Dict[str, Any]] = []
        total_bytes = 0
        if pulled_root.is_file():
            sz = pulled_root.stat().st_size
            total_bytes = sz
            files_out.append({"relPath": leaf_name, "size": sz})
        elif pulled_root.is_dir():
            for fp in pulled_root.rglob("*"):
                if fp.is_file():
                    sz = fp.stat().st_size
                    total_bytes += sz
                    files_out.append({"relPath": fp.relative_to(dest_dir).as_posix(), "size": sz})
        speed = round((total_bytes / (1024 * 1024)) / max(0.05, elapsed_ms / 1000.0), 2)
        return {
            "ok": True,
            "direction": "pull",
            "remoteNasDir": remote_path,
            "localTargetDir": str(dest_dir),
            "transferredFiles": files_out[:500],
            "failedFiles": [],
            "totalBytes": total_bytes,
            "durationMs": elapsed_ms,
            "speedMBps": speed,
        }

    def _collect_nas_push_candidates(
        self,
        payload: Dict[str, Any],
        auth: Optional[Dict[str, str]] = None,
    ) -> Tuple[str, Path, Optional[Dict[str, Any]], Optional[Path], List[Tuple[str, Path, int]]]:
        remote_dir = self._sanitize_nas_path(str(payload.get("remoteDir") or ""), allow_root=False)
        min_mb = float(payload.get("minFileSizeMb") or 0)
        min_bytes = int(max(0.0, min_mb) * 1024 * 1024)
        job_id = str(payload.get("jobId") or "").strip()
        req_paths = payload.get("paths") if isinstance(payload.get("paths"), list) else []
        subdir = str(payload.get("subdir") or "").strip()

        job_meta: Optional[Dict[str, Any]] = None
        job_log_path: Optional[Path] = None
        base_dir: Optional[Path] = None

        if job_id:
            with self._jobs_lock:
                meta = self._jobs.get(job_id)
                if not meta:
                    raise KeyError(f"Job not found: {job_id}")
                self._assert_job_access(meta, auth)
                job_meta = dict(meta)
            cwd_str = str(job_meta.get("cwd") or "")
            if cwd_str:
                base_dir = self.safe_resolve(cwd_str)
            lp = self.jobs_dir / job_id / "output.log"
            if lp.is_file():
                job_log_path = lp

        if base_dir is None:
            base_dir = self.resolve_scoped_subdir(subdir or "workspaces/default", auth)

        skip_dirs = {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache"}
        candidates: List[Tuple[str, Path, int]] = []
        seen_rels: set[str] = set()

        def add_file(fp: Path, rel_root: Path) -> None:
            if not fp.is_file():
                return
            try:
                rel = fp.relative_to(rel_root).as_posix()
            except ValueError:
                rel = fp.name
            if rel in seen_rels:
                return
            st = fp.stat()
            if min_bytes > 0 and st.st_size < min_bytes:
                return
            seen_rels.add(rel)
            candidates.append((rel, fp, st.st_size))

        if req_paths:
            for raw_rel in req_paths:
                clean = str(raw_rel or "").strip()
                if not clean:
                    continue
                target = self.safe_resolve(clean, must_stay_under=base_dir)
                if target.is_file():
                    add_file(target, base_dir)
                elif target.is_dir():
                    for root, dirnames, filenames in os.walk(target):
                        dirnames[:] = [d for d in dirnames if d not in skip_dirs]
                        for fn in filenames:
                            add_file(Path(root) / fn, base_dir)
        else:
            if base_dir.exists():
                for root, dirnames, filenames in os.walk(base_dir):
                    dirnames[:] = [d for d in dirnames if d not in skip_dirs]
                    for fn in filenames:
                        add_file(Path(root) / fn, base_dir)

        return remote_dir, base_dir, job_meta, job_log_path, candidates[:5000]

    def _prune_finished_nas_transfers_locked(self, max_finished: int = 200) -> None:
        finished_ids = [
            tid for tid, rec in self._nas_transfers.items() if rec.get("status") != "running"
        ]
        overflow = len(finished_ids) - max_finished
        if overflow > 0:
            for tid in finished_ids[:overflow]:
                self._nas_transfers.pop(tid, None)
                self._nas_transfer_cancels.pop(tid, None)
                self._nas_transfer_procs.pop(tid, None)

    def get_nas_transfer(
        self,
        transfer_id: str,
        auth: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        with self._jobs_lock:
            meta = self._jobs.get(transfer_id)
            rec = self._nas_transfers.get(transfer_id)
            if not rec or not meta:
                raise KeyError(f"NAS transfer not found: {transfer_id}")
            self._assert_job_access(meta, auth)
            return dict(rec)

    def start_nas_transfer(
        self,
        nas_cfg: Dict[str, Any],
        payload: Dict[str, Any],
        auth: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        direction = str(payload.get("direction") or "push").strip().lower()
        if direction not in ("push", "pull"):
            raise ValueError(f"Unsupported NAS transfer direction: {direction}")
        wait_seconds = float(payload.get("waitSeconds") if payload.get("waitSeconds") is not None else 55.0)
        wait_seconds = max(0.0, min(90.0, wait_seconds))
        skip_existing = payload.get("skipExisting", True) is not False

        identity = auth or ADMIN_IDENTITY
        transfer_id = f"nas-{uuid.uuid4().hex[:10]}"
        job_dir = self.jobs_dir / transfer_id
        job_dir.mkdir(parents=True, exist_ok=True)
        log_path = job_dir / "output.log"
        log_lock = threading.Lock()

        def append_log(line: str) -> None:
            ts_str = datetime.datetime.now().strftime("%H:%M:%S")
            with log_lock:
                with open(log_path, "a", encoding="utf-8") as fh:
                    fh.write(f"[{ts_str}] {line}\n")

        if direction == "push":
            remote_dir, base_dir, job_meta, job_log_path, candidates = self._collect_nas_push_candidates(payload, auth=auth)
            label_text = str(payload.get("label") or (job_meta.get("label") if job_meta else "") or remote_dir.rsplit("/", 1)[-1])
            job_label = f"NAS 归档 · {label_text}"
            job_cmd = f"[NAS push] {len(candidates)} files -> {remote_dir}"
            cwd_str = str(base_dir)
            total_planned_bytes = sum(sz for _, _, sz in candidates) + (
                job_log_path.stat().st_size if job_log_path and job_log_path.is_file() else 0
            )
            total_files = len(candidates)
            local_target_dir: Optional[str] = None
        else:
            remote_dir = self._sanitize_nas_path(str(payload.get("remotePath") or ""), allow_root=False)
            dest_subdir = str(payload.get("destSubdir") or "datasets/from-nas").strip()
            dest_dir = self.resolve_scoped_subdir(dest_subdir, auth, require_workspaces=False)
            dest_dir.mkdir(parents=True, exist_ok=True)
            base_dir = dest_dir
            job_meta = None
            job_log_path = None
            candidates = []
            leaf = remote_dir.rsplit("/", 1)[-1] or "data"
            job_label = f"NAS 拉取 · {leaf}"
            job_cmd = f"[NAS pull] {remote_dir} -> {dest_subdir}"
            cwd_str = str(dest_dir)
            total_planned_bytes = 0
            total_files = 1
            local_target_dir = str(dest_dir)

        started_iso = utc_now_iso()
        job_record: Dict[str, Any] = {
            "id": transfer_id,
            "label": job_label,
            "kind": "shell",
            "command": job_cmd,
            "cwd": cwd_str,
            "owner": identity.get("userId", "admin"),
            "ownerLabel": identity.get("label", "管理员"),
            "status": "running",
            "pid": 0,
            "startedAt": started_iso,
        }
        cancel_event = threading.Event()
        done_event = threading.Event()
        t0_mono = time.monotonic()

        transfer_state: Dict[str, Any] = {
            "ok": True,
            "status": "running",
            "direction": direction,
            "transferJobId": transfer_id,
            "remoteNasDir": remote_dir,
            **({"localTargetDir": local_target_dir} if local_target_dir else {}),
            "transferredFiles": [],
            "skippedFiles": [],
            "failedFiles": [],
            "totalBytes": total_planned_bytes,
            "durationMs": 0,
            "speedMBps": 0.0,
            "progress": {
                "completedFiles": 0,
                "skippedFiles": 0,
                "totalFiles": total_files,
                "transferredBytes": 0,
                "totalBytes": total_planned_bytes,
                "currentFile": None,
            },
        }

        with self._jobs_lock:
            self._jobs[transfer_id] = job_record
            self._nas_transfers[transfer_id] = transfer_state
            self._nas_transfer_cancels[transfer_id] = cancel_event
            self._persist_job_locked(job_record)

        def finalize(
            ok: bool,
            status_val: str,
            exit_code: int,
            transferred: List[Dict[str, Any]],
            skipped: List[Dict[str, Any]],
            failed: List[Dict[str, Any]],
            uploaded_bytes: int,
            total_bytes_final: int,
            manifest_path: Optional[str] = None,
            err_msg: Optional[str] = None,
        ) -> None:
            elapsed_ms = max(1, int((time.monotonic() - t0_mono) * 1000))
            speed = round((uploaded_bytes / (1024 * 1024)) / max(0.05, elapsed_ms / 1000.0), 2) if uploaded_bytes > 0 else 0.0
            with self._jobs_lock:
                job_record["status"] = status_val
                job_record["exitCode"] = exit_code
                job_record["finishedAt"] = utc_now_iso()
                self._persist_job_locked(job_record)
                self._nas_transfer_cancels.pop(transfer_id, None)
                self._nas_transfer_procs.pop(transfer_id, None)
                transfer_state.update({
                    "ok": ok,
                    "status": status_val,
                    "transferredFiles": transferred[:500],
                    "skippedFiles": skipped[:500],
                    "failedFiles": failed[:200],
                    "totalBytes": total_bytes_final,
                    "durationMs": elapsed_ms,
                    "speedMBps": speed,
                    **({"manifestPath": manifest_path} if manifest_path else {}),
                    **({"error": err_msg} if err_msg else {}),
                    "progress": {
                        "completedFiles": len(transferred),
                        "skippedFiles": len(skipped),
                        "totalFiles": max(total_files, len(transferred) + len(skipped)),
                        "transferredBytes": uploaded_bytes,
                        "totalBytes": total_bytes_final,
                    },
                })
                self._prune_finished_nas_transfers_locked()
            done_event.set()

        def worker() -> None:
            try:
                if direction == "push":
                    append_log(
                        f"开始 NAS 增量归档：{len(candidates)} 个文件（共 {total_planned_bytes / (1024*1024):.1f} MB）-> {remote_dir}"
                    )
                    if not candidates and job_log_path is None:
                        append_log("未找到满足条件的可同步文件。")
                        finalize(True, "completed", 0, [], [], [], 0, 0, err_msg="未找到满足条件的可同步文件")
                        return

                    mkdir_set: List[str] = []
                    seen_dirs: set[str] = set()
                    remote_output_dirs: List[str] = []

                    def register_dir(d: str) -> None:
                        for line in self._build_mkdir_lines(d):
                            if line not in seen_dirs:
                                seen_dirs.add(line)
                                mkdir_set.append(line)

                    register_dir(remote_dir)
                    outputs_root = f"{remote_dir}/outputs"
                    if candidates:
                        register_dir(outputs_root)
                    for rel, _fp, _sz in candidates:
                        rf = f"{outputs_root}/{rel}"
                        parent_r = rf.rsplit("/", 1)[0]
                        register_dir(parent_r)
                        remote_output_dirs.append(parent_r)

                    if mkdir_set:
                        mcode, mout, merr = self._run_sftp_batch(
                            nas_cfg, mkdir_set, timeout=60.0, cancel_event=cancel_event, job_id=transfer_id
                        )
                        if cancel_event.is_set():
                            append_log("传输已被用户终止。")
                            finalize(False, "killed", 137, [], [], [{"relPath": "*", "error": "已取消"}], 0, total_planned_bytes, err_msg="已取消")
                            return
                        if mcode != 0:
                            err_text = " | ".join((merr or mout or f"sftp mkdir exit {mcode}").strip().splitlines()[-3:])
                            append_log(f"创建远端目录失败：{err_text}")
                            finalize(False, "failed", 1, [], [], [{"relPath": "*", "error": err_text}], 0, total_planned_bytes, err_msg=err_text)
                            return

                    existing_sizes: Dict[str, int] = {}
                    if skip_existing and remote_output_dirs:
                        existing_sizes = self._probe_nas_existing_sizes(
                            nas_cfg, remote_output_dirs, cancel_event=cancel_event, job_id=transfer_id
                        )
                        if existing_sizes:
                            append_log(f"增量检查：目标目录已存在 {len(existing_sizes)} 个文件，大小一致将自动跳过。")

                    transferred: List[Dict[str, Any]] = []
                    skipped: List[Dict[str, Any]] = []
                    failed: List[Dict[str, Any]] = []
                    uploaded_bytes = 0
                    all_manifest_files: List[Dict[str, Any]] = []

                    for idx, (rel, fp, size) in enumerate(candidates, start=1):
                        if cancel_event.is_set():
                            append_log("传输已被用户终止。")
                            finalize(False, "killed", 137, transferred, skipped, failed, uploaded_bytes, total_planned_bytes, err_msg="已取消")
                            return

                        remote_file = f"{outputs_root}/{rel}"
                        with self._jobs_lock:
                            transfer_state["progress"]["currentFile"] = rel

                        if skip_existing and existing_sizes.get(remote_file) == size:
                            rec = {"relPath": rel, "size": size}
                            skipped.append(rec)
                            all_manifest_files.append(rec)
                            append_log(f"[{idx}/{len(candidates)}] SKIP (已存在同名同大小 {size / (1024*1024):.1f} MB): {rel}")
                            with self._jobs_lock:
                                transfer_state["skippedFiles"] = skipped[:500]
                                transfer_state["progress"]["skippedFiles"] = len(skipped)
                            continue

                        sha: Optional[str] = None
                        if size <= 100 * 1024 * 1024:
                            h = hashlib.sha256()
                            with open(fp, "rb") as fh:
                                for blk in iter(lambda: fh.read(131072), b""):
                                    h.update(blk)
                            sha = h.hexdigest()

                        part_remote = f"{remote_file}.part"
                        file_batch = [
                            f"put {self._sftp_quote(str(fp))} {self._sftp_quote(part_remote)}",
                            f"-rm {self._sftp_quote(remote_file)}",
                            f"rename {self._sftp_quote(part_remote)} {self._sftp_quote(remote_file)}",
                        ]
                        ft0 = time.monotonic()
                        code, out, err = self._run_sftp_batch(
                            nas_cfg,
                            file_batch,
                            timeout=self._per_file_sftp_timeout(size),
                            cancel_event=cancel_event,
                            job_id=transfer_id,
                        )
                        f_elapsed = max(0.05, time.monotonic() - ft0)
                        if cancel_event.is_set() or code == 137:
                            append_log(f"[{idx}/{len(candidates)}] CANCELLED: {rel}")
                            finalize(False, "killed", 137, transferred, skipped, failed, uploaded_bytes, total_planned_bytes, err_msg="已取消")
                            return
                        if code != 0:
                            err_msg = " | ".join((err or out or f"sftp exit {code}").strip().splitlines()[-3:])
                            failed.append({"relPath": rel, "error": err_msg})
                            append_log(f"[{idx}/{len(candidates)}] FAIL: {rel} -> {err_msg}")
                            with self._jobs_lock:
                                transfer_state["failedFiles"] = failed[:200]
                            continue

                        uploaded_bytes += size
                        rec = {"relPath": rel, "size": size, **({"sha256": sha} if sha else {})}
                        transferred.append(rec)
                        all_manifest_files.append(rec)
                        f_speed = (size / (1024 * 1024)) / f_elapsed
                        total_elapsed = max(0.05, time.monotonic() - t0_mono)
                        avg_speed = round((uploaded_bytes / (1024 * 1024)) / total_elapsed, 2)
                        append_log(
                            f"[{idx}/{len(candidates)}] OK {size / (1024*1024):.1f} MB in {f_elapsed:.1f}s ({f_speed:.1f} MB/s): {rel}"
                        )
                        with self._jobs_lock:
                            transfer_state["transferredFiles"] = transferred[:500]
                            transfer_state["durationMs"] = int(total_elapsed * 1000)
                            transfer_state["speedMBps"] = avg_speed
                            transfer_state["progress"]["completedFiles"] = len(transferred)
                            transfer_state["progress"]["transferredBytes"] = uploaded_bytes

                    # Upload job.log and manifest.json
                    meta_batch: List[str] = []
                    tmp_manifest_dir = Path(tempfile.mkdtemp(prefix="theteam-nas-manifest-"))
                    manifest_remote = f"{remote_dir}/manifest.json"
                    try:
                        if job_log_path is not None and job_log_path.is_file():
                            log_remote = f"{remote_dir}/job.log"
                            meta_batch.extend([
                                f"put {self._sftp_quote(str(job_log_path))} {self._sftp_quote(log_remote + '.part')}",
                                f"-rm {self._sftp_quote(log_remote)}",
                                f"rename {self._sftp_quote(log_remote + '.part')} {self._sftp_quote(log_remote)}",
                            ])
                        manifest_obj = {
                            "schemaVersion": 1,
                            "archivedAt": utc_now_iso(),
                            "sourceHostname": socket.gethostname(),
                            "sourcePlatform": platform.system(),
                            "remoteNasDir": remote_dir,
                            "job": (
                                {
                                    "id": job_meta.get("id"),
                                    "label": job_meta.get("label"),
                                    "kind": job_meta.get("kind"),
                                    "command": job_meta.get("command"),
                                    "status": job_meta.get("status"),
                                    "exitCode": job_meta.get("exitCode"),
                                    "startedAt": job_meta.get("startedAt"),
                                    "finishedAt": job_meta.get("finishedAt"),
                                }
                                if job_meta
                                else None
                            ),
                            "totalBytes": total_planned_bytes,
                            "fileCount": len(all_manifest_files),
                            "skippedCount": len(skipped),
                            "files": all_manifest_files,
                        }
                        manifest_local = tmp_manifest_dir / "manifest.json"
                        manifest_local.write_text(json.dumps(manifest_obj, ensure_ascii=False, indent=2), encoding="utf-8")
                        meta_batch.extend([
                            f"put {self._sftp_quote(str(manifest_local))} {self._sftp_quote(manifest_remote + '.part')}",
                            f"-rm {self._sftp_quote(manifest_remote)}",
                            f"rename {self._sftp_quote(manifest_remote + '.part')} {self._sftp_quote(manifest_remote)}",
                        ])
                        self._run_sftp_batch(nas_cfg, meta_batch, timeout=120.0, cancel_event=cancel_event, job_id=transfer_id)
                    finally:
                        shutil.rmtree(tmp_manifest_dir, ignore_errors=True)

                    ok_final = len(failed) == 0
                    summary_err = f"{len(failed)} 个文件上传失败：{failed[0]['relPath']} ({failed[0]['error']})" if failed else None
                    append_log(
                        f"[NAS DONE] 新传 {len(transferred)} 个，跳过 {len(skipped)} 个，失败 {len(failed)} 个，目标：{remote_dir}"
                    )
                    finalize(
                        ok_final,
                        "completed" if ok_final else "failed",
                        0 if ok_final else 1,
                        transferred,
                        skipped,
                        failed,
                        uploaded_bytes,
                        total_planned_bytes,
                        manifest_path=manifest_remote,
                        err_msg=summary_err,
                    )
                else:
                    append_log(f"开始从 NAS 拉取：{remote_dir} -> {base_dir}")
                    batch_dir = [f"get -r {self._sftp_quote(remote_dir)} {self._sftp_quote(str(base_dir))}"]
                    code, out, err = self._run_sftp_batch(
                        nas_cfg, batch_dir, timeout=14400.0, cancel_event=cancel_event, job_id=transfer_id
                    )
                    if cancel_event.is_set() or code == 137:
                        append_log("NAS 拉取已被用户终止。")
                        finalize(False, "killed", 137, [], [], [{"relPath": remote_dir, "error": "已取消"}], 0, 0, err_msg="已取消")
                        return
                    if code != 0:
                        batch_file = [f"get {self._sftp_quote(remote_dir)} {self._sftp_quote(str(base_dir))}"]
                        code, out, err = self._run_sftp_batch(
                            nas_cfg, batch_file, timeout=14400.0, cancel_event=cancel_event, job_id=transfer_id
                        )
                    if cancel_event.is_set() or code == 137:
                        append_log("NAS 拉取已被用户终止。")
                        finalize(False, "killed", 137, [], [], [{"relPath": remote_dir, "error": "已取消"}], 0, 0, err_msg="已取消")
                        return
                    if code != 0:
                        msg = " | ".join((err or out or f"sftp exit {code}").strip().splitlines()[-4:])
                        append_log(f"NAS 拉取失败：{msg}")
                        finalize(False, "failed", 1, [], [], [{"relPath": remote_dir, "error": msg}], 0, 0, err_msg=msg)
                        return

                    leaf_name = remote_dir.rsplit("/", 1)[-1]
                    pulled_root = base_dir / leaf_name
                    files_out: List[Dict[str, Any]] = []
                    pulled_bytes = 0
                    if pulled_root.is_file():
                        sz = pulled_root.stat().st_size
                        pulled_bytes = sz
                        files_out.append({"relPath": leaf_name, "size": sz})
                    elif pulled_root.is_dir():
                        for fp in pulled_root.rglob("*"):
                            if fp.is_file():
                                sz = fp.stat().st_size
                                pulled_bytes += sz
                                files_out.append({"relPath": fp.relative_to(base_dir).as_posix(), "size": sz})
                    append_log(f"[NAS DONE] 拉取完成：{len(files_out)} 个文件（{pulled_bytes / (1024*1024):.1f} MB）-> {base_dir}")
                    finalize(True, "completed", 0, files_out, [], [], pulled_bytes, pulled_bytes)
            except Exception as exc:
                err_text = str(exc)
                append_log(f"[NAS ERROR] {err_text}")
                finalize(False, "failed", 1, [], [], [{"relPath": "*", "error": err_text}], 0, total_planned_bytes, err_msg=err_text)

        threading.Thread(target=worker, daemon=True).start()
        finished_in_time = done_event.wait(timeout=wait_seconds) if wait_seconds > 0 else done_event.is_set()
        with self._jobs_lock:
            snap = dict(transfer_state)
            snap["progress"] = dict(transfer_state.get("progress") or {})
        snap["background"] = not finished_in_time
        snap["durationMs"] = max(1, int((time.monotonic() - t0_mono) * 1000))
        return snap

    # ---- Direct HTTPS Transfer to Google Drive Sandbox (TheTeamTransfer) ----

    @staticmethod
    def _gdrive_opener(proxy_url: Optional[str] = None) -> urllib.request.OpenerDirector:
        class _NoRedirectOr308(urllib.request.HTTPErrorProcessor):
            def http_response(self, request: Any, response: Any) -> Any:
                if response.code in (200, 201, 204, 206, 308):
                    return response
                return response

            https_response = http_response

        handlers: List[Any] = [_NoRedirectOr308()]
        clean_proxy = (proxy_url or "").strip()
        if clean_proxy:
            if "://" not in clean_proxy:
                clean_proxy = f"http://{clean_proxy}"
            handlers.insert(0, urllib.request.ProxyHandler({"http": clean_proxy, "https": clean_proxy}))
        return urllib.request.build_opener(*handlers)

    @staticmethod
    def _gdrive_escape_q(val: str) -> str:
        return val.replace("\\", "\\\\").replace("'", "\\'")

    @staticmethod
    def _gdrive_is_retryable(code: int, body_text: str) -> bool:
        if code == 429 or code >= 500:
            return True
        if code == 403:
            low = body_text.lower()
            return any(
                k in low
                for k in (
                    "quota exceeded",
                    "ratelimitexceeded",
                    "userratelimitexceeded",
                    "sharingratelimitexceeded",
                    "backenderror",
                )
            )
        return False

    def _gdrive_json(
        self,
        opener: urllib.request.OpenerDirector,
        access_token: str,
        method: str,
        url: str,
        payload_obj: Optional[Dict[str, Any]] = None,
        timeout: float = 30.0,
    ) -> Any:
        data = json.dumps(payload_obj, ensure_ascii=False).encode("utf-8") if payload_obj is not None else None
        headers = {"Authorization": f"Bearer {access_token}"}
        if data is not None:
            headers["Content-Type"] = "application/json; charset=UTF-8"
        last_err: Optional[Exception] = None
        for attempt in range(5):
            req = urllib.request.Request(url, data=data, headers=headers, method=method)
            with opener.open(req, timeout=timeout) as resp:
                raw = resp.read()
                code = getattr(resp, "status", resp.getcode())
                if code < 400:
                    if code == 204 or not raw:
                        return None
                    return json.loads(raw.decode("utf-8"))
                err_txt = raw[:300].decode("utf-8", errors="replace")
                last_err = RuntimeError(f"Google Drive API HTTP {code}: {err_txt}")
                if not self._gdrive_is_retryable(code, err_txt) or attempt >= 4:
                    raise last_err
            time.sleep(min(8.0, 0.9 * (2 ** attempt)) + secrets.randbelow(350) / 1000.0)
        raise last_err or RuntimeError("Google Drive API 请求失败")

    def _gdrive_find_or_create_folder(
        self,
        opener: urllib.request.OpenerDirector,
        access_token: str,
        parent_id: str,
        name: str,
        create_missing: bool = True,
    ) -> Optional[str]:
        q = (
            f"name = '{self._gdrive_escape_q(name)}' and "
            f"'{self._gdrive_escape_q(parent_id)}' in parents and "
            "mimeType = 'application/vnd.google-apps.folder' and trashed = false"
        )
        url = (
            "https://www.googleapis.com/drive/v3/files?"
            + urllib.parse.urlencode({"q": q, "fields": "files(id,name)", "pageSize": "5"})
        )
        listed = self._gdrive_json(opener, access_token, "GET", url) or {}
        files = listed.get("files") or []
        if files:
            return str(files[0]["id"])
        if not create_missing:
            return None
        created = self._gdrive_json(
            opener,
            access_token,
            "POST",
            "https://www.googleapis.com/drive/v3/files?fields=id",
            {
                "name": name,
                "mimeType": "application/vnd.google-apps.folder",
                "parents": [parent_id],
            },
        )
        return str(created["id"])

    def _gdrive_resolve_dir(
        self,
        opener: urllib.request.OpenerDirector,
        access_token: str,
        root_folder_id: str,
        virtual_path: str,
        create_missing: bool = True,
    ) -> Optional[str]:
        safe = self._sanitize_nas_path(virtual_path, allow_root=True)
        if safe == "/":
            return root_folder_id
        cur_id: Optional[str] = root_folder_id
        for part in [p for p in safe.split("/") if p]:
            if not cur_id:
                return None
            cur_id = self._gdrive_find_or_create_folder(opener, access_token, cur_id, part, create_missing=create_missing)
        return cur_id

    def _gdrive_list_children(
        self,
        opener: urllib.request.OpenerDirector,
        access_token: str,
        parent_id: str,
    ) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        page_token: Optional[str] = None
        while len(out) < 2000:
            q = f"'{self._gdrive_escape_q(parent_id)}' in parents and trashed = false"
            params: Dict[str, str] = {
                "q": q,
                "fields": "nextPageToken,files(id,name,mimeType,size,modifiedTime)",
                "pageSize": "200",
            }
            if page_token:
                params["pageToken"] = page_token
            url = "https://www.googleapis.com/drive/v3/files?" + urllib.parse.urlencode(params)
            res = self._gdrive_json(opener, access_token, "GET", url) or {}
            out.extend(res.get("files") or [])
            page_token = res.get("nextPageToken")
            if not page_token:
                break
        return out

    def _gdrive_upload_file(
        self,
        opener: urllib.request.OpenerDirector,
        access_token: str,
        parent_id: str,
        file_name: str,
        local_path: Path,
        existing_id: Optional[str] = None,
        cancel_event: Optional[threading.Event] = None,
    ) -> str:
        total_size = local_path.stat().st_size
        if existing_id:
            init_url = f"https://www.googleapis.com/upload/drive/v3/files/{urllib.parse.quote(existing_id)}?uploadType=resumable"
            init_method = "PATCH"
            meta = {"name": file_name}
        else:
            init_url = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable"
            init_method = "POST"
            meta = {"name": file_name, "parents": [parent_id]}

        init_body = json.dumps(meta, ensure_ascii=False).encode("utf-8")
        upload_url: Optional[str] = None
        for attempt in range(5):
            init_req = urllib.request.Request(
                init_url,
                data=init_body,
                headers={
                    "Authorization": f"Bearer {access_token}",
                    "Content-Type": "application/json; charset=UTF-8",
                    "X-Upload-Content-Length": str(total_size),
                    "X-Upload-Content-Type": "application/octet-stream",
                },
                method=init_method,
            )
            with opener.open(init_req, timeout=30.0) as resp:
                code = getattr(resp, "status", resp.getcode())
                if code < 400:
                    upload_url = resp.headers.get("Location") or resp.headers.get("location")
                    break
                err_raw = resp.read()[:300].decode("utf-8", errors="replace")
                err = RuntimeError(f"初始化 Drive 上传失败（HTTP {code}）：{err_raw}")
                if not self._gdrive_is_retryable(code, err_raw) or attempt >= 4:
                    raise err
            if cancel_event is not None and cancel_event.is_set():
                raise RuntimeError("已取消")
            time.sleep(min(8.0, 0.9 * (2 ** attempt)) + secrets.randbelow(350) / 1000.0)
        if not upload_url:
            raise RuntimeError("Google Drive 未返回 resumable upload URL")

        if total_size == 0:
            req = urllib.request.Request(
                upload_url,
                data=b"",
                headers={"Content-Length": "0", "Content-Type": "application/octet-stream"},
                method="PUT",
            )
            with opener.open(req, timeout=30.0) as resp:
                code = getattr(resp, "status", resp.getcode())
                body = resp.read()
                if code >= 400:
                    raise RuntimeError(f"上传空文件失败（HTTP {code}）")
                return str(json.loads(body.decode("utf-8"))["id"])

        chunk_size = 16 * 1024 * 1024  # 16 MiB
        with open(local_path, "rb") as fh:
            offset = 0
            while offset < total_size:
                if cancel_event is not None and cancel_event.is_set():
                    raise RuntimeError("已取消")
                fh.seek(offset)
                chunk = fh.read(chunk_size)
                if not chunk:
                    break
                end_byte = offset + len(chunk) - 1
                last_err: Optional[Exception] = None
                completed_id: Optional[str] = None
                for attempt in range(3):
                    try:
                        req = urllib.request.Request(
                            upload_url,
                            data=chunk,
                            headers={
                                "Content-Length": str(len(chunk)),
                                "Content-Range": f"bytes {offset}-{end_byte}/{total_size}",
                                "Content-Type": "application/octet-stream",
                            },
                            method="PUT",
                        )
                        with opener.open(req, timeout=180.0) as resp:
                            code = getattr(resp, "status", resp.getcode())
                            body = resp.read()
                            if code in (200, 201):
                                completed_id = str(json.loads(body.decode("utf-8"))["id"])
                                last_err = None
                                break
                            if code == 308:
                                last_err = None
                                break
                            err_body = body[:240].decode("utf-8", errors="replace")
                            last_err = RuntimeError(
                                f"Drive 分块上传 HTTP {code}: {err_body}"
                            )
                            if not self._gdrive_is_retryable(code, err_body):
                                raise last_err
                    except Exception as exc:
                        if cancel_event is not None and cancel_event.is_set():
                            raise
                        last_err = exc
                    time.sleep(1.0 * (attempt + 1))
                if last_err is not None:
                    raise last_err
                offset += len(chunk)
                if completed_id:
                    return completed_id
        raise RuntimeError("Drive 上传未收到完成响应")

    def _gdrive_download_file(
        self,
        opener: urllib.request.OpenerDirector,
        access_token: str,
        file_id: str,
        dest_path: Path,
        cancel_event: Optional[threading.Event] = None,
    ) -> int:
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        url = f"https://www.googleapis.com/drive/v3/files/{urllib.parse.quote(file_id)}?alt=media"
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {access_token}"}, method="GET")
        part_path = Path(f"{dest_path}.part")
        total = 0
        for attempt in range(5):
            total = 0
            with opener.open(req, timeout=300.0) as resp:
                code = getattr(resp, "status", resp.getcode())
                if code >= 400:
                    err_raw = resp.read()[:240].decode("utf-8", errors="replace")
                    err = RuntimeError(f"Drive 下载失败（HTTP {code}）：{err_raw}")
                    if not self._gdrive_is_retryable(code, err_raw) or attempt >= 4:
                        raise err
                else:
                    with open(part_path, "wb") as out_fh:
                        while True:
                            if cancel_event is not None and cancel_event.is_set():
                                raise RuntimeError("已取消")
                            blk = resp.read(1024 * 1024)
                            if not blk:
                                break
                            out_fh.write(blk)
                            total += len(blk)
                    os.replace(part_path, dest_path)
                    return total
            if cancel_event is not None and cancel_event.is_set():
                raise RuntimeError("已取消")
            time.sleep(min(8.0, 0.9 * (2 ** attempt)) + secrets.randbelow(350) / 1000.0)
        raise RuntimeError("Drive 下载失败")

    def gdrive_test(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        access_token = str(payload.get("accessToken") or "").strip()
        staging_id = str(payload.get("stagingFolderId") or "").strip()
        proxy_url = str(payload.get("proxyUrl") or "").strip() or None
        if not access_token or not staging_id:
            return {"ok": False, "detail": "缺少短期 Google Drive 令牌或目标目录 ID"}
        opener = self._gdrive_opener(proxy_url)
        t0 = time.monotonic()
        try:
            about = self._gdrive_json(
                opener,
                access_token,
                "GET",
                "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)",
                timeout=20.0,
            ) or {}
            latency_ms = max(1, int((time.monotonic() - t0) * 1000))
            tmp_dir = Path(tempfile.mkdtemp(prefix="theteam-gdrive-probe-"))
            try:
                probe_size_mb = 4.0
                probe_path = tmp_dir / "probe.bin"
                probe_path.write_bytes(os.urandom(int(probe_size_mb * 1024 * 1024)))
                up0 = time.monotonic()
                fid = self._gdrive_upload_file(
                    opener,
                    access_token,
                    staging_id,
                    f".theteam_probe_{int(time.time())}.bin",
                    probe_path,
                )
                up_sec = max(0.05, time.monotonic() - up0)
                upload_mbps = round(probe_size_mb / up_sec, 2)
                try:
                    self._gdrive_json(
                        opener,
                        access_token,
                        "DELETE",
                        f"https://www.googleapis.com/drive/v3/files/{urllib.parse.quote(fid)}",
                        timeout=15.0,
                    )
                except Exception:
                    pass
            finally:
                shutil.rmtree(tmp_dir, ignore_errors=True)
            email = ((about.get("user") or {}).get("emailAddress")) or "Google Drive"
            return {
                "ok": True,
                "latencyMs": latency_ms,
                "uploadMBps": upload_mbps,
                "directories": ["/_inbox", "/projects", "/_staging"],
                "detail": f"本节点直连 Google Drive 正常（{email} · 延迟 {latency_ms} ms · 实测上传 {upload_mbps} MB/s）",
            }
        except Exception as exc:
            return {
                "ok": False,
                "detail": f"本节点无法直连 Google Drive（请确认本机已开启代理或填写节点代理地址）：{exc}",
            }

    def start_gdrive_transfer(
        self,
        payload: Dict[str, Any],
        direction: str,
        auth: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        access_token = str(payload.get("accessToken") or "").strip()
        root_folder_id = str(payload.get("rootFolderId") or "").strip()
        proxy_url = str(payload.get("proxyUrl") or "").strip() or None
        if not access_token or not root_folder_id:
            raise ValueError("缺少短期 Google Drive accessToken 或 rootFolderId")

        wait_seconds = float(payload.get("waitSeconds") if payload.get("waitSeconds") is not None else 55.0)
        wait_seconds = max(0.0, min(90.0, wait_seconds))
        skip_existing = payload.get("skipExisting", True) is not False
        identity = auth or ADMIN_IDENTITY
        transfer_id = f"gdrive-{uuid.uuid4().hex[:10]}"
        job_dir = self.jobs_dir / transfer_id
        job_dir.mkdir(parents=True, exist_ok=True)
        log_path = job_dir / "output.log"
        log_lock = threading.Lock()

        def append_log(line: str) -> None:
            ts_str = datetime.datetime.now().strftime("%H:%M:%S")
            with log_lock:
                with open(log_path, "a", encoding="utf-8") as fh:
                    fh.write(f"[{ts_str}] {line}\n")

        if direction == "push":
            remote_dir, base_dir, job_meta, job_log_path, candidates = self._collect_nas_push_candidates(payload, auth=auth)
            label_text = str(payload.get("label") or (job_meta.get("label") if job_meta else "") or remote_dir.rsplit("/", 1)[-1])
            job_label = f"Drive 归档 · {label_text}"
            job_cmd = f"[GDrive push] {len(candidates)} files -> {remote_dir}"
            cwd_str = str(base_dir)
            total_planned_bytes = sum(sz for _, _, sz in candidates) + (
                job_log_path.stat().st_size if job_log_path and job_log_path.is_file() else 0
            )
            total_files = len(candidates)
            local_target_dir: Optional[str] = None
        else:
            remote_dir = self._sanitize_nas_path(str(payload.get("remotePath") or ""), allow_root=False)
            dest_subdir = str(payload.get("destSubdir") or "datasets/from-gdrive").strip()
            dest_dir = self.resolve_scoped_subdir(dest_subdir, auth, require_workspaces=False)
            dest_dir.mkdir(parents=True, exist_ok=True)
            base_dir = dest_dir
            job_meta = None
            job_log_path = None
            candidates = []
            leaf = remote_dir.rsplit("/", 1)[-1] or "data"
            job_label = f"Drive 拉取 · {leaf}"
            job_cmd = f"[GDrive pull] {remote_dir} -> {dest_subdir}"
            cwd_str = str(dest_dir)
            total_planned_bytes = 0
            total_files = 1
            local_target_dir = str(dest_dir)

        started_iso = utc_now_iso()
        job_record: Dict[str, Any] = {
            "id": transfer_id,
            "label": job_label,
            "kind": "shell",
            "command": job_cmd,
            "cwd": cwd_str,
            "owner": identity.get("userId", "admin"),
            "ownerLabel": identity.get("label", "管理员"),
            "status": "running",
            "pid": 0,
            "startedAt": started_iso,
        }
        cancel_event = threading.Event()
        done_event = threading.Event()
        t0_mono = time.monotonic()

        transfer_state: Dict[str, Any] = {
            "ok": True,
            "status": "running",
            "direction": direction,
            "storageBackend": "gdrive",
            "transferJobId": transfer_id,
            "remoteNasDir": remote_dir,
            **({"localTargetDir": local_target_dir} if local_target_dir else {}),
            "transferredFiles": [],
            "skippedFiles": [],
            "failedFiles": [],
            "totalBytes": total_planned_bytes,
            "durationMs": 0,
            "speedMBps": 0.0,
            "progress": {
                "completedFiles": 0,
                "skippedFiles": 0,
                "totalFiles": total_files,
                "transferredBytes": 0,
                "totalBytes": total_planned_bytes,
                "currentFile": None,
            },
        }

        with self._jobs_lock:
            self._jobs[transfer_id] = job_record
            self._nas_transfers[transfer_id] = transfer_state
            self._nas_transfer_cancels[transfer_id] = cancel_event
            self._persist_job_locked(job_record)

        def finalize(
            ok: bool,
            status_val: str,
            exit_code: int,
            transferred: List[Dict[str, Any]],
            skipped: List[Dict[str, Any]],
            failed: List[Dict[str, Any]],
            uploaded_bytes: int,
            total_bytes_final: int,
            manifest_path: Optional[str] = None,
            err_msg: Optional[str] = None,
        ) -> None:
            elapsed_ms = max(1, int((time.monotonic() - t0_mono) * 1000))
            speed = round((uploaded_bytes / (1024 * 1024)) / max(0.05, elapsed_ms / 1000.0), 2) if uploaded_bytes > 0 else 0.0
            with self._jobs_lock:
                job_record["status"] = status_val
                job_record["exitCode"] = exit_code
                job_record["finishedAt"] = utc_now_iso()
                self._persist_job_locked(job_record)
                self._nas_transfer_cancels.pop(transfer_id, None)
                self._nas_transfer_procs.pop(transfer_id, None)
                transfer_state["ok"] = ok
                transfer_state["status"] = status_val
                self._prune_finished_nas_transfers_locked()
                transfer_state["transferredFiles"] = transferred[:500]
                transfer_state["skippedFiles"] = skipped[:500]
                transfer_state["failedFiles"] = failed[:200]
                transfer_state["totalBytes"] = total_bytes_final
                transfer_state["durationMs"] = elapsed_ms
                transfer_state["speedMBps"] = speed
                if manifest_path:
                    transfer_state["manifestPath"] = manifest_path
                if err_msg:
                    transfer_state["error"] = err_msg
                transfer_state["progress"] = {
                    "completedFiles": len(transferred),
                    "skippedFiles": len(skipped),
                    "totalFiles": max(total_files, len(transferred) + len(skipped) + len(failed)),
                    "transferredBytes": uploaded_bytes,
                    "totalBytes": total_bytes_final,
                    "currentFile": None,
                }
            done_event.set()

        def worker() -> None:
            opener = self._gdrive_opener(proxy_url)
            try:
                if direction == "push":
                    if not candidates and not (job_log_path and job_log_path.is_file()):
                        append_log("没有找到可上传到 Google Drive 的匹配文件。")
                        finalize(False, "failed", 1, [], [], [], 0, 0, err_msg="没有找到可上传的文件")
                        return
                    append_log(f"开始向 Google Drive 推送 {len(candidates)} 个文件 -> {remote_dir}")
                    dest_root_id = self._gdrive_resolve_dir(opener, access_token, root_folder_id, remote_dir, create_missing=True)
                    if not dest_root_id:
                        raise RuntimeError(f"无法创建 Google Drive 目录：{remote_dir}")
                    dir_cache: Dict[str, str] = {"": dest_root_id}
                    children_cache: Dict[str, Dict[str, Dict[str, Any]]] = {}

                    def ensure_sub(rel_dir: str) -> str:
                        clean = rel_dir.replace("\\", "/").strip("/")
                        if clean in dir_cache:
                            return dir_cache[clean]
                        cur_key = ""
                        cur_id = dest_root_id
                        for part in [p for p in clean.split("/") if p]:
                            cur_key = f"{cur_key}/{part}" if cur_key else part
                            if cur_key in dir_cache:
                                cur_id = dir_cache[cur_key]
                            else:
                                nid = self._gdrive_find_or_create_folder(opener, access_token, cur_id, part, create_missing=True)
                                if not nid:
                                    raise RuntimeError(f"创建子目录失败：{cur_key}")
                                dir_cache[cur_key] = nid
                                cur_id = nid
                        return cur_id

                    def get_siblings(fid: str) -> Dict[str, Dict[str, Any]]:
                        if fid in children_cache:
                            return children_cache[fid]
                        kids = self._gdrive_list_children(opener, access_token, fid)
                        mp = {str(k["name"]): k for k in kids if k.get("mimeType") != "application/vnd.google-apps.folder"}
                        children_cache[fid] = mp
                        return mp

                    transferred: List[Dict[str, Any]] = []
                    skipped: List[Dict[str, Any]] = []
                    failed: List[Dict[str, Any]] = []
                    uploaded_bytes = 0

                    all_items: List[Tuple[str, Path, int]] = list(candidates)
                    if job_log_path and job_log_path.is_file():
                        all_items.append(("job_output.log", job_log_path, job_log_path.stat().st_size))

                    for idx, (rel_path, fp, sz) in enumerate(all_items):
                        if cancel_event.is_set():
                            append_log("Drive 推送已被用户终止。")
                            finalize(False, "killed", 137, transferred, skipped, [{"relPath": rel_path, "error": "已取消"}], uploaded_bytes, total_planned_bytes, err_msg="已取消")
                            return
                        rel_norm = rel_path.replace("\\", "/").lstrip("/")
                        rel_dir = rel_norm.rsplit("/", 1)[0] if "/" in rel_norm else ""
                        fname = rel_norm.rsplit("/", 1)[-1]
                        with self._jobs_lock:
                            transfer_state["progress"]["currentFile"] = rel_norm
                        try:
                            parent_id = ensure_sub(rel_dir)
                            siblings = get_siblings(parent_id)
                            existing = siblings.get(fname)
                            if skip_existing and existing and int(existing.get("size") or -1) == sz:
                                skipped.append({"relPath": rel_norm, "size": sz})
                                append_log(f"[{idx + 1}/{len(all_items)}] 跳过已存在：{rel_norm}")
                            else:
                                f0 = time.monotonic()
                                append_log(f"[{idx + 1}/{len(all_items)}] 上传中：{rel_norm} ({sz / (1024*1024):.1f} MB)")
                                fid = self._gdrive_upload_file(
                                    opener,
                                    access_token,
                                    parent_id,
                                    fname,
                                    fp,
                                    existing_id=str(existing["id"]) if existing else None,
                                    cancel_event=cancel_event,
                                )
                                siblings[fname] = {"id": fid, "name": fname, "size": str(sz)}
                                transferred.append({"relPath": rel_norm, "size": sz})
                                uploaded_bytes += sz
                                dt = max(0.05, time.monotonic() - f0)
                                append_log(f"[{idx + 1}/{len(all_items)}] 完成：{rel_norm} ({(sz / (1024*1024)) / dt:.2f} MB/s)")
                        except Exception as exc:
                            failed.append({"relPath": rel_norm, "error": str(exc)})
                            append_log(f"[{idx + 1}/{len(all_items)}] 失败：{rel_norm} — {exc}")
                        with self._jobs_lock:
                            transfer_state["progress"]["completedFiles"] = len(transferred)
                            transfer_state["progress"]["skippedFiles"] = len(skipped)
                            transfer_state["progress"]["transferredBytes"] = uploaded_bytes

                    manifest_remote = f"{remote_dir}/manifest.json"
                    tmp_mf_dir = Path(tempfile.mkdtemp(prefix="theteam-gdrive-mf-"))
                    try:
                        mf_obj = {
                            "schemaVersion": 1,
                            "storageBackend": "gdrive",
                            "createdAt": utc_now_iso(),
                            "projectName": str(payload.get("projectName") or "general"),
                            "nodeName": str(payload.get("nodeName") or socket.gethostname()),
                            "label": str(payload.get("label") or ""),
                            "remoteNasDir": remote_dir,
                            "totalFiles": len(transferred) + len(skipped),
                            "uploadedFiles": len(transferred),
                            "skippedFiles": len(skipped),
                            "totalBytes": sum(x["size"] for x in transferred) + sum(x["size"] for x in skipped),
                            "files": transferred + skipped,
                        }
                        mf_local = tmp_mf_dir / "manifest.json"
                        mf_local.write_text(json.dumps(mf_obj, ensure_ascii=False, indent=2), encoding="utf-8")
                        siblings_root = get_siblings(dest_root_id)
                        self._gdrive_upload_file(
                            opener,
                            access_token,
                            dest_root_id,
                            "manifest.json",
                            mf_local,
                            existing_id=str(siblings_root["manifest.json"]["id"]) if "manifest.json" in siblings_root else None,
                            cancel_event=cancel_event,
                        )
                    except Exception:
                        pass
                    finally:
                        shutil.rmtree(tmp_mf_dir, ignore_errors=True)

                    ok_final = len(failed) == 0
                    err_summary = f"{len(failed)} 个文件上传失败：{failed[0]['relPath']} ({failed[0]['error']})" if failed else None
                    append_log(f"[GDRIVE DONE] 新传 {len(transferred)} 个，跳过 {len(skipped)} 个，失败 {len(failed)} 个 -> {remote_dir}")
                    finalize(ok_final, "completed" if ok_final else "failed", 0 if ok_final else 1, transferred, skipped, failed, uploaded_bytes, total_planned_bytes, manifest_path=manifest_remote, err_msg=err_summary)
                else:
                    append_log(f"开始从 Google Drive 拉取：{remote_dir} -> {base_dir}")
                    parts = [p for p in remote_dir.split("/") if p]
                    parent_virtual = "/" + "/".join(parts[:-1]) if len(parts) > 1 else "/"
                    target_name = parts[-1]
                    parent_id = self._gdrive_resolve_dir(opener, access_token, root_folder_id, parent_virtual, create_missing=False)
                    if not parent_id:
                        raise RuntimeError(f"Google Drive 中不存在目录：{parent_virtual}")
                    siblings = self._gdrive_list_children(opener, access_token, parent_id)
                    target = next((s for s in siblings if s.get("name") == target_name), None)
                    if not target:
                        raise RuntimeError(f"Google Drive 中未找到路径：{remote_dir}")

                    files_out: List[Dict[str, Any]] = []
                    skipped_out: List[Dict[str, Any]] = []
                    pulled_bytes = 0

                    def walk_dl(item: Dict[str, Any], rel_local: str) -> None:
                        nonlocal pulled_bytes
                        if cancel_event.is_set():
                            raise RuntimeError("已取消")
                        if item.get("mimeType") == "application/vnd.google-apps.folder":
                            (base_dir / rel_local).mkdir(parents=True, exist_ok=True)
                            for kid in self._gdrive_list_children(opener, access_token, str(item["id"])):
                                walk_dl(kid, f"{rel_local}/{kid['name']}")
                            return
                        dest_fp = base_dir / rel_local
                        exp_sz = int(item.get("size") or -1)
                        if exp_sz >= 0 and dest_fp.is_file() and dest_fp.stat().st_size == exp_sz:
                            skipped_out.append({"relPath": rel_local, "size": exp_sz})
                            append_log(f"跳过已存在：{rel_local}")
                            return
                        append_log(f"下载中：{rel_local}")
                        got = self._gdrive_download_file(opener, access_token, str(item["id"]), dest_fp, cancel_event=cancel_event)
                        pulled_bytes += got
                        files_out.append({"relPath": rel_local, "size": got})

                    walk_dl(target, str(target["name"]))
                    append_log(f"[GDRIVE DONE] 拉取完成：下载 {len(files_out)} 个、跳过 {len(skipped_out)} 个 ({pulled_bytes / (1024*1024):.1f} MB) -> {base_dir}")
                    finalize(True, "completed", 0, files_out, skipped_out, [], pulled_bytes, pulled_bytes)
            except Exception as exc:
                err_text = str(exc)
                append_log(f"[GDRIVE ERROR] {err_text}")
                status_val = "killed" if cancel_event.is_set() else "failed"
                finalize(False, status_val, 137 if cancel_event.is_set() else 1, [], [], [{"relPath": "*", "error": err_text}], 0, total_planned_bytes, err_msg=err_text)

        threading.Thread(target=worker, daemon=True).start()
        finished_in_time = done_event.wait(timeout=wait_seconds) if wait_seconds > 0 else done_event.is_set()
        with self._jobs_lock:
            snap = dict(transfer_state)
            snap["progress"] = dict(transfer_state.get("progress") or {})
        snap["background"] = not finished_in_time
        snap["durationMs"] = max(1, int((time.monotonic() - t0_mono) * 1000))
        return snap


# ---- HTTP Server ----


def make_handler(state: ComputeAgentState):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            # Keep stdout quiet except startup banner
            return

        def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _client_ip(self) -> str:
            try:
                return str(self.client_address[0]) if self.client_address else ""
            except Exception:
                return ""

        def _check_auth(self) -> Optional[Dict[str, str]]:
            header = self.headers.get("Authorization", "")
            if not header.startswith("Bearer "):
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return None
            provided = header[7:].strip()
            req_dev_id = (self.headers.get("X-Compute-Device-Id") or "").strip() or None
            identity, err_msg = state.authenticate_token(
                provided,
                client_ip=self._client_ip(),
                device_id=req_dev_id,
            )
            if not identity:
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": err_msg or "Invalid token"})
                return None
            return identity

        def _require_admin(self, identity: Dict[str, str]) -> bool:
            if identity.get("role") != "admin":
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Admin privileges required"})
                return False
            return True

        def _read_json(self) -> Dict[str, Any]:
            length = int(self.headers.get("Content-Length") or "0")
            if length > 64 * 1024 * 1024:
                raise ValueError("Request body too large (max 64MB)")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            parsed = json.loads(raw.decode("utf-8") or "{}")
            return parsed if isinstance(parsed, dict) else {}

        def do_GET(self) -> None:
            identity = self._check_auth()
            if not identity:
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            qs = urllib.parse.parse_qs(parsed.query)
            try:
                if path == "/health":
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            "ok": True,
                            "agentVersion": AGENT_VERSION,
                            "hostname": socket.gethostname(),
                            "role": identity["role"],
                            "userId": identity["userId"],
                        },
                    )
                    return
                if path == "/metrics":
                    self._send_json(HTTPStatus.OK, state.get_metrics(auth=identity))
                    return
                if path == "/jobs":
                    self._send_json(HTTPStatus.OK, {"jobs": state.list_jobs(auth=identity)})
                    return
                if path == "/users":
                    if not self._require_admin(identity):
                        return
                    self._send_json(HTTPStatus.OK, {"users": state.list_users()})
                    return
                if path.startswith("/jobs/") and path.endswith("/logs"):
                    parts = path.split("/")
                    if len(parts) == 4:
                        job_id = parts[2]
                        offset = int(qs.get("offset", ["0"])[0])
                        limit = int(qs.get("limit", ["65536"])[0])
                        tail_flag = qs.get("tail", ["0"])[0].lower() in ("1", "true", "yes")
                        self._send_json(
                            HTTPStatus.OK,
                            state.read_job_logs(job_id, offset=offset, limit=limit, tail=tail_flag, auth=identity),
                        )
                        return
                if path.startswith("/nas/transfers/"):
                    parts = path.split("/")
                    if len(parts) == 4 and parts[3]:
                        self._send_json(
                            HTTPStatus.OK,
                            state.get_nas_transfer(urllib.parse.unquote(parts[3]), auth=identity),
                        )
                        return
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            except PermissionError as exc:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
            except KeyError as exc:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            # Unauthenticated public endpoint guarded strictly by one-time claimToken
            if path == "/users/claim":
                try:
                    body = self._read_json()
                    res = state.claim_one_time_invite(
                        claim_token=str(body.get("claimToken") or ""),
                        expected_user_id=body.get("userId"),
                        device_id=body.get("deviceId"),
                        device_name=body.get("deviceName"),
                        client_ip=self._client_ip(),
                    )
                    self._send_json(HTTPStatus.OK, res)
                except (LookupError, TimeoutError) as exc:
                    self._send_json(HTTPStatus.GONE, {"error": str(exc)})
                except Exception as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return

            identity = self._check_auth()
            if not identity:
                return
            try:
                body = self._read_json()
                if path == "/jobs/run":
                    job = state.start_job(
                        kind=str(body.get("kind") or "shell"),
                        command=str(body.get("command") or ""),
                        label=body.get("label"),
                        subdir=body.get("subdir"),
                        extra_env=body.get("env") if isinstance(body.get("env"), dict) else None,
                        auth=identity,
                    )
                    self._send_json(HTTPStatus.CREATED, {"job": job})
                    return
                if path.startswith("/jobs/") and path.endswith("/kill"):
                    parts = path.split("/")
                    if len(parts) == 4:
                        job = state.kill_job(parts[2], auth=identity)
                        self._send_json(HTTPStatus.OK, {"job": job})
                        return
                if path == "/jobs/cleanup":
                    res = state.cleanup_jobs(
                        statuses=body.get("statuses") if isinstance(body.get("statuses"), list) else None,
                        job_ids=body.get("jobIds") if isinstance(body.get("jobIds"), list) else None,
                        owner_scope=str(body.get("ownerScope") or "").strip() or None,
                        auth=identity,
                    )
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path.startswith("/jobs/") and path.endswith("/delete"):
                    parts = path.split("/")
                    if len(parts) == 4:
                        res = state.delete_job(parts[2], auth=identity)
                        self._send_json(HTTPStatus.OK, res)
                        return
                if path == "/sync/manifest":
                    self._send_json(
                        HTTPStatus.OK,
                        state.manifest(str(body.get("subdir") or "workspaces/default"), auth=identity),
                    )
                    return
                if path == "/sync/push":
                    res = state.push_files(
                        str(body.get("subdir") or "workspaces/default"),
                        body.get("files") if isinstance(body.get("files"), list) else [],
                        auth=identity,
                    )
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path == "/sync/pull":
                    res = state.pull_files(
                        str(body.get("subdir") or "workspaces/default"),
                        body.get("paths") if isinstance(body.get("paths"), list) else [],
                        auth=identity,
                    )
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path == "/users":
                    if not self._require_admin(identity):
                        return
                    res = state.create_or_rotate_user(
                        user_id=str(body.get("userId") or ""),
                        label=body.get("label"),
                        rotate=bool(body.get("rotate")),
                    )
                    self._send_json(HTTPStatus.CREATED, res)
                    return
                if path == "/users/invites":
                    if not self._require_admin(identity):
                        return
                    raw_access_days = body.get("accessTtlDays")
                    access_days = (
                        int(raw_access_days)
                        if raw_access_days is not None and raw_access_days != ""
                        else None
                    )
                    raw_claim_sec = body.get("claimTtlSeconds")
                    raw_access_sec = body.get("accessTtlSeconds")
                    res = state.create_one_time_invite(
                        user_id=str(body.get("userId") or ""),
                        label=body.get("label"),
                        rotate=bool(body.get("rotate")),
                        claim_ttl_minutes=float(body.get("claimTtlMinutes") or 30),
                        claim_ttl_seconds=float(raw_claim_sec) if raw_claim_sec is not None else None,
                        access_ttl_days=access_days,
                        access_ttl_seconds=float(raw_access_sec) if raw_access_sec is not None else None,
                        nas_config=body.get("nas") if isinstance(body.get("nas"), dict) else None,
                    )
                    self._send_json(HTTPStatus.CREATED, res)
                    return
                if path.startswith("/users/") and path.endswith("/extend"):
                    if not self._require_admin(identity):
                        return
                    parts = path.split("/")
                    if len(parts) == 4:
                        raw_days = body.get("accessTtlDays")
                        days_val = int(raw_days) if raw_days is not None and raw_days != "" else None
                        res = state.extend_user_access(urllib.parse.unquote(parts[2]), access_ttl_days=days_val)
                        self._send_json(HTTPStatus.OK, res)
                        return
                if path.startswith("/users/") and path.endswith("/revoke"):
                    if not self._require_admin(identity):
                        return
                    parts = path.split("/")
                    if len(parts) == 4:
                        res = state.revoke_user(urllib.parse.unquote(parts[2]))
                        self._send_json(HTTPStatus.OK, res)
                        return
                if path == "/agent/upgrade":
                    if not self._require_admin(identity):
                        return
                    res = state.upgrade_self(
                        str(body.get("sourceBase64") or ""),
                        str(body.get("sha256") or ""),
                    )
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path == "/nas/test":
                    nas_cfg = body.get("nas") if isinstance(body.get("nas"), dict) else {}
                    res = state.nas_test(nas_cfg)
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path == "/nas/push":
                    nas_cfg = body.get("nas") if isinstance(body.get("nas"), dict) else {}
                    res = state.nas_push(nas_cfg, body, auth=identity)
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path == "/nas/pull":
                    nas_cfg = body.get("nas") if isinstance(body.get("nas"), dict) else {}
                    res = state.nas_pull(nas_cfg, body, auth=identity)
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path == "/nas/transfers/start":
                    nas_cfg = body.get("nas") if isinstance(body.get("nas"), dict) else {}
                    res = state.start_nas_transfer(nas_cfg, body, auth=identity)
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path == "/gdrive/test":
                    res = state.gdrive_test(body)
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path == "/gdrive/push-async":
                    res = state.start_gdrive_transfer(body, "push", auth=identity)
                    self._send_json(HTTPStatus.OK, res)
                    return
                if path == "/gdrive/pull-async":
                    res = state.start_gdrive_transfer(body, "pull", auth=identity)
                    self._send_json(HTTPStatus.OK, res)
                    return
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            except PermissionError as exc:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
            except KeyError as exc:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})

        def do_DELETE(self) -> None:
            identity = self._check_auth()
            if not identity:
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            try:
                parts = path.split("/")
                if len(parts) == 3 and parts[1] == "jobs" and parts[2]:
                    res = state.delete_job(parts[2], auth=identity)
                    self._send_json(HTTPStatus.OK, res)
                    return
                if len(parts) == 3 and parts[1] == "users" and parts[2]:
                    if not self._require_admin(identity):
                        return
                    res = state.revoke_user(urllib.parse.unquote(parts[2]))
                    self._send_json(HTTPStatus.OK, res)
                    return
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            except PermissionError as exc:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc)})
            except KeyError as exc:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})

    return Handler


class ComputeHttpServer(ThreadingHTTPServer):
    # On Windows, SO_REUSEADDR allows two processes to bind the same port simultaneously;
    # disable it on Windows so a second copy can never shadow a running agent.
    allow_reuse_address = not IS_WINDOWS


def main() -> None:
    parser = argparse.ArgumentParser(description="The Team Compute Agent")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default 127.0.0.1)")
    parser.add_argument("--port", type=int, default=47921, help="Bind port (default 47921)")
    parser.add_argument(
        "--work-root",
        default=os.environ.get("THETEAM_WORK_ROOT", str(Path.home() / "TheTeamCompute")),
        help="Sandboxed root directory for workspaces, datasets, and jobs",
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("THETEAM_AGENT_TOKEN", ""),
        help="Bearer auth token",
    )
    parser.add_argument("--token-file", default="", help="Optional path to read bearer auth token from")
    args = parser.parse_args()

    token = (args.token or "").strip()
    if not token and args.token_file:
        token = Path(args.token_file).read_text(encoding="utf-8").strip()
    if not token:
        print("[compute-agent] ERROR: --token, --token-file, or THETEAM_AGENT_TOKEN is required", file=sys.stderr)
        sys.exit(2)

    state = ComputeAgentState(Path(args.work_root), token)
    server = ComputeHttpServer((args.host, args.port), make_handler(state))
    state._server = server
    print(
        json.dumps(
            {
                "ready": True,
                "agentVersion": AGENT_VERSION,
                "host": args.host,
                "port": args.port,
                "workRoot": str(state.work_root),
                "hostname": socket.gethostname(),
            },
            ensure_ascii=False,
        ),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
