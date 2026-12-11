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

fn is_port_open(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

fn resolve_server_entry(app: &tauri::App) -> Option<PathBuf> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        for rel in ["core/compute-server.mjs", "bundled/core/compute-server.mjs"] {
            let p = resource_dir.join(rel);
            if p.exists() {
                return Some(p);
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for rel in ["core/compute-server.mjs", "bundled/core/compute-server.mjs"] {
                let p = exe_dir.join(rel);
                if p.exists() {
                    return Some(p);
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
                    return Some(dev_dist);
                }
                let bundled = dir.join("apps/compute-client/src-tauri/bundled/core/compute-server.mjs");
                if bundled.exists() {
                    return Some(bundled);
                }
                cursor = dir.parent();
            }
        }
    }
    None
}

fn resolve_node_binary(app: &tauri::App) -> PathBuf {
    let bin_name = if cfg!(target_os = "windows") { "node.exe" } else { "node" };
    if let Ok(resource_dir) = app.path().resource_dir() {
        for rel in [
            format!("runtime/{bin_name}"),
            format!("bundled/runtime/{bin_name}"),
        ] {
            let p = resource_dir.join(rel);
            if p.exists() {
                return p;
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let p = exe_dir.join("runtime").join(bin_name);
            if p.exists() {
                return p;
            }
        }
    }
    PathBuf::from(bin_name)
}

fn spawn_compute_daemon(app: &tauri::App, port: u16) -> Option<Child> {
    if is_port_open(port) {
        return None;
    }
    let entry = resolve_server_entry(app)?;
    let node_bin = resolve_node_binary(app);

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
            cmd.current_dir(parent);
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().ok()?;
    for _ in 0..60 {
        if is_port_open(port) {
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
async fn pick_folder() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择要同步到算力机的本地项目文件夹'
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
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if text.is_empty() {
            Ok(None)
        } else {
            Ok(Some(text))
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let port: u16 = std::env::var("THETEAM_COMPUTE_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(47980);

    tauri::Builder::default()
        .setup(move |app| {
            let child = spawn_compute_daemon(app, port);
            app.manage(DaemonState {
                child: Mutex::new(child),
                port,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_compute_daemon_url, pick_folder])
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
