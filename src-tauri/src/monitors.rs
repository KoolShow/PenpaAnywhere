use serde::{Deserialize, Serialize};
use tauri::AppHandle;

/// Desktop-space rectangle:
/// - On Windows: virtual desktop physical pixels.
/// - On macOS: unified CoreGraphics/AppKit logical points (matches WKWebView CSS px).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorDescriptor {
    pub id: String,
    pub name: String,
    pub desktop_rect: DesktopRect,
    pub work_area: DesktopRect,
    pub scale: f64,
    pub is_primary: bool,
    pub is_launch: bool,
}

pub fn sanitize_id_for_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        }
    }
    if out.is_empty() {
        "default".to_string()
    } else {
        out
    }
}

pub fn overlay_label_for_monitor(monitor_id: &str) -> String {
    format!("overlay-{}", sanitize_id_for_label(monitor_id))
}

pub fn dock_label_for_id(surface_id: &str) -> String {
    let trimmed = surface_id.strip_prefix("dock-").unwrap_or(surface_id);
    format!("dock-{}", sanitize_id_for_label(trimmed))
}

pub fn resolve_main_monitor(
    monitors: &[MonitorDescriptor],
    preferred_id: Option<&str>,
) -> Option<MonitorDescriptor> {
    if let Some(pid) = preferred_id {
        if let Some(m) = monitors.iter().find(|m| m.id == pid) {
            return Some(m.clone());
        }
    }
    if let Some(m) = monitors.iter().find(|m| m.is_launch) {
        return Some(m.clone());
    }
    if let Some(m) = monitors.iter().find(|m| m.is_primary) {
        return Some(m.clone());
    }
    monitors.first().cloned()
}

pub fn find_monitor_for_point(
    monitors: &[MonitorDescriptor],
    px: i32,
    py: i32,
) -> Option<MonitorDescriptor> {
    for m in monitors {
        let r = m.desktop_rect;
        let x2 = r.x.saturating_add(r.w.min(i32::MAX as u32) as i32);
        let y2 = r.y.saturating_add(r.h.min(i32::MAX as u32) as i32);
        if px >= r.x && px < x2 && py >= r.y && py < y2 {
            return Some(m.clone());
        }
    }
    monitors
        .iter()
        .min_by_key(|m| {
            let r = m.desktop_rect;
            let x2 = r.x.saturating_add(r.w.min(i32::MAX as u32) as i32);
            let y2 = r.y.saturating_add(r.h.min(i32::MAX as u32) as i32);
            let cx = px.clamp(r.x, x2);
            let cy = py.clamp(r.y, y2);
            let dx = (px - cx) as i64;
            let dy = (py - cy) as i64;
            dx * dx + dy * dy
        })
        .cloned()
}

pub fn mark_launch_monitor(monitors: &mut [MonitorDescriptor], launch_id: Option<&str>) {
    let effective_launch = launch_id
        .filter(|lid| monitors.iter().any(|m| m.id == *lid))
        .map(|s| s.to_string())
        .or_else(|| monitors.iter().find(|m| m.is_primary).map(|m| m.id.clone()))
        .or_else(|| monitors.first().map(|m| m.id.clone()));

    for m in monitors.iter_mut() {
        m.is_launch = effective_launch.as_deref() == Some(m.id.as_str());
    }
}

/// Enumerate connected monitors.
/// On Windows, uses Win32 `EnumDisplayMonitors` + `GetDpiForMonitor`. If Windows transiently
/// returns an empty list during a display-mode / RDP transition, retains `previous` instead of
/// switching to an incompatible ID scheme.
pub fn enumerate_monitors(
    app: &AppHandle,
    launch_id: Option<&str>,
    previous: &[MonitorDescriptor],
) -> Vec<MonitorDescriptor> {
    #[cfg(windows)]
    {
        let _ = app;
        let mut list = crate::platform_win::enumerate_windows_monitors();
        if list.is_empty() && !previous.is_empty() {
            return previous.to_vec();
        }
        mark_launch_monitor(&mut list, launch_id);
        list
    }

    #[cfg(not(windows))]
    {
        let _ = previous;
        let mut list = enumerate_monitors_tauri(app);
        mark_launch_monitor(&mut list, launch_id);
        list
    }
}

