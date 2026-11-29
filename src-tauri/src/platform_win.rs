use crate::attachment::{
    evaluate_window_attachments, AttachedWindowInfo, WindowTrackProbe,
};
use crate::monitors::{DesktopRect, MonitorDescriptor};
use crate::state::{handle_system_theme_update, HitState, TaskbarAutoHideEdge};
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, WebviewWindow};
use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, POINT, RECT};
use windows_sys::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    DWMWA_TRANSITIONS_FORCEDISABLED,
};
use windows_sys::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, MonitorFromPoint, HDC, HMONITOR, MONITORINFOEXW,
    MONITOR_DEFAULTTONEAREST,
};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegGetValueW, RegNotifyChangeKeyValue, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER,
    KEY_NOTIFY, REG_NOTIFY_CHANGE_LAST_SET, RRF_RT_REG_DWORD,
};
use windows_sys::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
};
use windows_sys::Win32::UI::Shell::{
    SHAppBarMessage, ABE_BOTTOM, ABE_LEFT, ABE_RIGHT, ABE_TOP, ABM_GETSTATE, ABM_GETTASKBARPOS,
    ABS_AUTOHIDE, APPBARDATA,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, EnumWindows, GetClassNameW, GetCursorPos, GetMessageW, GetWindowLongW,
    GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
    KillTimer, SetTimer, SetWindowPos, TranslateMessage, EVENT_OBJECT_CLOAKED,
    EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE, EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_SHOW,
    EVENT_OBJECT_UNCLOAKED, EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MINIMIZESTART, GWL_EXSTYLE,
    HWND_TOP, HWND_TOPMOST, MSG, OBJID_WINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_TIMER, WS_EX_LAYERED, WS_EX_TRANSPARENT,
};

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

pub fn read_cursor_desktop_pos() -> Option<(f64, f64)> {
    let mut pt = POINT { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut pt) } == 0 {
        return None;
    }
    Some((pt.x as f64, pt.y as f64))
}

pub fn is_any_mouse_button_down() -> bool {
    unsafe {
        (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_RBUTTON as i32) as u16 & 0x8000) != 0
            || (GetAsyncKeyState(VK_MBUTTON as i32) as u16 & 0x8000) != 0
    }
}

