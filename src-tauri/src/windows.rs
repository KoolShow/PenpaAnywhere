use crate::attachment::{stop_tracker_if_empty, AttachmentTrackerState};
use crate::geometry::{
    apply_window_rect, bounds_intersect_available_monitor_work_area, emit_safe_area_insets,
    fit_normal_window_to_monitor, fit_overlay_window_to_monitor, read_window_safe_area_insets,
};
use crate::monitors::{
    dock_label_for_id, enumerate_monitors, find_monitor_for_point, overlay_label_for_monitor,
    resolve_main_monitor, MonitorDescriptor,
};
use crate::state::{
    apply_window_theme, lock_hit_state, ActiveSurfaceDrag, AppOverlayState, HitRect, HitState,
    Point2D, SafeAreaInsets, ViewportHitState,
};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{
    window::Color, AppHandle, Emitter, Manager, PhysicalSize, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
#[cfg(target_os = "macos")]
use tauri::LogicalSize;

pub fn disable_window_transitions(window: &WebviewWindow) {
    #[cfg(windows)]
    crate::platform_win::disable_window_transitions(window);
    #[cfg(not(windows))]
    let _ = window;
}

pub fn raise_window_no_activate(window: &WebviewWindow, always_on_top: bool) {
    #[cfg(windows)]
    crate::platform_win::raise_window_no_activate(window, always_on_top);
    #[cfg(target_os = "macos")]
    crate::platform_macos::raise_window_no_activate(window, always_on_top);
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = window.set_always_on_top(always_on_top);
    }
}

fn read_cursor_desktop_pos() -> Option<(f64, f64)> {
    #[cfg(windows)]
    {
        crate::platform_win::read_cursor_desktop_pos()
    }
    #[cfg(target_os = "macos")]
    {
        crate::platform_macos::read_cursor_desktop_pos()
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        None
    }
}

/// Serializes secondary overlay teardown/refit so rapid toggling or monitor hotplug
/// cannot race a delayed `destroy()` against a newly opened overlay with the same label.
fn reconcile_mutex() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub fn reconcile_secondary_overlays(app: &AppHandle, state: &Arc<Mutex<HitState>>) {
    let _serial = reconcile_mutex().lock().ok();

    let (should_have_secondary, monitors, main_id, existing) = {
        let Ok(mut guard) = state.lock() else {
            return;
        };
        let resolved_main = resolve_main_monitor(&guard.monitors, guard.main_monitor_id.as_deref());
        guard.main_monitor_id = resolved_main.as_ref().map(|m| m.id.clone());
        (
            guard.is_overlay_mode && guard.multi_monitor_enabled,
            guard.monitors.clone(),
            guard.main_monitor_id.clone(),
            guard.secondary_overlays.clone(),
        )
    };

    let desired_monitors: Vec<MonitorDescriptor> = if should_have_secondary {
        monitors
            .into_iter()
            .filter(|m| main_id.as_deref() != Some(m.id.as_str()))
            .collect()
    } else {
        Vec::new()
    };

    let desired_ids: HashSet<String> = desired_monitors.iter().map(|m| m.id.clone()).collect();

    let to_remove: Vec<(String, String)> = existing
        .iter()
        .filter(|(mid, _)| !desired_ids.contains(*mid))
        .map(|(mid, lbl)| (mid.clone(), lbl.clone()))
        .collect();

    if !to_remove.is_empty() {
        if let Ok(mut guard) = state.lock() {
            for (mid, lbl) in &to_remove {
                guard.secondary_overlays.remove(mid);
                guard.viewports.remove(lbl);
            }
        }
        for (_, lbl) in to_remove {
            if let Some(w) = app.get_webview_window(&lbl) {
                let _ = w.destroy();
            }
        }
    }

    for mon in desired_monitors {
        let label = overlay_label_for_monitor(&mon.id);
        let already_mapped = existing.get(&mon.id).map(|l| l == &label).unwrap_or(false);
        if already_mapped {
            if let Some(w) = app.get_webview_window(&label) {
                fit_overlay_window_to_monitor(&w, Some(&mon));
                emit_safe_area_insets(&w, true, Some(&mon));
            }
        }
    }
}

