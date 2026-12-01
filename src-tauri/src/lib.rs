mod attachment;
mod geometry;
mod io_utils;
mod monitors;
#[cfg(target_os = "macos")]
mod platform_macos;
#[cfg(windows)]
mod platform_win;
mod poller;
mod state;
mod windows;

use crate::attachment::{
    attach_target_to_window_under_point, detach_all_window_attachments, detach_target_window,
    AttachmentTrackerState,
};
use crate::geometry::{
    emit_safe_area_insets, fit_overlay_window_to_monitor, refit_overlay_if_mismatched,
};
use crate::io_utils::{decode_base64, is_allowed_external_url, pick_unique_file_path};
use crate::monitors::{enumerate_monitors, resolve_main_monitor};
use crate::state::{
    apply_window_theme, handle_system_theme_update, lock_hit_state, AppOverlayState, HitState,
    ViewportHitState,
};
use crate::windows::{
    bring_surface_to_front, destroy_surface_window, disable_window_transitions, end_surface_drag,
    focus_window, get_monitors, get_safe_area_insets, handle_linked_new_window,
    is_any_app_window_focused, set_always_on_top, set_click_through, set_drag_active,
    set_multi_monitor_enabled, set_overlay_window_mode, set_surface_bounds, set_surface_title,
    set_surface_visible, start_surface_drag, update_hit_regions, viewport_ready,
};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
#[cfg(any(windows, target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    window::Color, AppHandle, Emitter, Manager, State, Theme, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_deep_link::DeepLinkExt;

#[derive(Default)]
struct PendingDeepLinks(Mutex<(bool, Vec<String>)>);

fn is_deep_link_arg(arg: &str) -> bool {
    arg.trim().to_ascii_lowercase().starts_with("penpaanywhere://")
}

fn dispatch_or_queue_deep_links(app: &AppHandle, urls: Vec<String>) {
    let filtered: Vec<String> = urls
        .into_iter()
        .map(|u| u.trim().to_string())
        .filter(|u| is_deep_link_arg(u))
        .collect();
    if filtered.is_empty() {
        return;
    }
    let state = app.state::<PendingDeepLinks>();
    let should_emit = if let Ok(mut guard) = state.0.lock() {
        if guard.0 {
            true
        } else {
            guard.1.extend(filtered.clone());
            false
        }
    } else {
        true
    };
    if should_emit {
        for url in filtered {
            let _ = app.emit_to("main", "deep-link-open", url);
        }
    }
}

const BUNDLED_USERSCRIPT: &str = include_str!("../../public/penpaanywhere.user.js");

struct ActiveUserscriptServer {
    port: u16,
    stop_flag: Arc<AtomicBool>,
}

#[derive(Default)]
struct UserscriptServerState(Mutex<Option<ActiveUserscriptServer>>);

#[tauri::command]
fn get_userscript_server_url(state: State<'_, UserscriptServerState>) -> Option<String> {
    let guard = state.0.lock().ok()?;
    guard
        .as_ref()
        .map(|srv| format!("http://127.0.0.1:{}/penpaanywhere.user.js", srv.port))
}

#[tauri::command]
fn start_userscript_server(state: State<'_, UserscriptServerState>) -> Result<String, String> {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    {
        let guard = state.0.lock().map_err(|_| "userscript server lock poisoned".to_string())?;
        if let Some(existing) = guard.as_ref() {
            let url = format!("http://127.0.0.1:{}/penpaanywhere.user.js", existing.port);
            open_external_url(url.clone())?;
            return Ok(url);
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;

    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_for_thread = Arc::clone(&stop_flag);

    std::thread::spawn(move || {
        let body = BUNDLED_USERSCRIPT.as_bytes();
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/javascript; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            body.len()
        );
        while !stop_for_thread.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                    let mut req_buf = [0u8; 1024];
                    let _ = stream.read(&mut req_buf);
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(body);
                    let _ = stream.flush();
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(40));
                }
                Err(_) => break,
            }
        }
    });

    {
        let mut guard = state.0.lock().map_err(|_| "userscript server lock poisoned".to_string())?;
        *guard = Some(ActiveUserscriptServer { port, stop_flag });
    }

    let url = format!("http://127.0.0.1:{port}/penpaanywhere.user.js");
    open_external_url(url.clone())?;
    Ok(url)
}

