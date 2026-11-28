use crate::geometry::{
    emit_safe_area_insets, point_in_quad_padded, point_in_rect_padded, point_on_quad_border,
    read_window_safe_area_insets, refit_overlay_if_mismatched,
};
use crate::state::{
    apply_ignore_cursor, handle_system_theme_update, HitState, SafeAreaInsets, TaskbarAutoHideEdge,
};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, WebviewWindow};
use windows_sys::Win32::Foundation::POINT;
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegGetValueW, RegNotifyChangeKeyValue, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER,
    KEY_NOTIFY, REG_NOTIFY_CHANGE_LAST_SET, RRF_RT_REG_DWORD,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
};
use windows_sys::Win32::UI::Shell::{
    SHAppBarMessage, ABE_BOTTOM, ABE_LEFT, ABE_RIGHT, ABE_TOP, ABM_GETSTATE, ABM_GETTASKBARPOS,
    ABS_AUTOHIDE, APPBARDATA,
};
use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;

pub fn detect_windows_autohide_taskbar_edge() -> TaskbarAutoHideEdge {
    unsafe {
        let mut abd: APPBARDATA = std::mem::zeroed();
        abd.cbSize = std::mem::size_of::<APPBARDATA>() as u32;
        let state = SHAppBarMessage(ABM_GETSTATE, &mut abd);
        if (state as u32 & ABS_AUTOHIDE) == 0 {
            return TaskbarAutoHideEdge::None;
        }
        let ok = SHAppBarMessage(ABM_GETTASKBARPOS, &mut abd);
        if ok == 0 {
            return TaskbarAutoHideEdge::Bottom;
        }
        match abd.uEdge {
            ABE_LEFT => TaskbarAutoHideEdge::Left,
            ABE_TOP => TaskbarAutoHideEdge::Top,
            ABE_RIGHT => TaskbarAutoHideEdge::Right,
            ABE_BOTTOM => TaskbarAutoHideEdge::Bottom,
            _ => TaskbarAutoHideEdge::Bottom,
        }
    }
}

pub fn read_windows_accent_hex() -> Option<String> {
    let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\DWM\0"
        .encode_utf16()
        .collect();
    let val_name: Vec<u16> = "AccentColor\0".encode_utf16().collect();
    let mut raw: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;

    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            val_name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut raw as *mut u32).cast(),
            &mut size,
        )
    };
    if status == 0 {
        let r = raw & 0xFF;
        let g = (raw >> 8) & 0xFF;
        let b = (raw >> 16) & 0xFF;
        return Some(format!("#{:02X}{:02X}{:02X}", r, g, b));
    }
    None
}

pub fn read_windows_apps_dark() -> Option<bool> {
    let subkey: Vec<u16> =
        "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0"
            .encode_utf16()
            .collect();
    let val_name: Vec<u16> = "AppsUseLightTheme\0".encode_utf16().collect();
    let mut raw: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;

    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            val_name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut raw as *mut u32).cast(),
            &mut size,
        )
    };
    if status == 0 {
        return Some(raw == 0);
    }
    None
}

pub fn spawn_windows_theme_watchers(window: WebviewWindow, state: Arc<Mutex<HitState>>) {
    use std::thread;
    use std::time::Duration;

    let win_accent = window.clone();
    thread::spawn(move || {
        let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\DWM\0"
            .encode_utf16()
            .collect();
        let mut prev_accent = read_windows_accent_hex();
        loop {
            let mut hkey: HKEY = std::ptr::null_mut();
            let open_status = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    subkey.as_ptr(),
                    0,
                    KEY_NOTIFY,
                    &mut hkey,
                )
            };
            if open_status != 0 || hkey.is_null() {
                thread::sleep(Duration::from_secs(5));
                continue;
            }
            loop {
                let status = unsafe {
                    RegNotifyChangeKeyValue(
                        hkey,
                        0,
                        REG_NOTIFY_CHANGE_LAST_SET,
                        std::ptr::null_mut(),
                        0,
                    )
                };
                if status != 0 {
                    break;
                }
                let current = read_windows_accent_hex();
                if current != prev_accent {
                    prev_accent = current.clone();
                    let _ = win_accent.emit("system-accent-changed", current);
                }
            }
            unsafe {
                RegCloseKey(hkey);
            }
            thread::sleep(Duration::from_secs(1));
        }
    });

    let win_theme = window;
    thread::spawn(move || {
        let subkey: Vec<u16> =
            "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0"
                .encode_utf16()
                .collect();
        let mut prev_dark = read_windows_apps_dark();
        loop {
            let mut hkey: HKEY = std::ptr::null_mut();
            let open_status = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    subkey.as_ptr(),
                    0,
                    KEY_NOTIFY,
                    &mut hkey,
                )
            };
            if open_status != 0 || hkey.is_null() {
                thread::sleep(Duration::from_secs(5));
                continue;
            }
            loop {
                let status = unsafe {
                    RegNotifyChangeKeyValue(
                        hkey,
                        0,
                        REG_NOTIFY_CHANGE_LAST_SET,
                        std::ptr::null_mut(),
                        0,
                    )
                };
                if status != 0 {
                    break;
                }
                let current = read_windows_apps_dark();
                if current != prev_dark {
                    prev_dark = current;
                    if let Some(is_dark) = current {
                        handle_system_theme_update(&win_theme, &state, is_dark);
                    }
                }
            }
            unsafe {
                RegCloseKey(hkey);
            }
            thread::sleep(Duration::from_secs(1));
        }
    });
}

