use crate::monitors::MonitorDescriptor;
use crate::state::{HitRect, Point2D, SafeAreaInsets, TaskbarAutoHideEdge};
use tauri::{Emitter, PhysicalPosition, PhysicalSize, WebviewWindow};
#[cfg(target_os = "macos")]
use tauri::{LogicalPosition, LogicalSize};

pub fn point_in_rect_padded(px: f64, py: f64, r: &HitRect, pad: f64) -> bool {
    r.w > 0.0
        && r.h > 0.0
        && px >= r.x - pad
        && px <= r.x + r.w + pad
        && py >= r.y - pad
        && py <= r.y + r.h + pad
}

pub fn point_to_segment_dist_sq(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let abx = bx - ax;
    let aby = by - ay;
    let len_sq = abx * abx + aby * aby;
    if len_sq <= 1e-6 {
        let dx = px - ax;
        let dy = py - ay;
        return dx * dx + dy * dy;
    }
    let t = (((px - ax) * abx + (py - ay) * aby) / len_sq).clamp(0.0, 1.0);
    let proj_x = ax + t * abx;
    let proj_y = ay + t * aby;
    let dx = px - proj_x;
    let dy = py - proj_y;
    dx * dx + dy * dy
}

pub fn point_on_quad_border(
    px: f64,
    py: f64,
    quad: &[Point2D],
    corner_pad: f64,
    edge_pad: f64,
) -> bool {
    if quad.len() != 4 {
        return false;
    }
    let corner_pad_sq = corner_pad * corner_pad;
    for pt in quad {
        let dx = px - pt.x;
        let dy = py - pt.y;
        if dx * dx + dy * dy <= corner_pad_sq {
            return true;
        }
    }
    let edge_pad_sq = edge_pad * edge_pad;
    for i in 0..4 {
        let a = &quad[i];
        let b = &quad[(i + 1) % 4];
        if point_to_segment_dist_sq(px, py, a.x, a.y, b.x, b.y) <= edge_pad_sq {
            return true;
        }
    }
    false
}

pub fn point_in_quad_padded(px: f64, py: f64, quad: &[Point2D], corner_pad: f64) -> bool {
    if point_on_quad_border(px, py, quad, corner_pad, 16.0) {
        return true;
    }
    if quad.len() != 4 {
        return false;
    }
    let mut has_pos = false;
    let mut has_neg = false;
    for i in 0..4 {
        let a = &quad[i];
        let b = &quad[(i + 1) % 4];
        let cross = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
        if cross > 0.0 {
            has_pos = true;
        } else if cross < 0.0 {
            has_neg = true;
        }
        if has_pos && has_neg {
            return false;
        }
    }
    true
}

pub fn compute_work_area_insets(
    win_pos: (i32, i32),
    win_size: (u32, u32),
    work_pos: (i32, i32),
    work_size: (u32, u32),
    scale: f64,
) -> SafeAreaInsets {
    let safe_scale = if scale.is_finite() && scale > 0.1 {
        scale
    } else {
        1.0
    };
    let win_left = win_pos.0;
    let win_top = win_pos.1;
    let win_right = win_left.saturating_add(win_size.0 as i32);
    let win_bottom = win_top.saturating_add(win_size.1 as i32);

    let work_left = work_pos.0;
    let work_top = work_pos.1;
    let work_right = work_left.saturating_add(work_size.0 as i32);
    let work_bottom = work_top.saturating_add(work_size.1 as i32);

    let to_css = |px: i32| -> u32 {
        if px <= 0 {
            0
        } else {
            ((px as f64) / safe_scale).round().clamp(0.0, 400.0) as u32
        }
    };

    SafeAreaInsets {
        top: to_css(work_top.saturating_sub(win_top)),
        right: to_css(win_right.saturating_sub(work_right)),
        bottom: to_css(win_bottom.saturating_sub(work_bottom)),
        left: to_css(work_left.saturating_sub(win_left)),
    }
}

