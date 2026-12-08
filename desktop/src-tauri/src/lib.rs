use serde::Deserialize;
use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
    JobObjectExtendedLimitInformation, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

#[derive(Default)]
struct ServerRuntime {
    ready: bool,
    terminated: bool,
    closing: bool,
    port: Option<u16>,
    token: Option<String>,
    pid: Option<u32>,
    log_path: Option<PathBuf>,
}

#[cfg(windows)]
struct JobGuard(HANDLE);

#[cfg(windows)]
impl Drop for JobGuard {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_null() {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
// HANDLE is only stored for lifetime management and closed in Drop.
unsafe impl Send for JobGuard {}
#[cfg(windows)]
// HANDLE is only stored for lifetime management and closed in Drop.
unsafe impl Sync for JobGuard {}

#[derive(Default)]
struct AppState {
    runtime: Mutex<ServerRuntime>,
    child: Mutex<Option<CommandChild>>,
    #[cfg(windows)]
    job: Mutex<Option<JobGuard>>,
}

#[derive(Deserialize)]
struct ReadyPayload {
    port: u16,
    token: String,
}

#[derive(Deserialize, Default)]
struct ActivityPayload {
    #[serde(default)]
    #[allow(dead_code)]
    activeTurns: u64,
    #[serde(default)]
    #[allow(dead_code)]
    runningTasks: u64,
    #[serde(default)]
    #[allow(dead_code)]
    runningShells: u64,
}

fn append_log(path: &Path, text: &str) {
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(text.as_bytes());
    }
}

fn os_home_dir() -> PathBuf {
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home);
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if !profile.trim().is_empty() {
            return PathBuf::from(profile);
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn read_http_json(
    port: u16,
    path: &str,
    method: &str,
    token: &str,
) -> Result<String, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream =
        TcpStream::connect_timeout(&addr, Duration::from_secs(2)).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;
    let body = "";
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\nContent-Length: {len}\r\n\r\n{body}",
        len = body.len()
    );
    stream
        .write_all(req.as_bytes())
        .and_then(|_| stream.flush())
        .map_err(|e| e.to_string())?;
    let mut raw = String::new();
    stream.read_to_string(&mut raw).map_err(|e| e.to_string())?;
    let split = raw
        .split_once("\r\n\r\n")
        .ok_or_else(|| "invalid HTTP response".to_string())?;
    let status = split.0.lines().next().unwrap_or_default();
    if !status.contains(" 200 ") {
        return Err(format!("http status not ok: {status}"));
    }
    Ok(split.1.to_string())
}

fn fetch_activity(port: u16, token: &str) -> Result<ActivityPayload, String> {
    let body = read_http_json(port, "/api/activity", "GET", token)?;
    serde_json::from_str::<ActivityPayload>(&body).map_err(|e| e.to_string())
}

fn post_shutdown(port: u16, token: &str) -> Result<(), String> {
    let _ = read_http_json(port, "/api/shutdown", "POST", token)?;
    Ok(())
}

fn tail_log(path: &Path, max_lines: usize) -> String {
    let file = match fs::File::open(path) {
        Ok(v) => v,
        Err(_) => return String::new(),
    };
    let reader = BufReader::new(file);
    let mut q = VecDeque::new();
    for line in reader.lines().flatten() {
        q.push_back(line);
        if q.len() > max_lines {
            q.pop_front();
        }
    }
    q.into_iter().collect::<Vec<_>>().join("\n")
}

fn set_main_status(app: &tauri::AppHandle, status: &str, percent: u8) {
    if let Some(window) = app.get_webview_window("main") {
        let escaped = serde_json::to_string(status).unwrap_or_else(|_| "\"正在启动服务…\"".to_string());
        let _ = window.eval(
            format!("window.__iaSetStatus && window.__iaSetStatus({escaped}, {percent});").as_str(),
        );
    }
}

fn show_error(app: &tauri::AppHandle, message: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let escaped = serde_json::to_string(message).unwrap_or_else(|_| "\"启动失败\"".to_string());
        let _ = window.eval(format!("window.__iaSetError && window.__iaSetError({escaped});").as_str());
    }
}