pub fn spawn_windows_overlay_poller(window: WebviewWindow, state: Arc<Mutex<HitState>>) {
    use std::thread;
    use std::time::Duration;

    thread::spawn(move || {
        let mut last_emitted_cursor: (f64, f64) = (-10000.0, -10000.0);
        let mut last_safe_insets: Option<SafeAreaInsets> = None;
        let mut last_monitor_sig: Option<((i32, i32), (u32, u32), TaskbarAutoHideEdge)> = None;
        let mut safe_check_ticks: u32 = 0;

        loop {
            thread::sleep(Duration::from_millis(12));

            let (
                is_overlay,
                initialized,
                auto_enabled,
                force_ct,
                drag_active,
                bar_rect,
                dock_rect,
                ui_rects,
                quads,
                gizmo_quad,
                last_ignore,
            ) = {
                let Ok(guard) = state.lock() else {
                    continue;
                };
                (
                    guard.is_overlay_mode,
                    guard.initialized,
                    guard.auto_passthrough,
                    guard.force_click_through,
                    guard.drag_active,
                    guard.bar_rect.clone(),
                    guard.dock_rect.clone(),
                    guard.ui_rects.clone(),
                    guard.quads.clone(),
                    guard.gizmo_quad.clone(),
                    guard.last_ignore,
                )
            };

            safe_check_ticks = safe_check_ticks.wrapping_add(1);
            if safe_check_ticks % 40 == 0 {
                if is_overlay {
                    if let Ok(Some(mon)) = window.current_monitor().or_else(|_| window.primary_monitor()) {
                        let edge = detect_windows_autohide_taskbar_edge();
                        let sig = (
                            (mon.position().x, mon.position().y),
                            (mon.size().width, mon.size().height),
                            edge,
                        );
                        if last_monitor_sig != Some(sig) {
                            last_monitor_sig = Some(sig);
                            if refit_overlay_if_mismatched(&window) {
                                emit_safe_area_insets(&window, true);
                            }
                        } else if refit_overlay_if_mismatched(&window) {
                            emit_safe_area_insets(&window, true);
                        }
                    }
                } else {
                    last_monitor_sig = None;
                }

                let current_insets = read_window_safe_area_insets(&window, is_overlay);
                if last_safe_insets != Some(current_insets) {
                    last_safe_insets = Some(current_insets);
                    let _ = window.emit("safe-area-insets-changed", current_insets);
                }
            }

            if !auto_enabled || !initialized {
                continue;
            }

            let mouse_down = unsafe {
                (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0
                    || (GetAsyncKeyState(VK_RBUTTON as i32) as u16 & 0x8000) != 0
                    || (GetAsyncKeyState(VK_MBUTTON as i32) as u16 & 0x8000) != 0
            };
            if mouse_down && (last_ignore == Some(false) || drag_active) {
                if last_ignore != Some(false) {
                    apply_ignore_cursor(&window, false);
                    if let Ok(mut guard) = state.lock() {
                        guard.last_ignore = Some(false);
                    }
                }
                continue;
            }

            let mut pt = POINT { x: 0, y: 0 };
            if unsafe { GetCursorPos(&mut pt) } == 0 {
                continue;
            }

            let Ok(win_pos) = window.inner_position() else {
                continue;
            };
            let scale = window.scale_factor().unwrap_or(1.0);
            let local_x = (pt.x - win_pos.x) as f64 / scale;
            let local_y = (pt.y - win_pos.y) as f64 / scale;

            if (local_x - last_emitted_cursor.0).abs() >= 2.0
                || (local_y - last_emitted_cursor.1).abs() >= 2.0
            {
                last_emitted_cursor = (local_x, local_y);
                let _ = window.emit("overlay-cursor-pos", (local_x, local_y));
            }

            let hit_bar = point_in_rect_padded(local_x, local_y, &bar_rect, 14.0);
            let hit_dock = point_in_rect_padded(local_x, local_y, &dock_rect, 14.0);
            let hit_extra_ui = ui_rects
                .iter()
                .any(|r| point_in_rect_padded(local_x, local_y, r, 10.0));
            let hit_ui = hit_bar || hit_dock || hit_extra_ui;
            let should_ignore = if force_ct {
                !hit_ui
            } else {
                let hit_board = quads
                    .iter()
                    .any(|q| point_in_quad_padded(local_x, local_y, q, 26.0));
                let hit_gizmo = gizmo_quad
                    .as_deref()
                    .map(|q| point_on_quad_border(local_x, local_y, q, 24.0, 16.0))
                    .unwrap_or(false);
                !(hit_ui || hit_board || hit_gizmo)
            };

            if last_ignore != Some(should_ignore) {
                apply_ignore_cursor(&window, should_ignore);
                if let Ok(mut guard) = state.lock() {
                    guard.last_ignore = Some(should_ignore);
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegDeleteTreeW, RegNotifyChangeKeyValue, RegOpenKeyExW,
        RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_NOTIFY, REG_DWORD,
        REG_NOTIFY_CHANGE_LAST_SET,
    };

    #[test]
    fn reads_real_windows_theme_and_accent() {
        let dark = read_windows_apps_dark();
        let accent = read_windows_accent_hex();
        let edge = detect_windows_autohide_taskbar_edge();
        println!("REAL_WINDOWS_REG: dark={dark:?}, accent={accent:?}, autohide={edge:?}");
        assert!(dark.is_some(), "AppsUseLightTheme should be readable on Windows");
        if let Some(ref hex) = accent {
            assert_eq!(hex.len(), 7);
            assert!(hex.starts_with('#'));
        }
    }

    #[test]
    fn reg_notify_wakes_immediately_without_polling() {
        let subkey: Vec<u16> = "Software\\PenpaAnywhereRegNotifyTest\0"
            .encode_utf16()
            .collect();
        let val_name: Vec<u16> = "TestDword\0".encode_utf16().collect();

        let mut hkey: HKEY = std::ptr::null_mut();
        let status = unsafe { RegCreateKeyW(HKEY_CURRENT_USER, subkey.as_ptr(), &mut hkey) };
        assert_eq!(status, 0, "RegCreateKeyW failed");

        let (tx, rx) = mpsc::channel();
        let subkey_watch = subkey.clone();
        let watcher = thread::spawn(move || {
            let mut watch_key: HKEY = std::ptr::null_mut();
            let open = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    subkey_watch.as_ptr(),
                    0,
                    KEY_NOTIFY,
                    &mut watch_key,
                )
            };
            assert_eq!(open, 0);
            tx.send("ready").unwrap();
            let notify_status = unsafe {
                RegNotifyChangeKeyValue(
                    watch_key,
                    0,
                    REG_NOTIFY_CHANGE_LAST_SET,
                    std::ptr::null_mut(),
                    0,
                )
            };
            unsafe {
                RegCloseKey(watch_key);
            }
            tx.send(if notify_status == 0 { "notified" } else { "err" })
                .unwrap();
        });

        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), "ready");
        thread::sleep(Duration::from_millis(40));

        let t0 = Instant::now();
        let new_val: u32 = 42;
        let set_status = unsafe {
            RegSetValueExW(
                hkey,
                val_name.as_ptr(),
                0,
                REG_DWORD,
                (&new_val as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            )
        };
        assert_eq!(set_status, 0);

        let evt = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let elapsed_ms = t0.elapsed().as_millis();
        println!("REG_NOTIFY_EVENT={evt} elapsed_ms={elapsed_ms}");
        assert_eq!(evt, "notified");
        assert!(elapsed_ms < 500, "RegNotifyChangeKeyValue should wake almost instantly");

        watcher.join().unwrap();
        unsafe {
            RegCloseKey(hkey);
            RegDeleteTreeW(HKEY_CURRENT_USER, subkey.as_ptr());
        }
    }
}