/// Compute target fullscreen overlay `(pos, size)` for a monitor.
/// On Windows, avoids full-monitor exclusive fullscreen occlusion by reserving 1px
/// along the auto-hide taskbar edge (or bottom edge as fallback when not auto-hidden).
pub fn compute_overlay_window_bounds(
    mon_pos: (i32, i32),
    mon_size: (u32, u32),
    autohide_edge: TaskbarAutoHideEdge,
    is_windows: bool,
) -> ((i32, i32), (u32, u32)) {
    let mut x = mon_pos.0;
    let mut y = mon_pos.1;
    let mut w = mon_size.0.max(320);
    let mut h = mon_size.1.max(240);

    if is_windows {
        match autohide_edge {
            TaskbarAutoHideEdge::Left => {
                x = x.saturating_add(1);
                w = w.saturating_sub(1).max(320);
            }
            TaskbarAutoHideEdge::Top => {
                y = y.saturating_add(1);
                h = h.saturating_sub(1).max(240);
            }
            TaskbarAutoHideEdge::Right => {
                w = w.saturating_sub(1).max(320);
            }
            TaskbarAutoHideEdge::Bottom | TaskbarAutoHideEdge::None => {
                h = h.saturating_sub(1).max(240);
            }
        }
    }

    ((x, y), (w, h))
}

pub fn overlay_bounds_need_refit(
    actual_pos: (i32, i32),
    actual_size: (u32, u32),
    target_pos: (i32, i32),
    target_size: (u32, u32),
) -> bool {
    (actual_pos.0 - target_pos.0).abs() > 2
        || (actual_pos.1 - target_pos.1).abs() > 2
        || actual_size.0.abs_diff(target_size.0) > 2
        || actual_size.1.abs_diff(target_size.1) > 2
}

pub fn current_autohide_taskbar_edge() -> TaskbarAutoHideEdge {
    #[cfg(windows)]
    {
        crate::platform_win::detect_windows_autohide_taskbar_edge()
    }
    #[cfg(not(windows))]
    {
        TaskbarAutoHideEdge::None
    }
}

