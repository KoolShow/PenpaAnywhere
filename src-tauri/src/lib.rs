mod geometry;
mod io_utils;
#[cfg(target_os = "macos")]
mod platform_macos;
#[cfg(windows)]
mod platform_win;
mod state;

use crate::geometry::{
    bounds_intersect_available_monitor_work_area, emit_safe_area_insets,
    fit_normal_window_to_monitor, fit_overlay_window_to_monitor, read_window_safe_area_insets,
    refit_overlay_if_mismatched,
};
use crate::io_utils::{decode_base64, is_allowed_external_url, pick_unique_file_path};
use crate::state::{
    apply_window_theme, handle_system_theme_update, lock_state_overlay, AppOverlayState, HitRect,
    HitState, Point2D, SafeAreaInsets,
};
use std::sync::{Arc, Mutex};
use tauri::{window::Color, Manager, State, Theme, WebviewWindow};

#[tauri::command]
fn set_click_through(
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
    ignore: bool,
) -> Result<(), String> {
    if let Ok(mut guard) = state.0.lock() {
        guard.force_click_through = ignore;
        if !ignore {
            guard.last_ignore = Some(false);
            let _ = window.set_ignore_cursor_events(false);
        }
    }
    Ok(())
}

#[tauri::command]
fn set_always_on_top(
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
    always_on_top: bool,
) -> Result<(), String> {
    if let Ok(mut guard) = state.0.lock() {
        guard.always_on_top = always_on_top;
    }
    window
        .set_always_on_top(always_on_top)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn set_overlay_window_mode(
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
    overlay: bool,
) -> Result<(), String> {
    let (was_overlay, saved_bounds, theme_mode, is_dark, always_on_top) = {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "overlay state lock poisoned".to_string())?;
        let prev = guard.is_overlay_mode;
        guard.is_overlay_mode = overlay;
        guard.auto_passthrough = overlay;
        if !overlay {
            guard.force_click_through = false;
            guard.last_ignore = Some(false);
        } else {
            guard.last_ignore = None;
        }
        (
            prev,
            guard.saved_normal_bounds,
            guard.window_theme_mode.clone(),
            guard.window_is_dark,
            guard.always_on_top,
        )
    };

    if !overlay {
        let _ = window.set_ignore_cursor_events(false);
        window
            .set_always_on_top(always_on_top)
            .map_err(|e| e.to_string())?;
        apply_window_theme(&window, &theme_mode, is_dark, false);
        let _ = window.set_decorations(true);
        let _ = window.set_resizable(true);
        let _ = window.set_maximizable(true);
        let _ = window.set_shadow(true);

        if was_overlay {
            if let Some((pos, size)) = saved_bounds {
                if bounds_intersect_available_monitor_work_area(&window, pos, size) {
                    let _ = window.set_size(size);
                    let _ = window.set_position(pos);
                } else {
                    fit_normal_window_to_monitor(&window);
                }
            } else {
                fit_normal_window_to_monitor(&window);
            }
            let _ = window.set_focus();
        }
        emit_safe_area_insets(&window, false);
        return Ok(());
    }

    if !was_overlay {
        let is_max = window.is_maximized().unwrap_or(false);
        let is_min = window.is_minimized().unwrap_or(false);
        if !is_max && !is_min {
            if let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) {
                if size.width >= 320 && size.height >= 240 {
                    if let Ok(mut guard) = state.0.lock() {
                        guard.saved_normal_bounds = Some((pos, size));
                    }
                }
            }
        }
        if is_max {
            let _ = window.unmaximize();
        }
    }

    let _ = window.set_decorations(false);
    let _ = window.set_maximizable(false);
    let _ = window.set_resizable(false);
    let _ = window.set_shadow(false);
    let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
    window
        .set_always_on_top(always_on_top)
        .map_err(|e| e.to_string())?;
    fit_overlay_window_to_monitor(&window);
    emit_safe_area_insets(&window, true);
    Ok(())
}

#[tauri::command]
fn update_hit_regions(
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
    enabled: bool,
    force_click_through: bool,
    bar_rect: HitRect,
    dock_rect: HitRect,
    ui_rects: Option<Vec<HitRect>>,
    quads: Option<Vec<Vec<Point2D>>>,
    quad: Option<Vec<Point2D>>,
    gizmo_quad: Option<Vec<Point2D>>,
) -> Result<(), String> {
    if let Ok(mut guard) = state.0.lock() {
        guard.auto_passthrough = enabled;
        guard.force_click_through = force_click_through;
        guard.bar_rect = bar_rect;
        guard.dock_rect = dock_rect;
        guard.ui_rects = ui_rects.unwrap_or_default();
        let mut next_quads = quads.unwrap_or_default();
        if next_quads.is_empty() {
            if let Some(q) = quad {
                if q.len() == 4 {
                    next_quads.push(q);
                }
            }
        }
        guard.quads = next_quads;
        guard.gizmo_quad = gizmo_quad.filter(|q| q.len() == 4);
        guard.initialized = guard.bar_rect.w > 0.0 && guard.bar_rect.h > 0.0;
        if !enabled {
            guard.last_ignore = Some(false);
            let _ = window.set_ignore_cursor_events(false);
        }
    }
    Ok(())
}