pub fn disable_window_transitions(window: &WebviewWindow) {
    if let Ok(hwnd) = window.hwnd() {
        let disabled: u32 = 1;
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_TRANSITIONS_FORCEDISABLED as u32,
                (&disabled as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

pub fn raise_window_no_activate(window: &WebviewWindow, always_on_top: bool) {
    if let Ok(hwnd) = window.hwnd() {
        let insert_after = if always_on_top {
            HWND_TOPMOST
        } else {
            HWND_TOP
        };
        unsafe {
            let _ = SetWindowPos(
                hwnd.0,
                insert_after,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }
}

pub fn detect_launch_monitor_id() -> Option<String> {
    unsafe {
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) == 0 {
            return None;
        }
        let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        if hmon.is_null() {
            return None;
        }
        let mut info: MONITORINFOEXW = std::mem::zeroed();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(hmon, &mut info.monitorInfo) == 0 {
            return None;
        }
        let end = info
            .szDevice
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(info.szDevice.len());
        let dev = String::from_utf16_lossy(&info.szDevice[..end]);
        if dev.is_empty() {
            None
        } else {
            Some(dev)
        }
    }
}

pub fn enumerate_windows_monitors() -> Vec<MonitorDescriptor> {
    const MONITORINFOF_PRIMARY: u32 = 1;

    struct CollectCtx {
        list: Vec<MonitorDescriptor>,
    }

    unsafe extern "system" fn enum_proc(
        hmon: HMONITOR,
        _hdc: HDC,
        _rc: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        let ctx = &mut *(data as *mut CollectCtx);
        let mut info: MONITORINFOEXW = std::mem::zeroed();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(hmon, &mut info.monitorInfo) == 0 {
            return 1;
        }
        let end = info
            .szDevice
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(info.szDevice.len());
        let dev = String::from_utf16_lossy(&info.szDevice[..end]);
        let id = if dev.is_empty() {
            format!("DISPLAY_{}", ctx.list.len() + 1)
        } else {
            dev
        };
        let r = info.monitorInfo.rcMonitor;
        let w = info.monitorInfo.rcWork;
        let mut dpi_x: u32 = 96;
        let mut dpi_y: u32 = 96;
        let scale = if GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) == 0
            && dpi_x >= 48
        {
            dpi_x as f64 / 96.0
        } else {
            1.0
        };
        let is_primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
        let display_name = id.strip_prefix("\\\\.\\").unwrap_or(&id).to_string();

        ctx.list.push(MonitorDescriptor {
            id,
            name: display_name,
            desktop_rect: DesktopRect {
                x: r.left,
                y: r.top,
                w: (r.right - r.left).max(1) as u32,
                h: (r.bottom - r.top).max(1) as u32,
            },
            work_area: DesktopRect {
                x: w.left,
                y: w.top,
                w: (w.right - w.left).max(1) as u32,
                h: (w.bottom - w.top).max(1) as u32,
            },
            scale,
            is_primary,
            is_launch: false,
        });
        1
    }

    let mut ctx = CollectCtx { list: Vec::new() };
    unsafe {
        let _ = EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(enum_proc),
            (&mut ctx as *mut CollectCtx) as LPARAM,
        );
    }
    ctx.list
}

fn read_windows_window_rect(hwnd: HWND) -> Option<(i32, i32, i32, i32)> {
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let ok = unsafe {
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            (&mut rect as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        );
        if hr == 0 {
            true
        } else {
            GetWindowRect(hwnd, &mut rect) != 0
        }
    };
    if !ok {
        return None;
    }
    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    if w <= 0 || h <= 0 {
        return None;
    }
    Some((rect.left, rect.top, w, h))
}

fn is_windows_window_cloaked(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED as u32,
            (&mut cloaked as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        ) == 0
            && cloaked != 0
    }
}

pub fn find_underlying_window_at(px: i32, py: i32) -> Option<AttachedWindowInfo> {
    struct FindCtx {
        px: i32,
        py: i32,
        self_pid: u32,
        found: Option<AttachedWindowInfo>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, data: LPARAM) -> BOOL {
        let ctx = &mut *(data as *mut FindCtx);
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
            return 1;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || pid == ctx.self_pid {
            return 1;
        }
        if is_windows_window_cloaked(hwnd) {
            return 1;
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_LAYERED) != 0 && (ex_style & WS_EX_TRANSPARENT) != 0 {
            return 1;
        }
        let mut class_buf = [0u16; 128];
        let class_len = GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32);
        let class_name = if class_len > 0 {
            String::from_utf16_lossy(&class_buf[..class_len as usize])
        } else {
            String::new()
        };
        if matches!(
            class_name.as_str(),
            "Progman"
                | "WorkerW"
                | "Shell_TrayWnd"
                | "Shell_SecondaryTrayWnd"
                | "Shell_InputSwitchTopLevelWindow"
                | "TaskListThumbnailWnd"
                | "NotifyIconOverflowWindow"
                | "TopLevelWindowForOverflowXamlIsland"
                | "EdgeUiInputTopWndClass"
                | "ForegroundStaging"
                | "Windows.UI.Core.CoreWindow"
        ) {
            return 1;
        }

        let Some((x, y, w, h)) = read_windows_window_rect(hwnd) else {
            return 1;
        };
        if w < 24 || h < 24 {
            return 1;
        }
        if ctx.px < x || ctx.px >= x + w || ctx.py < y || ctx.py >= y + h {
            return 1;
        }

        let mut title_buf = [0u16; 256];
        let title_len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
        let title = if title_len > 0 {
            String::from_utf16_lossy(&title_buf[..title_len as usize])
                .trim()
                .to_string()
        } else {
            String::new()
        };
        let display_title = if title.is_empty() {
            if class_name.is_empty() {
                "Window".to_string()
            } else {
                class_name
            }
        } else {
            title
        };

        ctx.found = Some(AttachedWindowInfo {
            handle: hwnd as usize as u64,
            title: display_title,
            rect: DesktopRect {
                x,
                y,
                w: w as u32,
                h: h as u32,
            },
        });
        0
    }

    let mut ctx = FindCtx {
        px,
        py,
        self_pid: std::process::id(),
        found: None,
    };
    unsafe {
        let _ = EnumWindows(Some(enum_proc), (&mut ctx as *mut FindCtx) as LPARAM);
    }
    ctx.found
}

pub fn query_tracked_window(handle: u64) -> WindowTrackProbe {
    let hwnd = handle as usize as HWND;
    unsafe {
        if IsWindow(hwnd) == 0 {
            return WindowTrackProbe::Closed;
        }
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 || is_windows_window_cloaked(hwnd) {
            return WindowTrackProbe::HiddenOrMinimized;
        }
    }
    match read_windows_window_rect(hwnd) {
        Some((x, y, w, h)) => WindowTrackProbe::Alive { x, y, w, h },
        None => WindowTrackProbe::HiddenOrMinimized,
    }
}

