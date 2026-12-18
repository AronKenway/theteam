use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Manager, RunEvent};

struct DaemonState {
    child: Arc<Mutex<Option<Child>>>,
    exiting: Arc<AtomicBool>,
    port: u16,
}

fn is_port_open(port: u16) -> bool {
    TcpStream::connect_timeout(
        &format!("127.0.0.1:{port}").parse().unwrap(),
        Duration::from_millis(200),
    )
    .is_ok()
}

fn http_get_local_body(port: u16, path: &str) -> Option<String> {
    let mut stream = TcpStream::connect_timeout(
        &format!("127.0.0.1:{port}").parse().ok()?,
        Duration::from_millis(250),
    )
    .ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
    let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).ok()?;
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.split_once("\r\n\r\n").map(|(_, body)| body.to_string())
}

fn extract_json_string(body: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\":\"");
    let start = body.find(&needle)? + needle.len();
    let end = body[start..].find('"')?;
    Some(body[start..start + end].to_string())
}

fn extract_json_u32(body: &str, key: &str) -> Option<u32> {
    let needle = format!("\"{key}\":");
    let start = body.find(&needle)? + needle.len();
    let digits: String = body[start..]
        .chars()
        .skip_while(|c| c.is_whitespace())
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

fn resolve_app_data_dir() -> Option<PathBuf> {
    std::env::var("APPDATA").ok().map(|app_data| {
        let legacy = PathBuf::from(&app_data).join("myharness");
        let next = PathBuf::from(&app_data).join("theteam");
        if !next.exists() && legacy.join("myharness.db").exists() {
            legacy
        } else {
            next
        }
    })
}

fn log_process_kill_audit(pid: u32, method: &str, reason: &str) {
    let Some(dir) = resolve_app_data_dir() else {
        return;
    };
    let _ = std::fs::create_dir_all(&dir);
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let line = format!(
        "[process-kill unix={secs}] source=tauri pid={pid} method={method} reason=\"{reason}\"\n"
    );
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("process-kill.log"))
    {
        let _ = file.write_all(line.as_bytes());
    }
}