#[tauri::command]
fn set_drag_active(state: State<'_, AppOverlayState>, active: bool) -> Result<(), String> {
    if let Ok(mut guard) = state.0.lock() {
        guard.drag_active = active;
    }
    Ok(())
}

#[tauri::command]
fn set_window_theme(
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
    mode: String,
    dark: bool,
) -> Result<(), String> {
    let normalized = match mode.as_str() {
        "dark" | "light" => mode,
        _ => "auto".to_string(),
    };
    let is_overlay = if let Ok(mut guard) = state.0.lock() {
        guard.window_theme_mode = normalized.clone();
        guard.window_is_dark = dark;
        guard.is_overlay_mode
    } else {
        true
    };
    apply_window_theme(&window, &normalized, dark, is_overlay);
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
    app: tauri::AppHandle,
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
fn close_app(window: WebviewWindow) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn is_debug_build() -> bool {
    cfg!(debug_assertions)
}

#[tauri::command]
fn toggle_devtools(window: WebviewWindow) -> bool {
    #[cfg(debug_assertions)]
    {
        if window.is_devtools_open() {
            window.close_devtools();
        } else {
            window.open_devtools();
        }
        true
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = window;
        false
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
        return platform_win::read_windows_accent_hex();
    }
    #[cfg(target_os = "macos")]
    {
        return platform_macos::read_macos_accent_hex();
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        None
    }
}

#[tauri::command]
fn get_safe_area_insets(
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
) -> SafeAreaInsets {
    let is_overlay = lock_state_overlay(&state.0);
    read_window_safe_area_insets(&window, is_overlay)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shared_state = Arc::new(Mutex::new(HitState {
        is_overlay_mode: true,
        always_on_top: true,
        window_theme_mode: "auto".to_string(),
        window_is_dark: true,
        auto_passthrough: true,
        initialized: false,
        ..Default::default()
    }));

    let state_for_setup = Arc::clone(&shared_state);

    tauri::Builder::default()
        .manage(AppOverlayState(shared_state))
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
            toggle_devtools
        ])
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
                let _ = window.set_shadow(false);
                let _ = window.set_maximizable(false);
                let _ = window.set_resizable(false);
                let _ = window.set_always_on_top(true);
                let _ = window.set_ignore_cursor_events(false);
                fit_overlay_window_to_monitor(&window);
                emit_safe_area_insets(&window, true);

                let win_for_evt = window.clone();
                let state_for_evt = Arc::clone(&state_for_setup);
                let last_overlay_mon = Arc::new(Mutex::new(
                    window
                        .current_monitor()
                        .ok()
                        .flatten()
                        .map(|m| ((m.position().x, m.position().y), (m.size().width, m.size().height))),
                ));
                window.on_window_event(move |event| match event {
                    tauri::WindowEvent::ScaleFactorChanged { .. } => {
                        let is_overlay = lock_state_overlay(&state_for_evt);
                        if is_overlay {
                            fit_overlay_window_to_monitor(&win_for_evt);
                        }
                        emit_safe_area_insets(&win_for_evt, is_overlay);
                    }
                    tauri::WindowEvent::Resized(_) => {
                        let is_overlay = lock_state_overlay(&state_for_evt);
                        if is_overlay {
                            refit_overlay_if_mismatched(&win_for_evt);
                        }
                        emit_safe_area_insets(&win_for_evt, is_overlay);
                    }
                    tauri::WindowEvent::Moved(_) => {
                        let is_overlay = lock_state_overlay(&state_for_evt);
                        if is_overlay {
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
                                    fit_overlay_window_to_monitor(&win_for_evt);
                                }
                            }
                            emit_safe_area_insets(&win_for_evt, true);
                        }
                    }
                    tauri::WindowEvent::ThemeChanged(theme) => {
                        let is_dark = matches!(theme, Theme::Dark);
                        handle_system_theme_update(&win_for_evt, &state_for_evt, is_dark);
                    }
                    _ => {}
                });

                #[cfg(windows)]
                {
                    platform_win::spawn_windows_theme_watchers(
                        window.clone(),
                        Arc::clone(&state_for_setup),
                    );
                    platform_win::spawn_windows_overlay_poller(window, state_for_setup);
                }

                #[cfg(target_os = "macos")]
                {
                    platform_macos::spawn_macos_theme_watcher(
                        window.clone(),
                        Arc::clone(&state_for_setup),
                    );
                    platform_macos::spawn_macos_overlay_poller(window, state_for_setup);
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running PenpaAnywhere Tauri application");
}
