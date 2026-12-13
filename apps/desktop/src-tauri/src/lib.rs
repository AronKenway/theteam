use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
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

#[tauri::command]
fn open_in_ide(target_path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let code_res = Command::new("cmd")
            .args(["/C", "code", &target_path])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        if code_res.is_ok() {
            return Ok(());
        }
        Command::new("explorer")
            .arg(&target_path)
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
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let normalized = target_path.replace('/', "\\");
        Command::new("cmd")
            .args(["/C", "start", "", &normalized])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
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

#[tauri::command]
async fn pick_folder() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择本地 Windows 项目文件夹'
$dlg.UseDescriptionForTitle = $true
$dlg.ShowNewFolderButton = $true
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'CenterScreen'
$res = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.SelectedPath
}
"#;
        let output = tauri::async_runtime::spawn_blocking(move || {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            Command::new("powershell")
                .args(["-NoProfile", "-STA", "-Command", script])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;

        let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if selected.is_empty() {
            return Ok(None);
        }
        return Ok(Some(selected));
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
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let _ = Command::new("cmd")
            .args(["/C", "start", "", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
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
            if let Ok(mut guard) = state.child.lock() {
                if let Some(mut c) = guard.take() {
                    let _ = c.kill();
                }
            };
        }
    });
}