fn request_graceful_daemon_shutdown(port: u16) -> bool {
    let Ok(addr) = format!("127.0.0.1:{port}").parse() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(900)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
    let req = format!(
        "POST /api/internal/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    for _ in 0..24 {
        if !is_port_open(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    !is_port_open(port)
}

fn terminate_stale_daemon_if_mismatched(port: u16) {
    let expected_ver = env!("CARGO_PKG_VERSION");
    let running_ver = http_get_local_body(port, "/api/app/version")
        .and_then(|b| extract_json_string(&b, "version"));
    if running_ver.as_deref() == Some(expected_ver) {
        return;
    }
    let Some(health_body) = http_get_local_body(port, "/api/health") else {
        return;
    };
    if !health_body.contains("\"ok\":true") {
        return;
    }
    let Some(pid) = extract_json_u32(&health_body, "pid") else {
        return;
    };
    if pid == 0 {
        return;
    }
    if request_graceful_daemon_shutdown(port) {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        log_process_kill_audit(pid, "taskkill/F/PID", "tauri:stale-daemon-version-mismatch");
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    #[cfg(not(target_os = "windows"))]
    {
        log_process_kill_audit(pid, "kill-TERM", "tauri:stale-daemon-version-mismatch");
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    for _ in 0..40 {
        if !is_port_open(port) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn find_node_binary() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = [
                dir.join("runtime/node.exe"),
                dir.join("bundled/runtime/node.exe"),
            ];
            for c in bundled {
                if c.exists() {
                    return strip_verbatim_prefix(c.canonicalize().unwrap_or(c));
                }
            }
        }
    }
    let candidates = [
        PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
        PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"),
    ];
    for c in candidates {
        if c.exists() {
            return c;
        }
    }
    PathBuf::from("node")
}

fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{stripped}"));
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn find_core_daemon_entry() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // Standalone installed / bundled release layout
            candidates.push(dir.join("core/cli.mjs"));
            candidates.push(dir.join("core/cli.js"));
            candidates.push(dir.join("bundled/core/cli.mjs"));
            // Monorepo dev / local target/release layout
            candidates.push(dir.join("../../../../../packages/core/dist/cli.js"));
            candidates.push(dir.join("../../../packages/core/dist/cli.js"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("packages/core/dist/cli.js"));
        candidates.push(cwd.join("../../packages/core/dist/cli.js"));
        candidates.push(cwd.join("../packages/core/dist/cli.js"));
    }
    candidates
        .into_iter()
        .find(|p| p.exists())
        .map(|p| strip_verbatim_prefix(p.canonicalize().unwrap_or(p)))
}

fn spawn_daemon_if_needed(port: u16) -> Option<Child> {
    if is_port_open(port) {
        terminate_stale_daemon_if_mismatched(port);
        if is_port_open(port) {
            return None;
        }
    }
    let entry = find_core_daemon_entry()?;
    let mut cmd = Command::new(find_node_binary());
    cmd.arg(&entry)
        .env("THETEAM_PORT", port.to_string())
        .env("MYHARNESS_PORT", port.to_string())
        .env("THETEAM_APP_VERSION", env!("CARGO_PKG_VERSION"))
        .stdout(Stdio::null());

    // Capture daemon stderr to %APPDATA%/theteam/daemon.log (or legacy %APPDATA%/myharness if present)
    let stderr_stdio = std::env::var("APPDATA")
        .ok()
        .map(|app_data| {
            let legacy = PathBuf::from(&app_data).join("myharness");
            let next = PathBuf::from(&app_data).join("theteam");
            if !next.exists() && legacy.join("myharness.db").exists() {
                legacy
            } else {
                next
            }
        })
        .and_then(|dir| {
            let _ = std::fs::create_dir_all(&dir);
            let log_path = dir.join("daemon.log");
            if let Ok(meta) = std::fs::metadata(&log_path) {
                if meta.len() > 0 {
                    let _ = std::fs::rename(&log_path, dir.join("daemon.prev.log"));
                }
            }
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(log_path)
                .ok()
        })
        .map(Stdio::from)
        .unwrap_or_else(Stdio::null);
    cmd.stderr(stderr_stdio);

    // Set working directory safely: repo root when running from monorepo dist, otherwise app dir
    let is_dev_dist = entry
        .to_string_lossy()
        .replace('\\', "/")
        .ends_with("/packages/core/dist/cli.js");
    if is_dev_dist {
        if let Some(repo_root) = entry
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
        {
            if repo_root.exists() {
                cmd.current_dir(repo_root);
            }
        }
    } else if let Some(app_dir) = entry.parent().and_then(|p| p.parent()) {
        if app_dir.exists() {
            cmd.current_dir(app_dir);
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().ok()?;

    // Give the local Node daemon up to 3.0s to bind so the first UI paint is already PRISM ONLINE
    for _ in 0..60 {
        if is_port_open(port) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    Some(child)
}

#[tauri::command]
fn get_daemon_url(state: tauri::State<'_, DaemonState>) -> String {
    format!("http://127.0.0.1:{}", state.port)
}

#[cfg(target_os = "windows")]
mod win_shell {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut core::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    /// Launches a URL or local file/directory via native Win32 ShellExecuteW — NEVER via `cmd /C start`,
    /// so `&` query parameters in URLs (Google Scholar, GitHub, etc.) are never truncated or interpreted as shell commands.
    pub fn open_target(target: &str) -> Result<(), String> {
        const SW_SHOWNORMAL: i32 = 1;
        let op = to_wide_null("open");
        let file = to_wide_null(target);
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                file.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        if rc > 32 {
            Ok(())
        } else {
            Err(format!("ShellExecuteW failed with code {rc}"))
        }
    }
}

#[tauri::command]
fn open_in_ide(target_path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let normalized = target_path.replace('/', "\\");
        // Resolve VS Code binary directly (never pass target_path through `cmd /C` shell parsing)
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(PathBuf::from(&local).join(r"Programs\Microsoft VS Code\Code.exe"));
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(PathBuf::from(&pf).join(r"Microsoft VS Code\Code.exe"));
        }
        for bin in candidates {
            if bin.is_file() {
                if Command::new(&bin)
                    .arg(&normalized)
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .is_ok()
                {
                    return Ok(());
                }
            }
        }
        Command::new("explorer")
            .arg(&normalized)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        Command::new("code")
            .arg(&target_path)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[tauri::command]
fn open_external_path(target_path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let normalized = target_path.trim().replace('/', "\\");
        if normalized.is_empty() {
            return Err("路径为空".to_string());
        }
        return win_shell::open_target(&normalized);
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&target_path)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(&target_path)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[tauri::command]
fn reveal_in_explorer(target_path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let normalized = target_path.replace('/', "\\");
        let p = PathBuf::from(&normalized);
        if p.is_dir() {
            Command::new("explorer")
                .arg(&normalized)
                .spawn()
                .map_err(|e| e.to_string())?;
        } else if p.exists() {
            Command::new("explorer")
                .arg(format!("/select,{normalized}"))
                .spawn()
                .map_err(|e| e.to_string())?;
        } else if let Some(parent) = p.parent() {
            if parent.exists() {
                Command::new("explorer")
                    .arg(parent)
                    .spawn()
                    .map_err(|e| e.to_string())?;
            } else {
                return Err(format!("路径不存在: {normalized}"));
            }
        } else {
            return Err(format!("路径不存在: {normalized}"));
        }
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", &target_path])
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let p = PathBuf::from(&target_path);
        let dir = if p.is_dir() {
            p
        } else {
            p.parent().map(PathBuf::from).unwrap_or(p)
        };
        Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod win_folder_dialog {
    use std::ffi::{c_void, OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::ptr::null_mut;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    const CLSID_FILE_OPEN_DIALOG: Guid = Guid {
        data1: 0xDC1C_5A9C,
        data2: 0xE88A,
        data3: 0x4DDE,
        data4: [0xA5, 0xA1, 0x60, 0xF8, 0x2A, 0x20, 0xAE, 0xF7],
    };
    const IID_IFILE_DIALOG: Guid = Guid {
        data1: 0x42F8_5136,
        data2: 0xDB7E,
        data3: 0x439C,
        data4: [0x85, 0xF1, 0xE4, 0x07, 0x5D, 0x13, 0x5F, 0xC8],
    };

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
    const CLSCTX_INPROC_SERVER: u32 = 0x1;
    const FOS_PICKFOLDERS: u32 = 0x0000_0020;
    const FOS_FORCEFILESYSTEM: u32 = 0x0000_0040;
    const FOS_PATHMUSTEXIST: u32 = 0x0000_0800;
    const SIGDN_FILESYSPATH: u32 = 0x8005_8000;
    const HRESULT_CANCELLED: i32 = 0x8007_04C7u32 as i32;
    const RPC_E_CHANGED_MODE: i32 = 0x8001_0106u32 as i32;

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *mut c_void, dw_coinit: u32) -> i32;
        fn CoUninitialize();
        fn CoCreateInstance(
            rclsid: *const Guid,
            p_unk_outer: *mut c_void,
            dw_cls_context: u32,
            riid: *const Guid,
            ppv: *mut *mut c_void,
        ) -> i32;
        fn CoTaskMemFree(pv: *mut c_void);
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> *mut c_void;
    }

    unsafe fn vtable_fn(obj: *mut c_void, idx: usize) -> *const c_void {
        let vtbl = *(obj as *const *const *const c_void);
        *vtbl.add(idx)
    }

    unsafe fn release_com(obj: *mut c_void) {
        if !obj.is_null() {
            let f: extern "system" fn(*mut c_void) -> u32 = std::mem::transmute(vtable_fn(obj, 2));
            f(obj);
        }
    }

    pub fn pick_folder(title: &str) -> Result<Option<String>, String> {
        let title_owned = title.to_string();
        let owner_hwnd = unsafe { GetForegroundWindow() } as usize;
        std::thread::spawn(move || unsafe {
            let hr_init = CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
            let should_uninit = hr_init >= 0;
            if hr_init < 0 && hr_init != RPC_E_CHANGED_MODE {
                return Err(format!("CoInitializeEx failed: 0x{:08X}", hr_init as u32));
            }

            let mut dialog: *mut c_void = null_mut();
            let hr_create = CoCreateInstance(
                &CLSID_FILE_OPEN_DIALOG,
                null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_IFILE_DIALOG,
                &mut dialog,
            );
            if hr_create < 0 || dialog.is_null() {
                if should_uninit {
                    CoUninitialize();
                }
                return Err(format!(
                    "CoCreateInstance(FileOpenDialog) failed: 0x{:08X}",
                    hr_create as u32
                ));
            }

            let result = (|| -> Result<Option<String>, String> {
                let get_options: extern "system" fn(*mut c_void, *mut u32) -> i32 =
                    std::mem::transmute(vtable_fn(dialog, 10));
                let set_options: extern "system" fn(*mut c_void, u32) -> i32 =
                    std::mem::transmute(vtable_fn(dialog, 9));
                let mut opts: u32 = 0;
                let _ = get_options(dialog, &mut opts);
                let hr_opts = set_options(
                    dialog,
                    opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST,
                );
                if hr_opts < 0 {
                    return Err(format!("SetOptions failed: 0x{:08X}", hr_opts as u32));
                }

                let title_w: Vec<u16> = OsStr::new(&title_owned)
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();
                let set_title: extern "system" fn(*mut c_void, *const u16) -> i32 =
                    std::mem::transmute(vtable_fn(dialog, 17));
                let _ = set_title(dialog, title_w.as_ptr());

                let show: extern "system" fn(*mut c_void, *mut c_void) -> i32 =
                    std::mem::transmute(vtable_fn(dialog, 3));
                let hr_show = show(dialog, owner_hwnd as *mut c_void);
                if hr_show == HRESULT_CANCELLED {
                    return Ok(None);
                }
                if hr_show < 0 {
                    return Err(format!("IFileDialog::Show failed: 0x{:08X}", hr_show as u32));
                }

                let get_result: extern "system" fn(*mut c_void, *mut *mut c_void) -> i32 =
                    std::mem::transmute(vtable_fn(dialog, 20));
                let mut shell_item: *mut c_void = null_mut();
                let hr_res = get_result(dialog, &mut shell_item);
                if hr_res < 0 || shell_item.is_null() {
                    return Ok(None);
                }

                let get_display_name: extern "system" fn(*mut c_void, u32, *mut *mut u16) -> i32 =
                    std::mem::transmute(vtable_fn(shell_item, 5));
                let mut psz_path: *mut u16 = null_mut();
                let hr_name = get_display_name(shell_item, SIGDN_FILESYSPATH, &mut psz_path);
                release_com(shell_item);
                if hr_name < 0 || psz_path.is_null() {
                    return Ok(None);
                }

                let mut len = 0usize;
                while *psz_path.add(len) != 0 {
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(psz_path, len);
                let path_str = OsString::from_wide(slice).to_string_lossy().trim().to_string();
                CoTaskMemFree(psz_path as *mut c_void);
                if path_str.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(path_str))
                }
            })();

            release_com(dialog);
            if should_uninit {
                CoUninitialize();
            }
            result
        })
        .join()
        .map_err(|_| "Folder dialog thread panicked".to_string())?
    }
}

#[tauri::command]
async fn pick_folder() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        return tauri::async_runtime::spawn_blocking(|| {
            win_folder_dialog::pick_folder("选择本地或 NAS 项目文件夹")
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[cfg(target_os = "windows")]
mod win_clipboard {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::{copy_nonoverlapping, null_mut};
    use std::time::Duration;

    const CF_HDROP: u32 = 15;
    const GMEM_MOVEABLE: u32 = 0x0002;
    const GMEM_ZEROINIT: u32 = 0x0040;
    const DROPEFFECT_COPY: u32 = 1;

    #[repr(C)]
    struct DropFiles {
        p_files: u32,
        pt_x: i32,
        pt_y: i32,
        f_nc: i32,
        f_wide: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(format: u32, h_mem: *mut c_void) -> *mut c_void;
        fn RegisterClipboardFormatW(lpsz_format: *const u16) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> *mut c_void;
        fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(h_mem: *mut c_void) -> i32;
        fn GlobalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    pub fn build_drop_files_payload(paths: &[&Path]) -> Vec<u8> {
        let mut wide: Vec<u16> = Vec::new();
        for p in paths {
            wide.extend(p.as_os_str().encode_wide());
            wide.push(0);
        }
        wide.push(0); // double-NUL terminator required by CF_HDROP

        let header = DropFiles {
            p_files: std::mem::size_of::<DropFiles>() as u32,
            pt_x: 0,
            pt_y: 0,
            f_nc: 0,
            f_wide: 1,
        };
        let header_size = std::mem::size_of::<DropFiles>();
        let mut buf = Vec::with_capacity(header_size + wide.len() * 2);
        let header_bytes = unsafe {
            std::slice::from_raw_parts(&header as *const DropFiles as *const u8, header_size)
        };
        buf.extend_from_slice(header_bytes);
        for u in wide {
            buf.extend_from_slice(&u.to_le_bytes());
        }
        buf
    }

    unsafe fn alloc_global_from_bytes(bytes: &[u8]) -> Result<*mut c_void, String> {
        let h_mem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len());
        if h_mem.is_null() {
            return Err("GlobalAlloc failed".to_string());
        }
        let ptr = GlobalLock(h_mem) as *mut u8;
        if ptr.is_null() {
            GlobalFree(h_mem);
            return Err("GlobalLock failed".to_string());
        }
        copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
        GlobalUnlock(h_mem);
        Ok(h_mem)
    }

    pub fn copy_files_to_clipboard(paths: &[&Path]) -> Result<(), String> {
        if paths.is_empty() {
            return Err("未指定要复制的文件".to_string());
        }
        let payload = build_drop_files_payload(paths);

        unsafe {
            let mut opened = false;
            for _ in 0..8 {
                if OpenClipboard(null_mut()) != 0 {
                    opened = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            if !opened {
                return Err("系统剪贴板正被其他程序占用，请稍后重试".to_string());
            }

            let res = (|| -> Result<(), String> {
                if EmptyClipboard() == 0 {
                    return Err("清空系统剪贴板失败".to_string());
                }
                let h_drop = alloc_global_from_bytes(&payload)?;
                if SetClipboardData(CF_HDROP, h_drop).is_null() {
                    GlobalFree(h_drop);
                    return Err("写入剪贴板文件对象失败".to_string());
                }

                // Mark DROPEFFECT_COPY so Explorer / WeChat / Office always paste as Copy (never Move)
                let fmt_name: Vec<u16> = "Preferred DropEffect\0".encode_utf16().collect();
                let fmt_id = RegisterClipboardFormatW(fmt_name.as_ptr());
                if fmt_id != 0 {
                    let effect_bytes = DROPEFFECT_COPY.to_le_bytes();
                    if let Ok(h_eff) = alloc_global_from_bytes(&effect_bytes) {
                        if SetClipboardData(fmt_id, h_eff).is_null() {
                            GlobalFree(h_eff);
                        }
                    }
                }
                Ok(())
            })();

            CloseClipboard();
            res
        }
    }
}

#[tauri::command]
fn copy_file_to_clipboard(target_path: String) -> Result<(), String> {
    let trimmed = target_path.trim();
    if trimmed.is_empty() {
        return Err("文件路径为空".to_string());
    }
    #[cfg(target_os = "windows")]
    let normalized = PathBuf::from(trimmed.replace('/', "\\"));
    #[cfg(not(target_os = "windows"))]
    let normalized = PathBuf::from(trimmed);

    if !normalized.exists() {
        return Err(format!("文件不存在: {}", normalized.display()));
    }
    let resolved = strip_verbatim_prefix(normalized.canonicalize().unwrap_or(normalized));

    #[cfg(target_os = "windows")]
    {
        win_clipboard::copy_files_to_clipboard(&[resolved.as_path()])
    }
    #[cfg(target_os = "macos")]
    {
        let escaped = resolved
            .to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"");
        let status = Command::new("osascript")
            .args([
                "-e",
                &format!("set the clipboard to (POSIX file \"{escaped}\")"),
            ])
            .status()
            .map_err(|e| e.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err("macOS 剪贴板写入文件失败".to_string())
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let uri = format!("file://{}\n", resolved.to_string_lossy());
        let try_cmd = |bin: &str, args: &[&str]| -> bool {
            if let Ok(mut child) = Command::new(bin)
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(uri.as_bytes());
                }
                return child.wait().map(|s| s.success()).unwrap_or(false);
            }
            false
        };
        if try_cmd("wl-copy", &["--type", "text/uri-list"])
            || try_cmd("xclip", &["-selection", "clipboard", "-t", "text/uri-list"])
        {
            Ok(())
        } else {
            Err("未检测到 wl-copy 或 xclip，无法复制文件到系统剪贴板".to_string())
        }
    }
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

fn is_app_origin(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "about" | "data" | "blob" => true,
        "http" | "https" => matches!(
            url.host_str(),
            Some("tauri.localhost") | Some("localhost") | Some("127.0.0.1")
        ),
        _ => false,
    }
}

fn open_url_in_default_browser(url: &str) {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        let _ = win_shell::open_target(trimmed);
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(trimmed).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(trimmed).spawn();
    }
}

#[tauri::command]
fn set_webview_zoom(window: tauri::WebviewWindow, scale: f64) -> Result<(), String> {
    let clamped = scale.clamp(0.8, 1.45);
    window.set_zoom(clamped).map_err(|e| e.to_string())
}

fn start_daemon_watchdog(
    child_slot: Arc<Mutex<Option<Child>>>,
    exiting: Arc<AtomicBool>,
    port: u16,
) {
    std::thread::spawn(move || {
        let mut consecutive_failures: u32 = 0;
        loop {
            let sleep_secs = match consecutive_failures {
                0 => 3,
                1 => 4,
                2 => 6,
                _ => 10,
            };
            for _ in 0..(sleep_secs * 5) {
                if exiting.load(Ordering::SeqCst) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            if exiting.load(Ordering::SeqCst) {
                return;
            }

            let mut managed_exited = false;
            if let Ok(mut guard) = child_slot.lock() {
                if let Some(child) = guard.as_mut() {
                    if let Ok(Some(_status)) = child.try_wait() {
                        *guard = None;
                        managed_exited = true;
                    }
                }
            }

            if !managed_exited && is_port_open(port) {
                consecutive_failures = 0;
                continue;
            }

            if exiting.load(Ordering::SeqCst) {
                return;
            }

            if !is_port_open(port) {
                match spawn_daemon_if_needed(port) {
                    Some(new_child) => {
                        if let Ok(mut guard) = child_slot.lock() {
                            if exiting.load(Ordering::SeqCst) {
                                let mut c = new_child;
                                let _ = c.kill();
                                return;
                            }
                            *guard = Some(new_child);
                        }
                        consecutive_failures = if is_port_open(port) {
                            0
                        } else {
                            consecutive_failures.saturating_add(1)
                        };
                    }
                    None => {
                        consecutive_failures = if is_port_open(port) {
                            0
                        } else {
                            consecutive_failures.saturating_add(1)
                        };
                    }
                }
            }
        }
    });
}

pub fn run() {
    let port: u16 = std::env::var("MYHARNESS_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(47821);

    let child = spawn_daemon_if_needed(port);
    let child_slot = Arc::new(Mutex::new(child));
    let exiting = Arc::new(AtomicBool::new(false));
    start_daemon_watchdog(Arc::clone(&child_slot), Arc::clone(&exiting), port);

    let external_link_guard = tauri::plugin::Builder::<tauri::Wry>::new("external-link-guard")
        .on_navigation(|_webview, url| {
            if is_app_origin(url) {
                return true;
            }
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                open_url_in_default_browser(url.as_str());
                return false;
            }
            true
        })
        .build();

    let app = tauri::Builder::default()
        .plugin(external_link_guard)
        .manage(DaemonState {
            child: child_slot,
            exiting,
            port,
        })
        .invoke_handler(tauri::generate_handler![
            get_daemon_url,
            open_in_ide,
            open_external_path,
            reveal_in_explorer,
            copy_file_to_clipboard,
            pick_folder,
            exit_app,
            set_webview_zoom
        ])
        .build(tauri::generate_context!())
        .expect("error while building MyHarness desktop app");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<DaemonState>();
            state.exiting.store(true, Ordering::SeqCst);
            let exited_gracefully = request_graceful_daemon_shutdown(state.port);
            if let Ok(mut guard) = state.child.lock() {
                if let Some(mut c) = guard.take() {
                    if !exited_gracefully || c.try_wait().ok().flatten().is_none() {
                        log_process_kill_audit(c.id(), "child.kill", "tauri:app-exit-fallback");
                        let _ = c.kill();
                    }
                }
            };
        }
    });
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::win_clipboard::build_drop_files_payload;
    use std::path::Path;

    #[test]
    fn builds_valid_unicode_cf_hdrop_payload() {
        let p = Path::new(r"D:\Works\报告\图1.png");
        let bytes = build_drop_files_payload(&[p]);
        // DROPFILES header is 20 bytes: pFiles=20, fWide=1
        assert!(bytes.len() > 24);
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 20);
        assert_eq!(i32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);
        // Must end with UTF-16LE double NUL (4 zero bytes)
        assert_eq!(&bytes[bytes.len() - 4..], &[0u8, 0, 0, 0]);
        // Decoded UTF-16 path matches verbatim
        let utf16: Vec<u16> = bytes[20..bytes.len() - 4]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(String::from_utf16(&utf16).unwrap(), r"D:\Works\报告\图1.png");
    }
}