fn kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .creation_flags(0x08000000)
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .status();
        return;
    }
    #[cfg(not(windows))]
    {
        // macOS lacks Job Objects, so macOS/Linux rely on graceful shutdown first, then kill fallback.
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status();
        thread::sleep(Duration::from_millis(150));
        let _ = Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .status();
    }
}

#[cfg(windows)]
fn create_job_object_for_pid(pid: u32) -> Option<JobGuard> {
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &mut info as *mut _ as *mut _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            CloseHandle(job);
            return None;
        }
        let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
        if process.is_null() {
            CloseHandle(job);
            return None;
        }
        let assigned = AssignProcessToJobObject(job, process);
        CloseHandle(process);
        if assigned == 0 {
            CloseHandle(job);
            return None;
        }
        Some(JobGuard(job))
    }
}

fn setup_sidecar(app: &tauri::App, state: Arc<AppState>) -> tauri::Result<()> {
    let app_handle = app.handle().clone();
    let app_data_dir = app.path().app_data_dir()?;
    fs::create_dir_all(&app_data_dir)?;
    let resource_dir = app.path().resource_dir()?;
    let web_dir = resource_dir.join("web");
    let home_dir = os_home_dir();
    let log_path = app_data_dir.join("server.log");

    {
        let mut runtime = state.runtime.lock().expect("lock runtime");
        runtime.log_path = Some(log_path.clone());
    }

    let mut command = app.shell().sidecar("infinity-agent-server")?;
    command = command
        .env("IA_DESKTOP", "1")
        .env("IA_PORT", "0")
        .env("IA_NO_BROWSER", "1")
        .env("IA_HOME", app_data_dir.to_string_lossy().to_string())
        .env("IA_WEB_DIR", web_dir.to_string_lossy().to_string())
        .current_dir(home_dir);

    let (mut rx, child) = command.spawn()?;
    let child_pid = child.pid();

    {
        let mut runtime = state.runtime.lock().expect("lock runtime");
        runtime.pid = Some(child_pid);
        runtime.terminated = false;
        runtime.ready = false;
    }
    {
        let mut slot = state.child.lock().expect("lock child");
        *slot = Some(child);
    }
    set_main_status(&app_handle, "正在启动服务…", 20);

    #[cfg(windows)]
    if let Some(job) = create_job_object_for_pid(child_pid) {
        let mut slot = state.job.lock().expect("job lock");
        *slot = Some(job);
    }

    let state_for_events = state.clone();
    let app_for_events = app_handle.clone();
    let log_for_events = log_path.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(line) => {
                    let text = String::from_utf8_lossy(&line).to_string();
                    append_log(&log_for_events, &text);
                    for row in text.lines() {
                        if let Some(payload) = row.strip_prefix("IA_READY ") {
                            if let Ok(ready) = serde_json::from_str::<ReadyPayload>(payload) {
                                {
                                    let mut runtime = state_for_events.runtime.lock().expect("lock runtime");
                                    runtime.ready = true;
                                    runtime.port = Some(ready.port);
                                    runtime.token = Some(ready.token.clone());
                                }
                                set_main_status(&app_for_events, "服务已就绪，正在加载界面…", 60);
                                if let Some(window) = app_for_events.get_webview_window("main") {
                                    let url = format!("http://127.0.0.1:{}/?token={}", ready.port, ready.token);
                                    if let Ok(parsed) = url::Url::parse(&url) {
                                        let _ = window.navigate(parsed);
                                    }
                                }
                            }
                        }
                    }
                }
                CommandEvent::Stderr(line) => {
                    append_log(&log_for_events, &String::from_utf8_lossy(&line));
                }
                CommandEvent::Error(message) => {
                    append_log(&log_for_events, &format!("sidecar error: {message}\n"));
                }
                CommandEvent::Terminated(payload) => {
                    append_log(&log_for_events, &format!("sidecar terminated: {:?}\n", payload.code));
                    let mut runtime = state_for_events.runtime.lock().expect("lock runtime");
                    runtime.terminated = true;
                }
                _ => {}
            }
        }

        let (ready, path) = {
            let runtime = state_for_events.runtime.lock().expect("lock runtime");
            (runtime.ready, runtime.log_path.clone())
        };
        if !ready {
            let tail = path
                .as_ref()
                .map(|p| tail_log(p, 40))
                .unwrap_or_else(String::new);
            show_error(
                &app_for_events,
                &format!("服务启动失败 / Server failed before ready.\n\n{tail}"),
            );
        }
    });

    let state_for_timeout = state.clone();
    let app_for_timeout = app_handle.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(30));
        let (ready, terminated, path) = {
            let runtime = state_for_timeout.runtime.lock().expect("lock runtime");
            (runtime.ready, runtime.terminated, runtime.log_path.clone())
        };
        if ready || terminated {
            return;
        }
        force_kill_sidecar(&state_for_timeout);
        let tail = path
            .as_ref()
            .map(|p| tail_log(p, 40))
            .unwrap_or_else(String::new);
        show_error(
            &app_for_timeout,
            &format!("30s 内未收到 IA_READY / No IA_READY within 30 seconds.\n\n{tail}"),
        );
    });

    Ok(())
}