pub fn apply_window_rect(window: &WebviewWindow, x: i32, y: i32, w: u32, h: u32) {
    #[cfg(target_os = "macos")]
    {
        let _ = window.set_position(LogicalPosition::new(x as f64, y as f64));
        let _ = window.set_size(LogicalSize::new(w as f64, h as f64));
    }
    #[cfg(not(target_os = "macos"))]
    {
        // On Windows mixed-DPI monitors, set_position may trigger WM_DPICHANGED which rescales
        // the window; re-anchoring position after set_size locks exact physical pixels.
        let _ = window.set_position(PhysicalPosition::new(x, y));
        let _ = window.set_size(PhysicalSize::new(w, h));
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
}

pub fn compute_monitor_safe_insets(monitor: &MonitorDescriptor, is_overlay: bool) -> SafeAreaInsets {
    if !is_overlay {
        return SafeAreaInsets::default();
    }
    let ((win_x, win_y), (win_w, win_h)) = compute_overlay_window_bounds(
        (monitor.desktop_rect.x, monitor.desktop_rect.y),
        (monitor.desktop_rect.w, monitor.desktop_rect.h),
        current_autohide_taskbar_edge(),
        cfg!(windows),
    );
    compute_work_area_insets(
        (win_x, win_y),
        (win_w, win_h),
        (monitor.work_area.x, monitor.work_area.y),
        (monitor.work_area.w, monitor.work_area.h),
        monitor.scale,
    )
}

pub fn read_window_safe_area_insets(
    window: &WebviewWindow,
    is_overlay: bool,
    monitor_hint: Option<&MonitorDescriptor>,
) -> SafeAreaInsets {
    if !is_overlay {
        return SafeAreaInsets::default();
    }
    if let Some(m) = monitor_hint {
        return compute_monitor_safe_insets(m, true);
    }
    let Ok(Some(monitor)) = window.current_monitor().or_else(|_| window.primary_monitor()) else {
        return SafeAreaInsets::default();
    };
    let work = monitor.work_area();
    let (win_pos, win_size) = match (window.inner_position(), window.inner_size()) {
        (Ok(p), Ok(s)) if s.width > 0 && s.height > 0 => ((p.x, p.y), (s.width, s.height)),
        _ => {
            let pos = monitor.position();
            let size = monitor.size();
            compute_overlay_window_bounds(
                (pos.x, pos.y),
                (size.width, size.height),
                current_autohide_taskbar_edge(),
                cfg!(windows),
            )
        }
    };

    compute_work_area_insets(
        win_pos,
        win_size,
        (work.position.x, work.position.y),
        (work.size.width, work.size.height),
        monitor.scale_factor(),
    )
}

pub fn emit_safe_area_insets(
    window: &WebviewWindow,
    is_overlay: bool,
    monitor_hint: Option<&MonitorDescriptor>,
) {
    let insets = read_window_safe_area_insets(window, is_overlay, monitor_hint);
    let _ = window.emit_to(window.label(), "safe-area-insets-changed", insets);
    if window.label() != "main" {
        let _ = window.emit_to(
            "main",
            "safe-area-insets-for",
            (window.label().to_string(), insets),
        );
    }
}

pub fn target_overlay_bounds_for_monitor(monitor: &MonitorDescriptor) -> ((i32, i32), (u32, u32)) {
    compute_overlay_window_bounds(
        (monitor.desktop_rect.x, monitor.desktop_rect.y),
        (monitor.desktop_rect.w, monitor.desktop_rect.h),
        current_autohide_taskbar_edge(),
        cfg!(windows),
    )
}

pub fn target_overlay_bounds_for_window(window: &WebviewWindow) -> Option<((i32, i32), (u32, u32))> {
    let Ok(Some(monitor)) = window.current_monitor().or_else(|_| window.primary_monitor()) else {
        return None;
    };
    let pos = monitor.position();
    let size = monitor.size();
    Some(compute_overlay_window_bounds(
        (pos.x, pos.y),
        (size.width, size.height),
        current_autohide_taskbar_edge(),
        cfg!(windows),
    ))
}

pub fn fit_overlay_window_to_monitor(
    window: &WebviewWindow,
    monitor_hint: Option<&MonitorDescriptor>,
) {
    if let Some(m) = monitor_hint {
        let ((x, y), (w, h)) = target_overlay_bounds_for_monitor(m);
        apply_window_rect(window, x, y, w, h);
        return;
    }
    if let Some(((x, y), (w, h))) = target_overlay_bounds_for_window(window) {
        let _ = window.set_position(PhysicalPosition::new(x, y));
        let _ = window.set_size(PhysicalSize::new(w, h));
    }
}

pub fn refit_overlay_if_mismatched(
    window: &WebviewWindow,
    monitor_hint: Option<&MonitorDescriptor>,
) -> bool {
    if let Some(m) = monitor_hint {
        let ((tx, ty), (tw, th)) = target_overlay_bounds_for_monitor(m);
        let need = match (window.inner_position(), window.inner_size()) {
            (Ok(p), Ok(s)) => {
                #[cfg(target_os = "macos")]
                let (ax, ay, aw, ah) = {
                    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
                    (
                        (p.x as f64 / scale).round() as i32,
                        (p.y as f64 / scale).round() as i32,
                        (s.width as f64 / scale).round() as u32,
                        (s.height as f64 / scale).round() as u32,
                    )
                };
                #[cfg(not(target_os = "macos"))]
                let (ax, ay, aw, ah) = (p.x, p.y, s.width, s.height);
                overlay_bounds_need_refit((ax, ay), (aw, ah), (tx, ty), (tw, th))
            }
            _ => true,
        };
        if need {
            apply_window_rect(window, tx, ty, tw, th);
        }
        return need;
    }
    let Some(((tx, ty), (tw, th))) = target_overlay_bounds_for_window(window) else {
        return false;
    };
    let need = match (window.inner_position(), window.inner_size()) {
        (Ok(p), Ok(s)) => overlay_bounds_need_refit((p.x, p.y), (s.width, s.height), (tx, ty), (tw, th)),
        _ => true,
    };
    if need {
        let _ = window.set_position(PhysicalPosition::new(tx, ty));
        let _ = window.set_size(PhysicalSize::new(tw, th));
    }
    need
}

pub fn rect_intersects_work_area(
    ax: i32,
    ay: i32,
    aw: u32,
    ah: u32,
    bx: i32,
    by: i32,
    bw: u32,
    bh: u32,
) -> bool {
    let ax2 = ax.saturating_add(aw.min(i32::MAX as u32) as i32);
    let ay2 = ay.saturating_add(ah.min(i32::MAX as u32) as i32);
    let bx2 = bx.saturating_add(bw.min(i32::MAX as u32) as i32);
    let by2 = by.saturating_add(bh.min(i32::MAX as u32) as i32);
    let ix1 = ax.max(bx);
    let iy1 = ay.max(by);
    let ix2 = ax2.min(bx2);
    let iy2 = ay2.min(by2);
    ix2.saturating_sub(ix1) >= 120 && iy2.saturating_sub(iy1) >= 80
}

pub fn bounds_intersect_available_monitor_work_area(
    window: &WebviewWindow,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
) -> bool {
    if let Ok(monitors) = window.available_monitors() {
        for m in monitors {
            let work = m.work_area();
            if rect_intersects_work_area(
                pos.x,
                pos.y,
                size.width,
                size.height,
                work.position.x,
                work.position.y,
                work.size.width,
                work.size.height,
            ) {
                return true;
            }
        }
    }
    if let Ok(Some(m)) = window.current_monitor().or_else(|_| window.primary_monitor()) {
        let work = m.work_area();
        return rect_intersects_work_area(
            pos.x,
            pos.y,
            size.width,
            size.height,
            work.position.x,
            work.position.y,
            work.size.width,
            work.size.height,
        );
    }
    false
}

pub fn fit_normal_window_to_monitor(
    window: &WebviewWindow,
    monitor_hint: Option<&MonitorDescriptor>,
) {
    if let Some(m) = monitor_hint {
        let work = m.work_area;
        let scale = m.scale.max(0.5);
        let target_w = ((1280.0 * scale).round() as u32)
            .min((work.w as f64 * 0.85).round() as u32)
            .max(640)
            .min(work.w.max(320));
        let target_h = ((820.0 * scale).round() as u32)
            .min((work.h as f64 * 0.82).round() as u32)
            .max(480)
            .min(work.h.max(240));
        let x = work.x + ((work.w.saturating_sub(target_w)) / 2) as i32;
        let y = work.y + ((work.h.saturating_sub(target_h)) / 2) as i32;
        apply_window_rect(window, x, y, target_w, target_h);
        return;
    }
    if let Ok(Some(monitor)) = window.current_monitor().or_else(|_| window.primary_monitor()) {
        let work = monitor.work_area();
        let pos = work.position;
        let size = work.size;
        let scale = monitor.scale_factor();
        let target_w = ((1280.0 * scale).round() as u32)
            .min((size.width as f64 * 0.85).round() as u32)
            .max(640)
            .min(size.width.max(320));
        let target_h = ((820.0 * scale).round() as u32)
            .min((size.height as f64 * 0.82).round() as u32)
            .max(480)
            .min(size.height.max(240));
        let x = pos.x + ((size.width.saturating_sub(target_w)) / 2) as i32;
        let y = pos.y + ((size.height.saturating_sub(target_h)) / 2) as i32;
        let _ = window.set_size(PhysicalSize::new(target_w, target_h));
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_taskbar_work_area_insets() {
        let bottom = compute_work_area_insets((0, 0), (1920, 1079), (0, 0), (1920, 1032), 1.0);
        assert_eq!(
            bottom,
            SafeAreaInsets {
                top: 0,
                right: 0,
                bottom: 47,
                left: 0
            }
        );

        let hidpi = compute_work_area_insets((0, 0), (2560, 1439), (0, 0), (2560, 1368), 1.5);
        assert_eq!(
            hidpi,
            SafeAreaInsets {
                top: 0,
                right: 0,
                bottom: 47,
                left: 0
            }
        );

        let left = compute_work_area_insets((0, 0), (1920, 1079), (60, 0), (1860, 1080), 1.0);
        assert_eq!(
            left,
            SafeAreaInsets {
                top: 0,
                right: 0,
                bottom: 0,
                left: 60
            }
        );

        let hidden = compute_work_area_insets((0, 0), (1920, 1079), (0, 0), (1920, 1080), 1.0);
        assert_eq!(hidden, SafeAreaInsets::default());
    }

    #[test]
    fn computes_4_edge_windows_autohide_taskbar_reservation() {
        assert_eq!(
            compute_overlay_window_bounds((0, 0), (1920, 1080), TaskbarAutoHideEdge::Top, true),
            ((0, 1), (1920, 1079))
        );
        assert_eq!(
            compute_overlay_window_bounds((0, 0), (1920, 1080), TaskbarAutoHideEdge::Left, true),
            ((1, 0), (1919, 1080))
        );
        assert_eq!(
            compute_overlay_window_bounds((0, 0), (1920, 1080), TaskbarAutoHideEdge::Right, true),
            ((0, 0), (1919, 1080))
        );
        assert_eq!(
            compute_overlay_window_bounds((0, 0), (1920, 1080), TaskbarAutoHideEdge::Bottom, true),
            ((0, 0), (1920, 1079))
        );
        assert_eq!(
            compute_overlay_window_bounds((0, 0), (1920, 1080), TaskbarAutoHideEdge::Top, false),
            ((0, 0), (1920, 1080))
        );
    }

    #[test]
    fn detects_overlay_bounds_mismatch_with_tolerance() {
        assert!(!overlay_bounds_need_refit((0, 0), (1920, 1079), (0, 0), (1920, 1079)));
        assert!(!overlay_bounds_need_refit((0, 0), (1919, 1079), (0, 0), (1920, 1079)));
        assert!(overlay_bounds_need_refit((0, 0), (1280, 720), (0, 0), (1920, 1079)));
        assert!(overlay_bounds_need_refit((10, 0), (1920, 1079), (0, 0), (1920, 1079)));
    }

    #[test]
    fn gizmo_border_hit_test_covers_edges_and_corners_not_hollow_interior() {
        let quad = vec![
            Point2D { x: 100.0, y: 100.0 },
            Point2D { x: 500.0, y: 100.0 },
            Point2D { x: 500.0, y: 400.0 },
            Point2D { x: 100.0, y: 400.0 },
        ];
        assert!(point_on_quad_border(500.0, 100.0, &quad, 24.0, 16.0));
        assert!(point_on_quad_border(516.0, 86.0, &quad, 24.0, 16.0));
        assert!(point_on_quad_border(300.0, 100.0, &quad, 24.0, 16.0));
        assert!(point_on_quad_border(100.0, 260.0, &quad, 24.0, 16.0));
        assert!(point_on_quad_border(300.0, 114.0, &quad, 24.0, 16.0));
        assert!(!point_on_quad_border(300.0, 250.0, &quad, 24.0, 16.0));
        assert!(!point_on_quad_border(300.0, 60.0, &quad, 24.0, 16.0));
    }

    #[test]
    fn validates_work_area_intersection_bounds() {
        assert!(rect_intersects_work_area(100, 100, 1000, 700, 0, 0, 1920, 1032));
        assert!(!rect_intersects_work_area(2500, 200, 1000, 700, 0, 0, 1920, 1032));
        assert!(!rect_intersects_work_area(1880, 100, 1000, 700, 0, 0, 1920, 1032));
    }
}