#[tauri::command]
fn stop_userscript_server(state: State<'_, UserscriptServerState>) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|_| "userscript server lock poisoned".to_string())?;
    if let Some(active) = guard.take() {
        active.stop_flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
fn consume_pending_deep_links(state: State<'_, PendingDeepLinks>) -> Vec<String> {
    if let Ok(mut guard) = state.0.lock() {
        guard.0 = true;
        std::mem::take(&mut guard.1)
    } else {
        Vec::new()
    }
}

#[tauri::command]
fn set_window_theme(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    mode: String,
    dark: bool,
) -> Result<(), String> {
    let normalized = match mode.as_str() {
        "dark" | "light" => mode,
        _ => "auto".to_string(),
    };
    let is_overlay = {
        let mut guard = lock_hit_state(&state.0)?;
        guard.window_theme_mode = normalized.clone();
        guard.window_is_dark = dark;
        guard.is_overlay_mode
    };
    if let Some(main_win) = app.get_webview_window("main") {
        apply_window_theme(&main_win, &normalized, dark, is_overlay);
    }
    Ok(())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !is_allowed_external_url(trimmed) {
        return Err("URL scheme not allowed".to_string());
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let op: Vec<u16> = "open\0".encode_utf16().collect();
        let target: Vec<u16> = trimmed.encode_utf16().chain(std::iter::once(0)).collect();
        let ret = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        if ret <= 32 {
            return Err(format!("ShellExecuteW failed with code {ret}"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn save_download_file(
    app: AppHandle,
    filename: String,
    base64_data: String,
) -> Result<String, String> {
    let bytes = decode_base64(&base64_data)?;
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().desktop_dir())
        .or_else(|_| app.path().document_dir())
        .or_else(|_| app.path().home_dir())
        .map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let target = pick_unique_file_path(&dir, &filename);
    std::fs::write(&target, bytes).map_err(|e| e.to_string())?;
    Ok(target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&filename)
        .to_string())
}

#[tauri::command]
fn close_app(app: AppHandle) -> Result<(), String> {
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn is_debug_build() -> bool {
    cfg!(debug_assertions)
}

#[tauri::command]
fn toggle_devtools(
    app: AppHandle,
    window: WebviewWindow,
    target_label: Option<String>,
) -> Result<bool, String> {
    #[cfg(debug_assertions)]
    {
        let label = target_label
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| window.label().to_string());
        let target = app
            .get_webview_window(&label)
            .ok_or_else(|| format!("target window '{label}' not found"))?;
        if target.is_devtools_open() {
            target.close_devtools();
        } else {
            target.open_devtools();
        }
        Ok(true)
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = (app, window, target_label);
        Ok(false)
    }
}

#[tauri::command]
fn get_system_theme(window: WebviewWindow) -> String {
    #[cfg(windows)]
    let is_dark = platform_win::read_windows_apps_dark()
        .unwrap_or_else(|| matches!(window.theme(), Ok(Theme::Dark)));
    #[cfg(target_os = "macos")]
    let is_dark = platform_macos::read_macos_apps_dark()
        .unwrap_or_else(|| matches!(window.theme(), Ok(Theme::Dark)));
    #[cfg(not(any(windows, target_os = "macos")))]
    let is_dark = matches!(window.theme(), Ok(Theme::Dark));

    if is_dark {
        "dark".to_string()
    } else {
        "light".to_string()
    }
}

#[tauri::command]
fn get_system_accent_color() -> Option<String> {
    #[cfg(windows)]
    {
        platform_win::read_windows_accent_hex()
    }
    #[cfg(target_os = "macos")]
    {
        platform_macos::read_macos_accent_hex()
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        None
    }
}

#[tauri::command]
fn set_tray_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("main-tray") {
        tray.set_visible(visible).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut initial_viewports = HashMap::new();
    initial_viewports.insert(
        "main".to_string(),
        ViewportHitState {
            auto_passthrough: true,
            initialized: false,
            ..Default::default()
        },
    );

    let shared_state = Arc::new(Mutex::new(HitState {
        is_overlay_mode: true,
        always_on_top: true,
        window_theme_mode: "auto".to_string(),
        window_is_dark: true,
        viewports: initial_viewports,
        ..Default::default()
    }));

    let state_for_setup = Arc::clone(&shared_state);

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = main_win.unminimize();
                let _ = main_win.show();
                let _ = main_win.set_focus();
            }
            let urls: Vec<String> = args.into_iter().filter(|a| is_deep_link_arg(a)).collect();
            if !urls.is_empty() {
                dispatch_or_queue_deep_links(app, urls);
            } else {
                let _ = app.emit_to("main", "second-instance-activated", ());
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .manage(AppOverlayState(shared_state))
        .manage(AttachmentTrackerState::default())
        .manage(PendingDeepLinks::default())
        .manage(UserscriptServerState::default())
        .invoke_handler(tauri::generate_handler![
            set_click_through,
            set_always_on_top,
            set_overlay_window_mode,
            set_window_theme,
            open_external_url,
            save_download_file,
            update_hit_regions,
            set_drag_active,
            get_system_theme,
            get_system_accent_color,
            get_safe_area_insets,
            close_app,
            is_debug_build,
            toggle_devtools,
            get_monitors,
            set_multi_monitor_enabled,
            viewport_ready,
            set_surface_bounds,
            set_surface_visible,
            bring_surface_to_front,
            set_surface_title,
            destroy_surface_window,
            start_surface_drag,
            end_surface_drag,
            is_any_app_window_focused,
            focus_window,
            set_tray_visible,
            attach_target_to_window_under_point,
            detach_target_window,
            detach_all_window_attachments,
            consume_pending_deep_links,
            get_userscript_server_url,
            start_userscript_server,
            stop_userscript_server
        ])
        .setup(move |app| {
            let app_handle = app.handle().clone();

            // Build `main` manually ("create": false in tauri.conf.json) so we can attach
            // `.on_new_window(handle_linked_new_window)` for same-renderer linked windows.
            let win_cfg = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or_else(|| "missing 'main' window config in tauri.conf.json".to_string())?;

            let app_for_new_win = app_handle.clone();
            let state_for_new_win = Arc::clone(&state_for_setup);
            let window = WebviewWindowBuilder::from_config(&app_handle, &win_cfg)?
                .disable_drag_drop_handler()
                .on_new_window(move |url, features| {
                    handle_linked_new_window(&app_for_new_win, &state_for_new_win, url, features)
                })
                .build()?;

            // Snapshot initial monitor topology and launch monitor.
            #[cfg(windows)]
            let launch_id = platform_win::detect_launch_monitor_id();
            #[cfg(target_os = "macos")]
            let launch_id = {
                let raw = enumerate_monitors(&app_handle, None, &[]);
                platform_macos::detect_launch_monitor_id(&raw)
            };
            #[cfg(not(any(windows, target_os = "macos")))]
            let launch_id: Option<String> = None;

            let initial_monitors = enumerate_monitors(&app_handle, launch_id.as_deref(), &[]);
            let resolved_main = resolve_main_monitor(&initial_monitors, launch_id.as_deref());
            if let Ok(mut guard) = state_for_setup.lock() {
                guard.launch_monitor_id = launch_id;
                guard.main_monitor_id = resolved_main.as_ref().map(|m| m.id.clone());
                guard.monitors = initial_monitors;
            }

            let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
            let _ = window.set_shadow(false);
            let _ = window.set_maximizable(false);
            let _ = window.set_resizable(false);
            let _ = window.set_always_on_top(true);
            let _ = window.set_skip_taskbar(true);
            let _ = window.set_ignore_cursor_events(false);
            disable_window_transitions(&window);
            fit_overlay_window_to_monitor(&window, resolved_main.as_ref());
            emit_safe_area_insets(&window, true, resolved_main.as_ref());

            let win_for_evt = window.clone();
            let app_for_close = app_handle.clone();
            let state_for_evt = Arc::clone(&state_for_setup);
            let refitting_main = Arc::new(AtomicBool::new(false));
            let last_overlay_mon = Arc::new(Mutex::new(
                window
                    .current_monitor()
                    .ok()
                    .flatten()
                    .map(|m| ((m.position().x, m.position().y), (m.size().width, m.size().height))),
            ));
            window.on_window_event(move |event| match event {
                tauri::WindowEvent::ScaleFactorChanged { .. } => {
                    if refitting_main.swap(true, Ordering::SeqCst) {
                        return;
                    }
                    let (is_overlay, mon_hint) = state_for_evt
                        .lock()
                        .map(|g| {
                            let hint = if g.multi_monitor_enabled {
                                resolve_main_monitor(&g.monitors, g.main_monitor_id.as_deref())
                            } else {
                                None
                            };
                            (g.is_overlay_mode, hint)
                        })
                        .unwrap_or((true, None));
                    if is_overlay {
                        fit_overlay_window_to_monitor(&win_for_evt, mon_hint.as_ref());
                    }
                    emit_safe_area_insets(&win_for_evt, is_overlay, mon_hint.as_ref());
                    refitting_main.store(false, Ordering::SeqCst);
                }
                tauri::WindowEvent::Resized(_) => {
                    if refitting_main.swap(true, Ordering::SeqCst) {
                        return;
                    }
                    let (is_overlay, mon_hint) = state_for_evt
                        .lock()
                        .map(|g| {
                            let hint = if g.multi_monitor_enabled {
                                resolve_main_monitor(&g.monitors, g.main_monitor_id.as_deref())
                            } else {
                                None
                            };
                            (g.is_overlay_mode, hint)
                        })
                        .unwrap_or((true, None));
                    if is_overlay {
                        refit_overlay_if_mismatched(&win_for_evt, mon_hint.as_ref());
                    }
                    emit_safe_area_insets(&win_for_evt, is_overlay, mon_hint.as_ref());
                    refitting_main.store(false, Ordering::SeqCst);
                }
                tauri::WindowEvent::Moved(_) => {
                    if refitting_main.load(Ordering::SeqCst) {
                        return;
                    }
                    let (is_overlay, multi_enabled) = state_for_evt
                        .lock()
                        .map(|g| (g.is_overlay_mode, g.multi_monitor_enabled))
                        .unwrap_or((true, false));
                    if is_overlay && !multi_enabled {
                        if let Ok(Some(mon)) = win_for_evt.current_monitor() {
                            let geom = (
                                (mon.position().x, mon.position().y),
                                (mon.size().width, mon.size().height),
                            );
                            let mon_changed = last_overlay_mon
                                .lock()
                                .map(|mut prev| {
                                    if *prev != Some(geom) {
                                        *prev = Some(geom);
                                        true
                                    } else {
                                        false
                                    }
                                })
                                .unwrap_or(false);
                            if mon_changed {
                                refitting_main.store(true, Ordering::SeqCst);
                                fit_overlay_window_to_monitor(&win_for_evt, None);
                                refitting_main.store(false, Ordering::SeqCst);
                            }
                        }
                        emit_safe_area_insets(&win_for_evt, true, None);
                    }
                }
                tauri::WindowEvent::ThemeChanged(theme) => {
                    let is_dark = matches!(theme, Theme::Dark);
                    handle_system_theme_update(&win_for_evt, &state_for_evt, is_dark);
                }
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed => {
                    app_for_close.exit(0);
                }
                _ => {}
            });

            #[cfg(windows)]
            platform_win::spawn_windows_theme_watchers(
                window.clone(),
                Arc::clone(&state_for_setup),
            );

            #[cfg(target_os = "macos")]
            platform_macos::spawn_macos_theme_watcher(
                window.clone(),
                Arc::clone(&state_for_setup),
            );

            #[cfg(any(windows, target_os = "macos"))]
            {
                let app_for_tray = app_handle.clone();
                let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                    .tooltip("PenpaAnywhere")
                    .on_tray_icon_event(move |_tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left | MouseButton::Right,
                            button_state: MouseButtonState::Up,
                            position,
                            ..
                        } = event
                        {
                            if let Some(main_win) = app_for_tray.get_webview_window("main") {
                                let _ = main_win.set_focus();
                            }
                            let _ = app_for_tray.emit_to(
                                "main",
                                "tray-menu-toggle",
                                (position.x, position.y),
                            );
                        }
                    });
                if let Some(icon) = app_handle.default_window_icon().cloned() {
                    if cfg!(target_os = "macos") {
                        tray_builder = tray_builder.icon_templated(icon);
                    } else {
                        tray_builder = tray_builder.icon(icon);
                    }
                }
                match tray_builder.build(app) {
                    Ok(tray) => {
                        let _ = tray.set_visible(false);
                    }
                    Err(err) => {
                        eprintln!("[PenpaAnywhere] Failed to create system tray icon: {err}");
                    }
                }
            }

            // Deep-link scheme registration & cold/warm URL listener
            #[cfg(windows)]
            {
                let _ = app.deep_link().register("penpaanywhere");
            }
            let mut initial_deep_links: Vec<String> = std::env::args()
                .skip(1)
                .filter(|a| is_deep_link_arg(a))
                .collect();
            if let Ok(Some(current_urls)) = app.deep_link().get_current() {
                for u in current_urls {
                    let s = u.to_string();
                    if is_deep_link_arg(&s) && !initial_deep_links.contains(&s) {
                        initial_deep_links.push(s);
                    }
                }
            }
            if !initial_deep_links.is_empty() {
                dispatch_or_queue_deep_links(&app_handle, initial_deep_links);
            }
            let app_for_deep_link = app_handle.clone();
            app.deep_link().on_open_url(move |event| {
                let urls: Vec<String> = event.urls().into_iter().map(|u| u.to_string()).collect();
                if !urls.is_empty() {
                    if let Some(main_win) = app_for_deep_link.get_webview_window("main") {
                        let _ = main_win.unminimize();
                        let _ = main_win.show();
                        let _ = main_win.set_focus();
                    }
                    dispatch_or_queue_deep_links(&app_for_deep_link, urls);
                }
            });

            poller::spawn_overlay_poller(app_handle, state_for_setup);

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running PenpaAnywhere Tauri application");
}
