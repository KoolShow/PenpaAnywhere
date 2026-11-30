use crate::geometry::{
    apply_window_rect, current_autohide_taskbar_edge, emit_safe_area_insets, point_in_quad_padded,
    point_in_rect_padded, point_on_quad_border, read_window_safe_area_insets,
    refit_overlay_if_mismatched,
};
use crate::monitors::{
    enumerate_monitors, find_monitor_for_point, resolve_main_monitor, MonitorDescriptor,
};
use crate::state::{apply_ignore_cursor, HitState, SafeAreaInsets, TaskbarAutoHideEdge};
use crate::windows::reconcile_secondary_overlays;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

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

fn is_any_mouse_button_down() -> bool {
    #[cfg(windows)]
    {
        crate::platform_win::is_any_mouse_button_down()
    }
    #[cfg(target_os = "macos")]
    {
        crate::platform_macos::is_any_mouse_button_down()
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        false
    }
}

pub fn spawn_overlay_poller(app: AppHandle, state: Arc<Mutex<HitState>>) {
    thread::spawn(move || {
        let mut last_emitted_cursors: HashMap<String, (f64, f64)> = HashMap::new();
        let mut last_cursor_in_window: HashMap<String, bool> = HashMap::new();
        let mut last_safe_insets: HashMap<String, SafeAreaInsets> = HashMap::new();
        let mut last_global_cursor: (f64, f64) = (-10000.0, -10000.0);
        let mut last_cursor_monitor_id: Option<String> = None;
        let mut last_single_mon_sig: Option<((i32, i32), (u32, u32), TaskbarAutoHideEdge)> = None;
        let mut tick: u32 = 0;

        loop {
            thread::sleep(Duration::from_millis(12));
            tick = tick.wrapping_add(1);

            let (
                is_overlay,
                multi_enabled,
                drag_active,
                launch_id,
                main_mon_id,
                monitors_snapshot,
                secondary_map,
                active_surface_drag,
            ) = {
                let Ok(guard) = state.lock() else {
                    continue;
                };
                (
                    guard.is_overlay_mode,
                    guard.multi_monitor_enabled,
                    guard.drag_active,
                    guard.launch_monitor_id.clone(),
                    guard.main_monitor_id.clone(),
                    guard.monitors.clone(),
                    guard.secondary_overlays.clone(),
                    guard.active_surface_drag.clone(),
                )
            };

            // Periodic (~480ms) monitor topology, overlay refit, and safe-area sync.
            if tick % 40 == 0 {
                if multi_enabled {
                    let latest_monitors =
                        enumerate_monitors(&app, launch_id.as_deref(), &monitors_snapshot);
                    let topology_changed = latest_monitors != monitors_snapshot;
                    if topology_changed {
                        let next_main_mon = {
                            if let Ok(mut guard) = state.lock() {
                                guard.monitors = latest_monitors.clone();
                                let resolved = resolve_main_monitor(
                                    &latest_monitors,
                                    guard.main_monitor_id.as_deref(),
                                );
                                guard.main_monitor_id = resolved.as_ref().map(|m| m.id.clone());
                                resolved
                            } else {
                                None
                            }
                        };
                        if is_overlay {
                            if let (Some(main_win), Some(ref mon)) =
                                (app.get_webview_window("main"), next_main_mon)
                            {
                                refit_overlay_if_mismatched(&main_win, Some(mon));
                            }
                        }
                        reconcile_secondary_overlays(&app, &state);
                        let _ = app.emit("monitors-changed", &latest_monitors);
                    }

                    // Keep main & secondary overlay bounds and safe-area insets synced.
                    let active_monitors = if topology_changed {
                        &latest_monitors
                    } else {
                        &monitors_snapshot
                    };
                    if let Some(main_win) = app.get_webview_window("main") {
                        let main_mon = resolve_main_monitor(active_monitors, main_mon_id.as_deref());
                        if is_overlay && refit_overlay_if_mismatched(&main_win, main_mon.as_ref()) {
                            emit_safe_area_insets(&main_win, true, main_mon.as_ref());
                        }
                        let insets =
                            read_window_safe_area_insets(&main_win, is_overlay, main_mon.as_ref());
                        if last_safe_insets.get("main").copied() != Some(insets) {
                            last_safe_insets.insert("main".to_string(), insets);
                            let _ = main_win.emit_to("main", "safe-area-insets-changed", insets);
                        }
                    }
                    if is_overlay {
                        for (mid, lbl) in &secondary_map {
                            if let Some(sec_win) = app.get_webview_window(lbl) {
                                let mon = active_monitors.iter().find(|m| m.id == *mid);
                                if refit_overlay_if_mismatched(&sec_win, mon) {
                                    emit_safe_area_insets(&sec_win, true, mon);
                                }
                                let insets = read_window_safe_area_insets(&sec_win, true, mon);
                                if last_safe_insets.get(lbl).copied() != Some(insets) {
                                    last_safe_insets.insert(lbl.clone(), insets);
                                    let _ = sec_win.emit_to(lbl, "safe-area-insets-changed", insets);
                                    let _ = app.emit_to(
                                        "main",
                                        "safe-area-insets-for",
                                        (lbl.clone(), insets),
                                    );
                                }
                            }
                        }
                    }
                    last_single_mon_sig = None;
                } else {
                    // Single-monitor mode: preserve main's exact active-monitor & 4-edge taskbar behavior.
                    if let Some(main_win) = app.get_webview_window("main") {
                        if is_overlay {
                            if let Ok(Some(mon)) =
                                main_win.current_monitor().or_else(|_| main_win.primary_monitor())
                            {
                                let edge = current_autohide_taskbar_edge();
                                let sig = (
                                    (mon.position().x, mon.position().y),
                                    (mon.size().width, mon.size().height),
                                    edge,
                                );
                                if last_single_mon_sig != Some(sig) {
                                    last_single_mon_sig = Some(sig);
                                }
                                if refit_overlay_if_mismatched(&main_win, None) {
                                    emit_safe_area_insets(&main_win, true, None);
                                }
                            }
                        } else {
                            last_single_mon_sig = None;
                        }
                        let insets = read_window_safe_area_insets(&main_win, is_overlay, None);
                        if last_safe_insets.get("main").copied() != Some(insets) {
                            last_safe_insets.insert("main".to_string(), insets);
                            let _ = main_win.emit_to("main", "safe-area-insets-changed", insets);
                        }
                    }
                }
            }

            let Some((cx, cy)) = read_cursor_desktop_pos() else {
                continue;
            };
            let mouse_down = is_any_mouse_button_down();

            // Drive native OS dock window drag cleanly across mixed-DPI monitors.
            if let Some(drag) = active_surface_drag {
                if !mouse_down {
                    if let Ok(mut guard) = state.lock() {
                        guard.active_surface_drag = None;
                    }
                    let _ = app.emit_to("main", "surface-drag-ended", drag.label);
                } else if let Some(win) = app.get_webview_window(&drag.label) {
                    let cur_x = cx.round() as i32;
                    let cur_y = cy.round() as i32;
                    let next_x = drag.win_start.0 + (cur_x - drag.cursor_start.0);
                    let next_y = drag.win_start.1 + (cur_y - drag.cursor_start.1);
                    let probe_mon: Option<MonitorDescriptor> =
                        find_monitor_for_point(&monitors_snapshot, cur_x, cur_y);
                    let scale = probe_mon.as_ref().map(|m| m.scale).unwrap_or(1.0).max(0.5);
                    let next_w = (drag.logical_w * scale).round() as u32;
                    let next_h = (drag.logical_h * scale).round() as u32;
                    if (next_x, next_y) != drag.last_desktop_pos
                        || (next_w, next_h) != drag.last_desktop_size
                    {
                        apply_window_rect(&win, next_x, next_y, next_w, next_h);
                        if let Ok(mut guard) = state.lock() {
                            if let Some(ref mut d) = guard.active_surface_drag {
                                if d.label == drag.label {
                                    d.last_desktop_pos = (next_x, next_y);
                                    d.last_desktop_size = (next_w, next_h);
                                }
                            }
                        }
                    }
                }
            }

            if !is_overlay {
                last_global_cursor = (-10000.0, -10000.0);
                continue;
            }

            if multi_enabled && drag_active {
                if (cx - last_global_cursor.0).abs() >= 1.0
                    || (cy - last_global_cursor.1).abs() >= 1.0
                {
                    last_global_cursor = (cx, cy);
                    let _ = app.emit_to("main", "overlay-global-cursor", (cx, cy));
                }
            } else {
                last_global_cursor = (-10000.0, -10000.0);
            }

            if multi_enabled
                && !drag_active
                && !mouse_down
                && !monitors_snapshot.is_empty()
            {
                if let Some(cur_mon) =
                    find_monitor_for_point(&monitors_snapshot, cx.round() as i32, cy.round() as i32)
                {
                    if last_cursor_monitor_id.as_deref() != Some(cur_mon.id.as_str()) {
                        last_cursor_monitor_id = Some(cur_mon.id.clone());
                        let _ = app.emit_to("main", "cursor-monitor-changed", cur_mon.id);
                    }
                }
            }

            // Evaluate click-through hit regions for main + active secondary viewports.
            let mut viewport_labels: Vec<String> = Vec::with_capacity(1 + secondary_map.len());
            viewport_labels.push("main".to_string());
            if multi_enabled {
                for lbl in secondary_map.values() {
                    viewport_labels.push(lbl.clone());
                }
            }

            for label in viewport_labels {
                let Some(vp) = state
                    .lock()
                    .ok()
                    .and_then(|g| g.viewports.get(&label).cloned())
                else {
                    continue;
                };
                if !vp.auto_passthrough || !vp.initialized {
                    continue;
                }
                let Some(win) = app.get_webview_window(&label) else {
                    continue;
                };

                // Keep click-through disabled while dragging on BOTH Windows and macOS.
                if mouse_down && (vp.last_ignore == Some(false) || drag_active) {
                    if vp.last_ignore != Some(false) {
                        apply_ignore_cursor(&win, false);
                        if let Ok(mut guard) = state.lock() {
                            if let Some(entry) = guard.viewports.get_mut(&label) {
                                entry.last_ignore = Some(false);
                            }
                        }
                    }
                    continue;
                }

                let Ok(win_pos) = win.inner_position() else {
                    continue;
                };
                let Ok(win_size) = win.inner_size() else {
                    continue;
                };
                let scale = win.scale_factor().unwrap_or(1.0).max(0.5);

                #[cfg(target_os = "macos")]
                let (local_x, local_y, css_w, css_h) = (
                    cx - (win_pos.x as f64 / scale),
                    cy - (win_pos.y as f64 / scale),
                    win_size.width as f64 / scale,
                    win_size.height as f64 / scale,
                );
                #[cfg(not(target_os = "macos"))]
                let (local_x, local_y, css_w, css_h) = (
                    (cx - win_pos.x as f64) / scale,
                    (cy - win_pos.y as f64) / scale,
                    win_size.width as f64 / scale,
                    win_size.height as f64 / scale,
                );

                let cursor_in_win = local_x >= -24.0
                    && local_x <= css_w + 24.0
                    && local_y >= -24.0
                    && local_y <= css_h + 24.0;

                let was_in_win = last_cursor_in_window.get(&label).copied().unwrap_or(false);
                if cursor_in_win {
                    last_cursor_in_window.insert(label.clone(), true);
                    let prev = last_emitted_cursors
                        .get(&label)
                        .copied()
                        .unwrap_or((-10000.0, -10000.0));
                    if (local_x - prev.0).abs() >= 2.0 || (local_y - prev.1).abs() >= 2.0 {
                        last_emitted_cursors.insert(label.clone(), (local_x, local_y));
                        if label == "main" {
                            let _ = app.emit_to("main", "overlay-cursor-pos", (local_x, local_y));
                        } else {
                            let _ = app.emit_to(
                                "main",
                                "overlay-cursor-pos-for",
                                (label.clone(), local_x, local_y),
                            );
                        }
                    }
                } else if was_in_win {
                    last_cursor_in_window.insert(label.clone(), false);
                    last_emitted_cursors.insert(label.clone(), (-10000.0, -10000.0));
                    if label == "main" {
                        let _ = app.emit_to("main", "overlay-cursor-pos", (-10000.0, -10000.0));
                    } else {
                        let _ = app.emit_to(
                            "main",
                            "overlay-cursor-pos-for",
                            (label.clone(), -10000.0, -10000.0),
                        );
                    }
                }

                let should_ignore = if !cursor_in_win {
                    true
                } else {
                    let hit_bar = point_in_rect_padded(local_x, local_y, &vp.bar_rect, 14.0);
                    let hit_dock = point_in_rect_padded(local_x, local_y, &vp.dock_rect, 14.0);
                    let hit_extra_ui = vp
                        .ui_rects
                        .iter()
                        .any(|r| point_in_rect_padded(local_x, local_y, r, 10.0));
                    let hit_ui = hit_bar || hit_dock || hit_extra_ui;
                    if vp.force_click_through {
                        !hit_ui
                    } else {
                        let hit_board = vp
                            .quads
                            .iter()
                            .any(|q| point_in_quad_padded(local_x, local_y, q, 26.0));
                        let hit_gizmo = vp
                            .gizmo_quad
                            .as_deref()
                            .map(|q| point_on_quad_border(local_x, local_y, q, 24.0, 16.0))
                            .unwrap_or(false);
                        !(hit_ui || hit_board || hit_gizmo)
                    }
                };

                if vp.last_ignore != Some(should_ignore) {
                    apply_ignore_cursor(&win, should_ignore);
                    if let Ok(mut guard) = state.lock() {
                        if let Some(entry) = guard.viewports.get_mut(&label) {
                            entry.last_ignore = Some(should_ignore);
                        }
                    }
                }
            }
        }
    });
}