struct WinEventTrackerCtx {
    app: AppHandle,
    state: Arc<Mutex<HitState>>,
    running: Arc<AtomicBool>,
}

thread_local! {
    static WIN_EVENT_TRACKER_CTX: RefCell<Option<WinEventTrackerCtx>> = const { RefCell::new(None) };
}

unsafe extern "system" fn win_event_proc(
    _hook: HWINEVENTHOOK,
    _event: u32,
    hwnd: HWND,
    id_object: i32,
    _id_child: i32,
    _event_thread: u32,
    _event_time: u32,
) {
    if hwnd.is_null() || id_object != OBJID_WINDOW {
        return;
    }
    let handle = hwnd as usize as u64;
    WIN_EVENT_TRACKER_CTX.with(|cell| {
        let borrow = cell.borrow();
        let Some(ctx) = borrow.as_ref() else {
            return;
        };
        if !ctx.running.load(Ordering::Acquire) {
            return;
        }
        let is_tracked = ctx
            .state
            .lock()
            .map(|g| g.window_attachments.values().any(|a| a.window_handle == handle))
            .unwrap_or(false);
        if is_tracked {
            evaluate_window_attachments(&ctx.app, &ctx.state, &ctx.running);
        }
    });
}

/// Event-driven Windows attachment tracker using `SetWinEventHook`.
/// Runs on a dedicated thread only while at least one element is attached, consuming ~0% CPU
/// when tracked windows are stationary. Falls back to adaptive polling only if the OS denies
/// hook registration.
pub fn spawn_windows_attachment_tracker(
    app: AppHandle,
    state: Arc<Mutex<HitState>>,
    running: Arc<AtomicBool>,
) {
    use std::thread;
    use std::time::{Duration, Instant};

    thread::spawn(move || {
        let flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
        let ranges: &[(u32, u32)] = &[
            (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
            (EVENT_OBJECT_DESTROY, EVENT_OBJECT_DESTROY),
            (EVENT_OBJECT_SHOW, EVENT_OBJECT_HIDE),
            (EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
            (EVENT_OBJECT_CLOAKED, EVENT_OBJECT_UNCLOAKED),
        ];

        WIN_EVENT_TRACKER_CTX.with(|cell| {
            *cell.borrow_mut() = Some(WinEventTrackerCtx {
                app: app.clone(),
                state: Arc::clone(&state),
                running: Arc::clone(&running),
            });
        });

        let mut hooks: Vec<HWINEVENTHOOK> = Vec::with_capacity(ranges.len());
        for &(min_ev, max_ev) in ranges {
            let h = unsafe {
                SetWinEventHook(min_ev, max_ev, std::ptr::null_mut(), Some(win_event_proc), 0, 0, flags)
            };
            if !h.is_null() {
                hooks.push(h);
            }
        }

        if hooks.is_empty() {
            // External OS boundary: if SetWinEventHook failed to register any hook, use adaptive polling.
            WIN_EVENT_TRACKER_CTX.with(|cell| {
                *cell.borrow_mut() = None;
            });
            let mut last_active = Instant::now();
            while running.load(Ordering::Acquire) {
                if evaluate_window_attachments(&app, &state, &running) {
                    last_active = Instant::now();
                }
                let sleep_ms = if last_active.elapsed() < Duration::from_millis(500) {
                    16
                } else {
                    80
                };
                thread::sleep(Duration::from_millis(sleep_ms));
            }
            return;
        }

        let timer_id = unsafe { SetTimer(std::ptr::null_mut(), 0, 250, None) };
        let mut msg: MSG = unsafe { std::mem::zeroed() };
        while running.load(Ordering::Acquire) {
            let ret = unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) };
            if ret <= 0 {
                break;
            }
            if msg.message == WM_TIMER {
                if !running.load(Ordering::Acquire) {
                    break;
                }
                evaluate_window_attachments(&app, &state, &running);
            }
            unsafe {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }

        if timer_id != 0 {
            unsafe {
                KillTimer(std::ptr::null_mut(), timer_id);
            }
        }
        for h in hooks {
            unsafe {
                UnhookWinEvent(h);
            }
        }
        WIN_EVENT_TRACKER_CTX.with(|cell| {
            *cell.borrow_mut() = None;
        });
    });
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