#[cfg(not(windows))]
fn enumerate_monitors_tauri(app: &AppHandle) -> Vec<MonitorDescriptor> {
    let primary = app.primary_monitor().ok().flatten();
    let Ok(list) = app.available_monitors() else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(list.len());
    for (idx, m) in list.into_iter().enumerate() {
        let pos = m.position();
        let size = m.size();
        let work = m.work_area();
        let is_primary = primary
            .as_ref()
            .map(|p| p.position() == pos && p.size() == size)
            .unwrap_or(idx == 0);
        let name = m
            .name()
            .cloned()
            .unwrap_or_else(|| format!("Display {}", idx + 1));

        // On macOS, AppKit/CoreGraphics desktop coordinates and WKWebView CSS pixels share one
        // unified Logical Point space, whereas tao's PhysicalPosition scales by scale_factor().
        #[cfg(target_os = "macos")]
        let (rect_x, rect_y, rect_w, rect_h, work_x, work_y, work_w, work_h, norm_scale) = {
            let s = m.scale_factor().max(0.5);
            (
                (pos.x as f64 / s).round() as i32,
                (pos.y as f64 / s).round() as i32,
                ((size.width as f64 / s).round() as u32).max(1),
                ((size.height as f64 / s).round() as u32).max(1),
                (work.position.x as f64 / s).round() as i32,
                (work.position.y as f64 / s).round() as i32,
                ((work.size.width as f64 / s).round() as u32).max(1),
                ((work.size.height as f64 / s).round() as u32).max(1),
                1.0_f64,
            )
        };
        #[cfg(not(target_os = "macos"))]
        let (rect_x, rect_y, rect_w, rect_h, work_x, work_y, work_w, work_h, norm_scale) = (
            pos.x,
            pos.y,
            size.width.max(1),
            size.height.max(1),
            work.position.x,
            work.position.y,
            work.size.width.max(1),
            work.size.height.max(1),
            m.scale_factor(),
        );

        let id = format!("MON_{}_{}_{}", idx, rect_x, rect_y);
        out.push(MonitorDescriptor {
            id,
            name,
            desktop_rect: DesktopRect {
                x: rect_x,
                y: rect_y,
                w: rect_w,
                h: rect_h,
            },
            work_area: DesktopRect {
                x: work_x,
                y: work_y,
                w: work_w,
                h: work_h,
            },
            scale: norm_scale,
            is_primary,
            is_launch: false,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_launch_and_primary_monitors_and_negative_coords() {
        let primary = MonitorDescriptor {
            id: "\\\\.\\DISPLAY1".to_string(),
            name: "DISPLAY1".to_string(),
            desktop_rect: DesktopRect {
                x: 0,
                y: 0,
                w: 3840,
                h: 2160,
            },
            work_area: DesktopRect {
                x: 0,
                y: 0,
                w: 3840,
                h: 2088,
            },
            scale: 1.5,
            is_primary: true,
            is_launch: false,
        };
        let left_launch = MonitorDescriptor {
            id: "\\\\.\\DISPLAY2".to_string(),
            name: "DISPLAY2".to_string(),
            desktop_rect: DesktopRect {
                x: -1920,
                y: 0,
                w: 1920,
                h: 1080,
            },
            work_area: DesktopRect {
                x: -1920,
                y: 0,
                w: 1920,
                h: 1040,
            },
            scale: 1.0,
            is_primary: false,
            is_launch: true,
        };
        let both = vec![primary.clone(), left_launch.clone()];

        let chosen = resolve_main_monitor(&both, None).unwrap();
        assert_eq!(chosen.id, "\\\\.\\DISPLAY2");
        assert!(chosen.is_launch);
        assert!(!chosen.is_primary);

        let only_primary = vec![primary.clone()];
        let fallback = resolve_main_monitor(&only_primary, Some("\\\\.\\DISPLAY2")).unwrap();
        assert_eq!(fallback.id, "\\\\.\\DISPLAY1");
        assert!(fallback.is_primary);

        let hit_left = find_monitor_for_point(&both, -400, 500).unwrap();
        assert_eq!(hit_left.id, "\\\\.\\DISPLAY2");
        let hit_right = find_monitor_for_point(&both, 1200, 800).unwrap();
        assert_eq!(hit_right.id, "\\\\.\\DISPLAY1");

        assert_eq!(overlay_label_for_monitor("\\\\.\\DISPLAY2"), "overlay-DISPLAY2");
        assert_eq!(dock_label_for_id("dock-grid_primary"), "dock-grid_primary");
        assert_eq!(dock_label_for_id("grid_primary"), "dock-grid_primary");
    }
}