fn close_with_shutdown(app: tauri::AppHandle, state: Arc<AppState>) {
    let (ready, port, token) = {
        let mut runtime = state.runtime.lock().expect("lock runtime");
        if runtime.closing {
            return;
        }
        runtime.closing = true;
        (runtime.ready, runtime.port, runtime.token.clone())
    };

    if !ready {
        force_kill_sidecar(&state);
        app.exit(0);
        return;
    }

    let port = match port {
        Some(v) => v,
        None => {
            force_kill_sidecar(&state);
            app.exit(0);
            return;
        }
    };
    let token = match token {
        Some(v) => v,
        None => {
            force_kill_sidecar(&state);
            app.exit(0);
            return;
        }
    };

    let activity = fetch_activity(port, &token).unwrap_or_default();
    let running_count = activity.activeTurns + activity.runningTasks + activity.runningShells;
    let busy = running_count > 0;
    if busy {
        let prompt = format!("还有 {running_count} 个任务/命令在运行，关闭会中断它们。确定退出？");
        let confirmed = app
            .dialog()
            .message(prompt)
            .title("Infinity Agent")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show();
        if !confirmed {
            let mut runtime = state.runtime.lock().expect("lock runtime");
            runtime.closing = false;
            return;
        }
    }

    let _ = post_shutdown(port, &token);
    let start = Instant::now();
    loop {
        let terminated = {
            let runtime = state.runtime.lock().expect("lock runtime");
            runtime.terminated
        };
        if terminated || start.elapsed() >= Duration::from_secs(5) {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }

    let terminated = {
        let runtime = state.runtime.lock().expect("lock runtime");
        runtime.terminated
    };
    if !terminated {
        force_kill_sidecar(&state);
    }

    app.exit(0);
}

fn install_close_guard(app: &tauri::App, state: Arc<AppState>) {
    if let Some(window) = app.get_webview_window("main") {
        let app_handle = app.handle().clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let app_handle_clone = app_handle.clone();
                let state_clone = state.clone();
                thread::spawn(move || {
                    close_with_shutdown(app_handle_clone, state_clone);
                });
            }
        });
    }
}

fn force_kill_sidecar(state: &Arc<AppState>) {
    let pid = {
        let runtime = state.runtime.lock().expect("lock runtime");
        runtime.pid
    };
    #[cfg(windows)]
    if let Some(pid) = pid {
        kill_pid(pid);
    }
    let child = {
        let mut child_slot = state.child.lock().expect("lock child");
        child_slot.take()
    };
    if let Some(child) = child {
        let _ = child.kill();
    }
    #[cfg(not(windows))]
    if let Some(pid) = pid {
        kill_pid(pid);
    }
}

pub fn run() {
    let state = Arc::new(AppState::default());
    let state_for_setup = state.clone();
    let state_for_events = state.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .setup(move |app| {
            setup_sidecar(app, state_for_setup.clone())?;
            install_close_guard(app, state_for_setup.clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri app")
        .run(move |_app, event| {
            match event {
                RunEvent::ExitRequested { .. } | RunEvent::Exit => {
                    force_kill_sidecar(&state_for_events);
                }
                _ => {}
            }
        });
}
