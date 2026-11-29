use crate::monitors::{find_monitor_for_point, DesktopRect};
use crate::state::{lock_hit_state, AppOverlayState, HitState, WindowAttachment};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoordSpace {
    Desktop,
    MainViewport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowTrackProbe {
    Alive { x: i32, y: i32, w: i32, h: i32 },
    HiddenOrMinimized,
    Closed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedWindowInfo {
    pub handle: u64,
    pub title: String,
    pub rect: DesktopRect,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedWindowMoveDelta {
    pub target_id: String,
    pub dx_desktop: f64,
    pub dy_desktop: f64,
    pub dx_css: f64,
    pub dy_css: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedWindowVisibilityChange {
    pub target_id: String,
    pub visible: bool,
}

/// Manages the dedicated background attachment tracker lifecycle so zero CPU / OS hooks
/// are consumed when no elements are attached.
#[derive(Default)]
pub struct AttachmentTrackerState(pub Mutex<Option<Arc<AtomicBool>>>);

pub fn ensure_tracker_running(
    app: &AppHandle,
    hit_state: &Arc<Mutex<HitState>>,
    tracker_state: &AttachmentTrackerState,
) {
    let Ok(mut slot) = tracker_state.0.lock() else {
        return;
    };
    if let Some(flag) = slot.as_ref() {
        if flag.load(Ordering::Acquire) {
            return;
        }
    }
    let running = Arc::new(AtomicBool::new(true));
    *slot = Some(Arc::clone(&running));

    #[cfg(windows)]
    {
        crate::platform_win::spawn_windows_attachment_tracker(
            app.clone(),
            Arc::clone(hit_state),
            running,
        );
    }
    #[cfg(target_os = "macos")]
    {
        crate::platform_macos::spawn_macos_attachment_tracker(
            app.clone(),
            Arc::clone(hit_state),
            running,
        );
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (app, hit_state, running);
    }
}

pub fn stop_tracker_if_empty(
    hit_state: &Arc<Mutex<HitState>>,
    tracker_state: &AttachmentTrackerState,
) {
    let is_empty = hit_state
        .lock()
        .map(|g| g.window_attachments.is_empty())
        .unwrap_or(true);
    if !is_empty {
        return;
    }
    if let Ok(mut slot) = tracker_state.0.lock() {
        if let Some(flag) = slot.take() {
            flag.store(false, Ordering::Release);
        }
    }
}

pub fn find_underlying_window_at(px: i32, py: i32) -> Option<AttachedWindowInfo> {
    #[cfg(windows)]
    {
        crate::platform_win::find_underlying_window_at(px, py)
    }
    #[cfg(target_os = "macos")]
    {
        crate::platform_macos::find_underlying_window_at(px, py)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (px, py);
        None
    }
}

pub fn query_tracked_window(handle: u64) -> WindowTrackProbe {
    #[cfg(windows)]
    {
        crate::platform_win::query_tracked_window(handle)
    }
    #[cfg(target_os = "macos")]
    {
        crate::platform_macos::query_tracked_window(handle)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = handle;
        WindowTrackProbe::Closed
    }
}

/// Evaluates all tracked window attachments, updates state, and emits move / visibility / close
/// events to `"main"`. Returns `true` if any attached window moved or changed state (used by
/// adaptive polling on macOS). Also returns `false` and clears the tracker flag if no attachments
/// remain.
pub fn evaluate_window_attachments(
    app: &AppHandle,
    state: &Arc<Mutex<HitState>>,
    running: &AtomicBool,
) -> bool {
    let (snapshot, monitors) = {
        let Ok(guard) = state.lock() else {
            return false;
        };
        if guard.window_attachments.is_empty() {
            running.store(false, Ordering::Release);
            return false;
        }
        (
            guard.window_attachments.values().cloned().collect::<Vec<_>>(),
            guard.monitors.clone(),
        )
    };

    let mut probes: HashMap<u64, WindowTrackProbe> = HashMap::new();
    for att in &snapshot {
        probes
            .entry(att.window_handle)
            .or_insert_with(|| query_tracked_window(att.window_handle));
    }

    let fallback_scale = {
        #[cfg(target_os = "macos")]
        {
            1.0_f64
        }
        #[cfg(not(target_os = "macos"))]
        {
            app.get_webview_window("main")
                .and_then(|w| w.scale_factor().ok())
                .unwrap_or(1.0)
                .max(0.5)
        }
    };

    let mut closed_ids: Vec<String> = Vec::new();
    let mut moved_deltas: Vec<AttachedWindowMoveDelta> = Vec::new();
    let mut vis_changes: Vec<AttachedWindowVisibilityChange> = Vec::new();
    let mut updated_entries: Vec<(String, Option<(i32, i32, i32, i32)>, bool)> = Vec::new();

    for att in snapshot {
        match probes.get(&att.window_handle).copied() {
            Some(WindowTrackProbe::Closed) | None => {
                closed_ids.push(att.target_id);
            }
            Some(WindowTrackProbe::HiddenOrMinimized) => {
                if att.last_visible {
                    vis_changes.push(AttachedWindowVisibilityChange {
                        target_id: att.target_id.clone(),
                        visible: false,
                    });
                    updated_entries.push((att.target_id, None, false));
                }
            }
            Some(WindowTrackProbe::Alive { x, y, w, h }) => {
                let became_visible = !att.last_visible;
                if became_visible {
                    vis_changes.push(AttachedWindowVisibilityChange {
                        target_id: att.target_id.clone(),
                        visible: true,
                    });
                }
                let moved = x != att.last_rect.0 || y != att.last_rect.1;
                if moved {
                    let dx = (x - att.last_rect.0) as f64;
                    let dy = (y - att.last_rect.1) as f64;
                    #[cfg(target_os = "macos")]
                    let scale = 1.0_f64;
                    #[cfg(not(target_os = "macos"))]
                    let scale = find_monitor_for_point(&monitors, x + w / 2, y + h / 2)
                        .map(|m| m.scale.max(0.5))
                        .unwrap_or(fallback_scale);
                    moved_deltas.push(AttachedWindowMoveDelta {
                        target_id: att.target_id.clone(),
                        dx_desktop: dx,
                        dy_desktop: dy,
                        dx_css: dx / scale,
                        dy_css: dy / scale,
                    });
                }
                if became_visible || moved || w != att.last_rect.2 || h != att.last_rect.3 {
                    updated_entries.push((att.target_id, Some((x, y, w, h)), true));
                }
            }
        }
    }

    let had_activity = !closed_ids.is_empty() || !moved_deltas.is_empty() || !vis_changes.is_empty();

    if !closed_ids.is_empty() || !updated_entries.is_empty() {
        if let Ok(mut guard) = state.lock() {
            for id in &closed_ids {
                guard.window_attachments.remove(id);
            }
            for (id, rect_opt, visible) in updated_entries {
                if let Some(entry) = guard.window_attachments.get_mut(&id) {
                    if let Some(rect) = rect_opt {
                        entry.last_rect = rect;
                    }
                    entry.last_visible = visible;
                }
            }
            if guard.window_attachments.is_empty() {
                running.store(false, Ordering::Release);
            }
        }
    }

    if !closed_ids.is_empty() {
        let _ = app.emit_to("main", "attached-window-closed", closed_ids);
    }
    if !vis_changes.is_empty() {
        let _ = app.emit_to("main", "attached-window-visibility-changed", vis_changes);
    }
    if !moved_deltas.is_empty() {
        let _ = app.emit_to("main", "attached-window-moved", moved_deltas);
    }

    had_activity
}

#[tauri::command]
pub fn attach_target_to_window_under_point(
    app: AppHandle,
    state: State<'_, AppOverlayState>,
    tracker: State<'_, AttachmentTrackerState>,
    target_id: String,
    x: f64,
    y: f64,
    coord_space: CoordSpace,
) -> Result<Option<AttachedWindowInfo>, String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("invalid attachment coordinates".to_string());
    }

    let (desktop_x, desktop_y) = match coord_space {
        CoordSpace::Desktop => (x.round() as i32, y.round() as i32),
        CoordSpace::MainViewport => {
            let main_win = app
                .get_webview_window("main")
                .ok_or_else(|| "main window not available".to_string())?;
            let pos = main_win.inner_position().map_err(|e| e.to_string())?;
            let scale = main_win.scale_factor().unwrap_or(1.0).max(0.5);
            #[cfg(target_os = "macos")]
            {
                (
                    (pos.x as f64 / scale + x).round() as i32,
                    (pos.y as f64 / scale + y).round() as i32,
                )
            }
            #[cfg(not(target_os = "macos"))]
            {
                (
                    pos.x + (x * scale).round() as i32,
                    pos.y + (y * scale).round() as i32,
                )
            }
        }
    };

    let Some(info) = find_underlying_window_at(desktop_x, desktop_y) else {
        return Ok(None);
    };

    {
        let mut guard = lock_hit_state(&state.0)?;
        guard.window_attachments.insert(
            target_id.clone(),
            WindowAttachment {
                target_id,
                window_handle: info.handle,
                last_rect: (
                    info.rect.x,
                    info.rect.y,
                    info.rect.w as i32,
                    info.rect.h as i32,
                ),
                last_visible: true,
            },
        );
    }

    ensure_tracker_running(&app, &state.0, &tracker);
    Ok(Some(info))
}

#[tauri::command]
pub fn detach_target_window(
    state: State<'_, AppOverlayState>,
    tracker: State<'_, AttachmentTrackerState>,
    target_id: String,
) -> Result<(), String> {
    {
        let mut guard = lock_hit_state(&state.0)?;
        guard.window_attachments.remove(&target_id);
    }
    stop_tracker_if_empty(&state.0, &tracker);
    Ok(())
}

#[tauri::command]
pub fn detach_all_window_attachments(
    state: State<'_, AppOverlayState>,
    tracker: State<'_, AttachmentTrackerState>,
) -> Result<(), String> {
    {
        let mut guard = lock_hit_state(&state.0)?;
        guard.window_attachments.clear();
    }
    stop_tracker_if_empty(&state.0, &tracker);
    Ok(())
}