/// Intercepts same-origin `window.open('index.html?role=viewport|dock&...')` from `main`
/// and binds the new transparent frameless Tauri window to the SAME WebView2/WKWebView
/// renderer process via `NewWindowResponse::Create` for zero-copy GPU canvas sharing.
#[cfg(desktop)]
pub fn handle_linked_new_window(
    app: &AppHandle,
    state: &Arc<Mutex<HitState>>,
    url: tauri::Url,
    features: tauri::webview::NewWindowFeatures,
) -> tauri::webview::NewWindowResponse<tauri::Wry> {
    let params: HashMap<String, String> = url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let role = params.get("role").map(|s| s.as_str()).unwrap_or("");
    if role != "viewport" && role != "dock" {
        return tauri::webview::NewWindowResponse::Deny;
    }

    let (always_on_top, monitors) = state
        .lock()
        .map(|g| (g.always_on_top, g.monitors.clone()))
        .unwrap_or((true, Vec::new()));

    let blank_url = match "about:blank".parse() {
        Ok(u) => u,
        Err(_) => return tauri::webview::NewWindowResponse::Deny,
    };

    if role == "viewport" {
        let Some(monitor_id) = params.get("monitorId").cloned().filter(|s| !s.is_empty()) else {
            return tauri::webview::NewWindowResponse::Deny;
        };
        let label = overlay_label_for_monitor(&monitor_id);
        if app.get_webview_window(&label).is_some() {
            return tauri::webview::NewWindowResponse::Deny;
        }
        let target_mon = monitors.iter().find(|m| m.id == monitor_id).cloned();
        let title = target_mon
            .as_ref()
            .map(|m| format!("PenpaAnywhere Overlay ({})", m.name))
            .unwrap_or_else(|| "PenpaAnywhere Overlay".to_string());

        let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(blank_url))
            .window_features(features)
            .title(title)
            .visible(false)
            .transparent(true)
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .maximizable(false)
            .skip_taskbar(true)
            .disable_drag_drop_handler()
            .always_on_top(always_on_top);

        let win = match builder.build() {
            Ok(w) => w,
            Err(err) => {
                eprintln!("[PenpaAnywhere] Linked viewport build failed ({label}): {err}");
                return tauri::webview::NewWindowResponse::Deny;
            }
        };

        if let Ok(mut guard) = state.lock() {
            guard
                .secondary_overlays
                .insert(monitor_id.clone(), label.clone());
            guard
                .viewports
                .entry(label.clone())
                .or_insert_with(|| ViewportHitState {
                    auto_passthrough: true,
                    initialized: true,
                    ..Default::default()
                });
        }

        let _ = win.set_background_color(Some(Color(0, 0, 0, 0)));
        disable_window_transitions(&win);
        if let Some(ref m) = target_mon {
            fit_overlay_window_to_monitor(&win, Some(m));
        }
        let _ = win.set_ignore_cursor_events(true);

        let win_evt = win.clone();
        let st_evt = Arc::clone(state);
        let mon_id_evt = monitor_id.clone();
        let lbl_evt = label.clone();
        win.on_window_event(move |ev| match ev {
            tauri::WindowEvent::ScaleFactorChanged { .. } => {
                let latest_mon = st_evt
                    .lock()
                    .ok()
                    .and_then(|g| g.monitors.iter().find(|m| m.id == mon_id_evt).cloned());
                if let Some(m) = latest_mon {
                    fit_overlay_window_to_monitor(&win_evt, Some(&m));
                    emit_safe_area_insets(&win_evt, true, Some(&m));
                }
            }
            tauri::WindowEvent::Destroyed => {
                if let Ok(mut guard) = st_evt.lock() {
                    if guard.secondary_overlays.get(&mon_id_evt) == Some(&lbl_evt) {
                        guard.secondary_overlays.remove(&mon_id_evt);
                    }
                    guard.viewports.remove(&lbl_evt);
                }
            }
            _ => {}
        });

        return tauri::webview::NewWindowResponse::Create { window: win };
    }

    // Native floating dock window ("dock") linked into main's shared renderer process.
    let surface_id = params
        .get("surfaceId")
        .cloned()
        .filter(|s| !s.is_empty())
        .or_else(|| params.get("gridId").map(|gid| format!("dock-{gid}")))
        .unwrap_or_else(|| "dock-default".to_string());
    let label = dock_label_for_id(&surface_id);
    if app.get_webview_window(&label).is_some() {
        return tauri::webview::NewWindowResponse::Deny;
    }

    let desktop_x = params
        .get("physX")
        .or_else(|| params.get("desktopX"))
        .and_then(|s| s.parse::<i32>().ok())
        .unwrap_or(80);
    let desktop_y = params
        .get("physY")
        .or_else(|| params.get("desktopY"))
        .and_then(|s| s.parse::<i32>().ok())
        .unwrap_or(80);
    let logical_w = params
        .get("logicalW")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(668.0)
        .max(120.0);
    let logical_h = params
        .get("logicalH")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(428.0)
        .max(36.0);
    let visible = params
        .get("visible")
        .map(|s| s != "0" && s != "false")
        .unwrap_or(true);

    let target_mon = find_monitor_for_point(&monitors, desktop_x, desktop_y);
    let scale = target_mon.as_ref().map(|m| m.scale).unwrap_or(1.0).max(0.5);
    let win_w = (logical_w * scale).round() as u32;
    let win_h = (logical_h * scale).round() as u32;

    let title = params
        .get("title")
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Penpa+".to_string());

    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(blank_url))
        .window_features(features)
        .title(title)
        .visible(false)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .maximizable(false)
        .skip_taskbar(true)
        .disable_drag_drop_handler()
        .always_on_top(always_on_top);

    let win = match builder.build() {
        Ok(w) => w,
        Err(err) => {
            eprintln!("[PenpaAnywhere] Linked dock build failed ({label}): {err}");
            return tauri::webview::NewWindowResponse::Deny;
        }
    };

    if let Ok(mut guard) = state.lock() {
        guard.dock_windows.insert(surface_id.clone(), label.clone());
    }

    let _ = win.set_background_color(Some(Color(0, 0, 0, 0)));
    disable_window_transitions(&win);
    apply_window_rect(&win, desktop_x, desktop_y, win_w, win_h);

    let grid_id_opt = surface_id.strip_prefix("dock-").map(|s| s.to_string());
    let app_evt = app.clone();
    let win_evt = win.clone();
    let st_evt = Arc::clone(state);
    let surf_evt = surface_id.clone();
    let lbl_evt = label.clone();
    win.on_window_event(move |ev| match ev {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            if let Some(ref grid_id) = grid_id_opt {
                api.prevent_close();
                let _ = win_evt.hide();
                let _ = app_evt.emit_to("main", "dock-close-requested", grid_id.clone());
            }
        }
        tauri::WindowEvent::Destroyed => {
            if let Ok(mut guard) = st_evt.lock() {
                if guard.dock_windows.get(&surf_evt) == Some(&lbl_evt) {
                    guard.dock_windows.remove(&surf_evt);
                }
                if guard
                    .active_surface_drag
                    .as_ref()
                    .map(|d| d.label == lbl_evt)
                    .unwrap_or(false)
                {
                    guard.active_surface_drag = None;
                }
            }
        }
        _ => {}
    });

    if visible {
        let _ = win.show();
    }

    tauri::webview::NewWindowResponse::Create { window: win }
}

