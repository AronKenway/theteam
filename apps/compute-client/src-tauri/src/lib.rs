use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;

struct DaemonState {
    child: Mutex<Option<Child>>,
    port: u16,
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

fn clean_path(path: PathBuf) -> PathBuf {
    strip_verbatim_prefix(path.canonicalize().unwrap_or(path))
}

fn is_port_open(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_ok()
}

fn http_get_local_body(port: u16, path: &str) -> Option<String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(250)).ok()?;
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

fn request_graceful_daemon_shutdown(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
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
    for _ in 0..30 {
        if !is_port_open(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    !is_port_open(port)
}

fn terminate_stale_daemon_if_mismatched(port: u16) {
    let expected_ver = env!("CARGO_PKG_VERSION");
    let Some(health_body) = http_get_local_body(port, "/api/health") else {
        return;
    };
    if !health_body.contains("\"theteam-compute\"") {
        return;
    }
    if extract_json_string(&health_body, "version").as_deref() == Some(expected_ver) {
        return;
    }
    if request_graceful_daemon_shutdown(port) {
        return;
    }
    let Some(pid) = extract_json_u32(&health_body, "pid") else {
        return;
    };
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    #[cfg(not(target_os = "windows"))]
    {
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

fn resolve_server_entry() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for rel in ["core/compute-server.mjs", "bundled/core/compute-server.mjs"] {
                let p = exe_dir.join(rel);
                if p.exists() {
                    return Some(clean_path(p));
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let mut cursor = Some(cwd.as_path());
        for _ in 0..5 {
            if let Some(dir) = cursor {
                let dev_dist = dir.join("packages/core/dist/compute-client-entry.js");
                if dev_dist.exists() {
                    return Some(clean_path(dev_dist));
                }
                let bundled = dir.join("apps/compute-client/src-tauri/bundled/core/compute-server.mjs");
                if bundled.exists() {
                    return Some(clean_path(bundled));
                }
                cursor = dir.parent();
            }
        }
    }
    None
}

fn resolve_node_binary() -> PathBuf {
    let bin_name = if cfg!(target_os = "windows") { "node.exe" } else { "node" };
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for rel in [
                format!("runtime/{bin_name}"),
                format!("bundled/runtime/{bin_name}"),
            ] {
                let p = exe_dir.join(rel);
                if p.exists() {
                    return clean_path(p);
                }
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        for fallback in [
            PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
            PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"),
        ] {
            if fallback.exists() {
                return fallback;
            }
        }
    }
    PathBuf::from(bin_name)
}

fn spawn_compute_daemon(port: u16) -> Option<Child> {
    if is_port_open(port) {
        terminate_stale_daemon_if_mismatched(port);
        if is_port_open(port) {
            return None;
        }
    }
    let entry = resolve_server_entry()?;
    let node_bin = resolve_node_binary();

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&entry)
        .env("THETEAM_COMPUTE_PORT", port.to_string())
        .env("THETEAM_COMPUTE_VERSION", env!("CARGO_PKG_VERSION"))
        .stdout(Stdio::null());

    let stderr_stdio = std::env::var("APPDATA")
        .ok()
        .map(|app_data| PathBuf::from(&app_data).join("theteam-compute"))
        .and_then(|dir| {
            let _ = std::fs::create_dir_all(&dir);
            let log_path = dir.join("compute-daemon.log");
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

    if let Some(parent) = entry.parent() {
        if parent.exists() {
            cmd.current_dir(clean_path(parent.to_path_buf()));
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().ok()?;
    for _ in 0..40 {
        if is_port_open(port) {
            break;
        }
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Some(child)
}

#[tauri::command]
fn get_compute_daemon_url(state: tauri::State<'_, DaemonState>) -> String {
    format!("http://127.0.0.1:{}", state.port)
}

#[tauri::command]
async fn ensure_compute_daemon(state: tauri::State<'_, DaemonState>) -> Result<String, String> {
    let port = state.port;
    if is_port_open(port) {
        return Ok(format!("http://127.0.0.1:{port}"));
    }
    let respawned = tauri::async_runtime::spawn_blocking(move || spawn_compute_daemon(port))
        .await
        .map_err(|e| e.to_string())?;
    if let Some(new_child) = respawned {
        if let Ok(mut guard) = state.child.lock() {
            *guard = Some(new_child);
        }
    }
    if is_port_open(port) {
        Ok(format!("http://127.0.0.1:{port}"))
    } else {
        Err(format!("本机算力桥服务 (127.0.0.1:{port}) 未能成功启动，请查看 %APPDATA%\\theteam-compute\\compute-daemon.log"))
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
        tauri::async_runtime::spawn_blocking(|| {
            win_folder_dialog::pick_folder("选择要同步到算力机或存储中转的文件夹")
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg(target_os = "windows")]
fn open_url_windows_shell_execute(url: &str) -> Result<(), String> {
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

    let op: Vec<u16> = OsStr::new("open").encode_wide().chain(std::iter::once(0)).collect();
    let target: Vec<u16> = OsStr::new(url).encode_wide().chain(std::iter::once(0)).collect();
    let rc = unsafe { ShellExecuteW(std::ptr::null_mut(), op.as_ptr(), target.as_ptr(), null(), null(), 1) };
    if rc > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW failed with code {rc}"))
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) {
        return Err("Only http(s) or mailto URLs are allowed".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        return open_url_windows_shell_execute(trimmed);
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(trimmed).spawn().map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open").arg(trimmed).spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let port: u16 = std::env::var("THETEAM_COMPUTE_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(47980);

    // Spawn BEFORE Tauri creates/shows the Win32 window so the GUI message loop is never blocked.
    let child = spawn_compute_daemon(port);

    tauri::Builder::default()
        .manage(DaemonState {
            child: Mutex::new(child),
            port,
        })
        .invoke_handler(tauri::generate_handler![
            get_compute_daemon_url,
            ensure_compute_daemon,
            pick_folder,
            exit_app,
            open_external_url
        ])
        .build(tauri::generate_context!())
        .expect("error while building The Team Compute")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<DaemonState>() {
                    if let Ok(mut guard) = state.child.lock() {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_windows_verbatim_prefixes() {
        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                strip_verbatim_prefix(PathBuf::from(r"\\?\C:\Users\Test\core\compute-server.mjs")),
                PathBuf::from(r"C:\Users\Test\core\compute-server.mjs")
            );
            assert_eq!(
                strip_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\file.mjs")),
                PathBuf::from(r"\\server\share\file.mjs")
            );
        }
        assert_eq!(
            strip_verbatim_prefix(PathBuf::from("normal/path/file.mjs")),
            PathBuf::from("normal/path/file.mjs")
        );
    }
}