fn resolve_target_window(
    app: &AppHandle,
    caller: &WebviewWindow,
    target_label: Option<String>,
) -> Result<(String, WebviewWindow), String> {
    let label = target_label
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| caller.label().to_string());
    let win = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("target window '{label}' not found"))?;
    Ok((label, win))
}

#[tauri::command]
pub fn get_monitors(app: AppHandle, state: State<'_, AppOverlayState>) -> Result<Vec<MonitorDescriptor>, String> {
    let (launch_id, prev_monitors) = {
        let guard = lock_hit_state(&state.0)?;
        (guard.launch_monitor_id.clone(), guard.monitors.clone())
    };
    let list = enumerate_monitors(&app, launch_id.as_deref(), &prev_monitors);
    {
        let mut guard = lock_hit_state(&state.0)?;
        guard.monitors = list.clone();
        if guard.main_monitor_id.is_none() {
            guard.main_monitor_id = resolve_main_monitor(&list, launch_id.as_deref()).map(|m| m.id);
        }
    }
    Ok(list)
}

#[tauri::command]
pub fn set_multi_monitor_enabled(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    enabled: bool,
) -> Result<Vec<MonitorDescriptor>, String> {
    let (launch_id, prev_monitors) = {
        let guard = lock_hit_state(&state.0)?;
        (guard.launch_monitor_id.clone(), guard.monitors.clone())
    };
    let list = enumerate_monitors(&app, launch_id.as_deref(), &prev_monitors);
    let main_mon = {
        let mut guard = lock_hit_state(&state.0)?;
        guard.multi_monitor_enabled = enabled;
        guard.monitors = list.clone();
        let resolved = resolve_main_monitor(&list, guard.main_monitor_id.as_deref());
        guard.main_monitor_id = resolved.as_ref().map(|m| m.id.clone());
        if guard.is_overlay_mode && enabled {
            resolved
        } else {
            None
        }
    };
    if let (Some(main_win), Some(mon)) = (app.get_webview_window("main"), main_mon) {
        fit_overlay_window_to_monitor(&main_win, Some(&mon));
        emit_safe_area_insets(&main_win, true, Some(&mon));
    }
    reconcile_secondary_overlays(&app, &state.0);
    let _ = app.emit("monitors-changed", &list);
    Ok(list)
}

#[tauri::command]
pub fn viewport_ready(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
    target_label: Option<String>,
) -> Result<(), String> {
    let (label, target_win) = resolve_target_window(&app, &window, target_label)?;
    let mon = {
        let guard = lock_hit_state(&state.0)?;
        if label == "main" {
            if guard.multi_monitor_enabled {
                resolve_main_monitor(&guard.monitors, guard.main_monitor_id.as_deref())
            } else {
                None
            }
        } else {
            guard
                .secondary_overlays
                .iter()
                .find(|(_, lbl)| *lbl == &label)
                .and_then(|(mid, _)| guard.monitors.iter().find(|m| m.id == *mid).cloned())
        }
    };
    if let Some(m) = mon {
        fit_overlay_window_to_monitor(&target_win, Some(&m));
        emit_safe_area_insets(&target_win, true, Some(&m));
    } else if label == "main" {
        fit_overlay_window_to_monitor(&target_win, None);
        emit_safe_area_insets(&target_win, true, None);
    }
    if label != "main" {
        target_win.show().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_click_through(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
    ignore: bool,
    target_label: Option<String>,
) -> Result<(), String> {
    let (label, target_win) = resolve_target_window(&app, &window, target_label)?;
    {
        let mut guard = lock_hit_state(&state.0)?;
        let vp = guard.viewports.entry(label).or_default();
        vp.force_click_through = ignore;
        if !ignore {
            vp.last_ignore = Some(false);
        }
    }
    if !ignore {
        target_win
            .set_ignore_cursor_events(false)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_always_on_top(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    always_on_top: bool,
) -> Result<(), String> {
    {
        let mut guard = lock_hit_state(&state.0)?;
        guard.always_on_top = always_on_top;
    }
    for win in app.webview_windows().values() {
        win.set_always_on_top(always_on_top)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_overlay_window_mode(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
    tracker: State<'_, AttachmentTrackerState>,
    overlay: bool,
) -> Result<(), String> {
    let (
        was_overlay,
        saved_bounds,
        theme_mode,
        is_dark,
        always_on_top,
        multi_enabled,
        main_mon,
        cleared_attachment_ids,
    ) = {
        let mut guard = lock_hit_state(&state.0)?;
        let prev = guard.is_overlay_mode;
        guard.is_overlay_mode = overlay;
        let cleared_ids: Vec<String> = if !overlay {
            guard.window_attachments.drain().map(|(id, _)| id).collect()
        } else {
            Vec::new()
        };
        let main_vp = guard.viewports.entry("main".to_string()).or_default();
        main_vp.auto_passthrough = overlay;
        if !overlay {
            main_vp.force_click_through = false;
            main_vp.last_ignore = Some(false);
        } else {
            main_vp.last_ignore = None;
        }
        let resolved_main = if guard.multi_monitor_enabled {
            resolve_main_monitor(&guard.monitors, guard.main_monitor_id.as_deref())
        } else {
            None
        };
        (
            prev,
            guard.saved_normal_bounds,
            guard.window_theme_mode.clone(),
            guard.window_is_dark,
            guard.always_on_top,
            guard.multi_monitor_enabled,
            resolved_main,
            cleared_ids,
        )
    };

    if !cleared_attachment_ids.is_empty() {
        stop_tracker_if_empty(&state.0, &tracker);
        let _ = app.emit_to("main", "attached-window-closed", cleared_attachment_ids);
    }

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
        let _ = window.set_skip_taskbar(false);

        if was_overlay {
            if let Some((pos, size)) = saved_bounds {
                if bounds_intersect_available_monitor_work_area(&window, pos, size) {
                    let _ = window.set_size(size);
                    let _ = window.set_position(pos);
                } else {
                    fit_normal_window_to_monitor(&window, main_mon.as_ref());
                }
            } else {
                fit_normal_window_to_monitor(&window, main_mon.as_ref());
            }
            let _ = window.set_focus();
        }
        reconcile_secondary_overlays(&app, &state.0);
        emit_safe_area_insets(&window, false, main_mon.as_ref());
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
    let _ = window.set_skip_taskbar(true);
    let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
    window
        .set_always_on_top(always_on_top)
        .map_err(|e| e.to_string())?;
    let mon_hint = if multi_enabled {
        main_mon.as_ref()
    } else {
        None
    };
    fit_overlay_window_to_monitor(&window, mon_hint);
    reconcile_secondary_overlays(&app, &state.0);
    emit_safe_area_insets(&window, true, mon_hint);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn update_hit_regions(
    app: AppHandle,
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
    target_label: Option<String>,
) -> Result<(), String> {
    let (label, target_win) = resolve_target_window(&app, &window, target_label)?;
    {
        let mut guard = lock_hit_state(&state.0)?;
        let multi_enabled = guard.multi_monitor_enabled;
        let vp = guard.viewports.entry(label.clone()).or_default();
        vp.auto_passthrough = enabled;
        vp.force_click_through = force_click_through;
        vp.bar_rect = bar_rect;
        vp.dock_rect = dock_rect;
        vp.ui_rects = ui_rects.unwrap_or_default();
        let mut next_quads = quads.unwrap_or_default();
        if next_quads.is_empty() {
            if let Some(q) = quad {
                if q.len() == 4 {
                    next_quads.push(q);
                }
            }
        }
        vp.quads = next_quads;
        vp.gizmo_quad = gizmo_quad.filter(|q| q.len() == 4);
        vp.initialized = label != "main"
            || (vp.bar_rect.w > 0.0 && vp.bar_rect.h > 0.0)
            || multi_enabled;
        if !enabled {
            vp.last_ignore = Some(false);
        }
    }
    if !enabled {
        let _ = target_win.set_ignore_cursor_events(false);
    }
    Ok(())
}

#[tauri::command]
pub fn set_drag_active(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    active: bool,
) -> Result<(), String> {
    {
        let mut guard = lock_hit_state(&state.0)?;
        guard.drag_active = active;
    }
    if active {
        if let Some((cx, cy)) = read_cursor_desktop_pos() {
            let _ = app.emit_to("main", "overlay-global-cursor", (cx, cy));
        }
    }
    Ok(())
}

#[tauri::command]
pub fn get_safe_area_insets(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppOverlayState>,
    target_label: Option<String>,
) -> Result<SafeAreaInsets, String> {
    let (label, target_win) = resolve_target_window(&app, &window, target_label)?;
    let (is_overlay, mon_hint) = {
        let guard = lock_hit_state(&state.0)?;
        let hint = if !guard.multi_monitor_enabled {
            None
        } else if label == "main" {
            resolve_main_monitor(&guard.monitors, guard.main_monitor_id.as_deref())
        } else {
            guard
                .secondary_overlays
                .iter()
                .find(|(_, lbl)| *lbl == &label)
                .and_then(|(mid, _)| guard.monitors.iter().find(|m| m.id == *mid).cloned())
        };
        (guard.is_overlay_mode, hint)
    };
    Ok(read_window_safe_area_insets(
        &target_win,
        is_overlay,
        mon_hint.as_ref(),
    ))
}

#[tauri::command]
pub fn set_surface_bounds(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    surface_id: String,
    desktop_x: Option<i32>,
    desktop_y: Option<i32>,
    logical_w: f64,
    logical_h: f64,
) -> Result<(), String> {
    let label = dock_label_for_id(&surface_id);
    let Some(win) = app.get_webview_window(&label) else {
        return Ok(());
    };
    let clamped_w = logical_w.max(120.0);
    let clamped_h = logical_h.max(36.0);
    if let (Some(px), Some(py)) = (desktop_x, desktop_y) {
        let monitors = lock_hit_state(&state.0)?.monitors.clone();
        let probe_mon = find_monitor_for_point(&monitors, px, py);
        let scale = probe_mon.as_ref().map(|m| m.scale).unwrap_or(1.0).max(0.5);
        let target_w = (clamped_w * scale).round() as u32;
        let target_h = (clamped_h * scale).round() as u32;
        apply_window_rect(&win, px, py, target_w, target_h);
    } else {
        #[cfg(target_os = "macos")]
        {
            win.set_size(LogicalSize::new(clamped_w, clamped_h))
                .map_err(|e| e.to_string())?;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let scale = win.scale_factor().unwrap_or(1.0).max(0.5);
            let phys_w = (clamped_w * scale).round() as u32;
            let phys_h = (clamped_h * scale).round() as u32;
            win.set_size(PhysicalSize::new(phys_w, phys_h))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn set_surface_visible(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    surface_id: String,
    visible: bool,
) -> Result<(), String> {
    let label = dock_label_for_id(&surface_id);
    let always_on_top = lock_hit_state(&state.0)?.always_on_top;
    if let Some(win) = app.get_webview_window(&label) {
        if visible {
            win.show().map_err(|e| e.to_string())?;
            raise_window_no_activate(&win, always_on_top);
        } else {
            win.hide().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn bring_surface_to_front(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    surface_id: String,
) -> Result<(), String> {
    let label = dock_label_for_id(&surface_id);
    let always_on_top = lock_hit_state(&state.0)?.always_on_top;
    if let Some(win) = app.get_webview_window(&label) {
        if win.is_visible().unwrap_or(false) {
            raise_window_no_activate(&win, always_on_top);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn set_surface_title(
    app: AppHandle,
    surface_id: String,
    title: String,
) -> Result<(), String> {
    let label = dock_label_for_id(&surface_id);
    if let Some(win) = app.get_webview_window(&label) {
        let trimmed = title.trim();
        win.set_title(if trimmed.is_empty() {
            "Penpa+"
        } else {
            trimmed
        })
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn destroy_surface_window(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    surface_id: String,
) -> Result<(), String> {
    let label = dock_label_for_id(&surface_id);
    {
        let mut guard = lock_hit_state(&state.0)?;
        guard.dock_windows.remove(&surface_id);
        if guard
            .active_surface_drag
            .as_ref()
            .map(|d| d.label == label)
            .unwrap_or(false)
        {
            guard.active_surface_drag = None;
        }
    }
    if let Some(win) = app.get_webview_window(&label) {
        win.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn start_surface_drag(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    surface_id: String,
    logical_w: f64,
    logical_h: f64,
) -> Result<bool, String> {
    let label = dock_label_for_id(&surface_id);
    let Some(win) = app.get_webview_window(&label) else {
        return Ok(false);
    };
    let Ok(pos) = win.outer_position() else {
        return Ok(false);
    };
    let Ok(size) = win.inner_size() else {
        return Ok(false);
    };
    let Some((cx, cy)) = read_cursor_desktop_pos() else {
        return Ok(false);
    };

    #[cfg(target_os = "macos")]
    let (win_x, win_y, win_w, win_h) = {
        let scale = win.scale_factor().unwrap_or(1.0).max(0.5);
        (
            (pos.x as f64 / scale).round() as i32,
            (pos.y as f64 / scale).round() as i32,
            ((size.width as f64 / scale).round() as u32).max(1),
            ((size.height as f64 / scale).round() as u32).max(1),
        )
    };
    #[cfg(not(target_os = "macos"))]
    let (win_x, win_y, win_w, win_h) = (pos.x, pos.y, size.width, size.height);

    let mut guard = lock_hit_state(&state.0)?;
    guard.active_surface_drag = Some(ActiveSurfaceDrag {
        label,
        cursor_start: (cx.round() as i32, cy.round() as i32),
        win_start: (win_x, win_y),
        logical_w: logical_w.max(120.0),
        logical_h: logical_h.max(36.0),
        last_desktop_pos: (win_x, win_y),
        last_desktop_size: (win_w, win_h),
    });
    Ok(true)
}

#[tauri::command]
pub fn end_surface_drag(state: State<'_, AppOverlayState>) -> Result<(), String> {
    let mut guard = lock_hit_state(&state.0)?;
    guard.active_surface_drag = None;
    Ok(())
}

#[tauri::command]
pub fn is_any_app_window_focused(app: AppHandle) -> bool {
    app.webview_windows()
        .values()
        .any(|w| w.is_focused().unwrap_or(false))
}

#[tauri::command]
pub fn focus_window(
    app: AppHandle,
    window: WebviewWindow,
    target_label: Option<String>,
) -> Result<(), String> {
    let (_, target_win) = resolve_target_window(&app, &window, target_label)?;
    target_win.set_focus().map_err(|e| e.to_string())
}
