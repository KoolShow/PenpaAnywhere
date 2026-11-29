use crate::attachment::{
    evaluate_window_attachments, AttachedWindowInfo, WindowTrackProbe,
};
use crate::monitors::{find_monitor_for_point, DesktopRect, MonitorDescriptor};
use crate::state::{handle_system_theme_update, HitState};
use std::ffi::{c_char, c_void, CStr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, WebviewWindow};

pub fn read_cursor_desktop_pos() -> Option<(f64, f64)> {
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> *const c_void;
        fn CGEventGetLocation(event: *const c_void) -> CGPoint;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    unsafe {
        let ev = CGEventCreate(std::ptr::null());
        if ev.is_null() {
            return None;
        }
        let loc = CGEventGetLocation(ev);
        CFRelease(ev);
        Some((loc.x, loc.y))
    }
}

pub fn is_any_mouse_button_down() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceButtonState(state_id: i32, button: u32) -> bool;
    }

    const K_COMBINED_SESSION_STATE: i32 = 0;
    unsafe {
        CGEventSourceButtonState(K_COMBINED_SESSION_STATE, 0)
            || CGEventSourceButtonState(K_COMBINED_SESSION_STATE, 1)
            || CGEventSourceButtonState(K_COMBINED_SESSION_STATE, 2)
    }
}

pub fn detect_launch_monitor_id(monitors: &[MonitorDescriptor]) -> Option<String> {
    let (cx, cy) = read_cursor_desktop_pos()?;
    find_monitor_for_point(monitors, cx.round() as i32, cy.round() as i32).map(|m| m.id)
}

pub fn raise_window_no_activate(window: &WebviewWindow, always_on_top: bool) {
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        let _ = win.set_always_on_top(always_on_top);
        if let Ok(ns_win) = win.ns_window() {
            #[link(name = "objc")]
            extern "C" {
                fn sel_registerName(name: *const c_char) -> *const c_void;
                fn objc_msgSend();
            }
            unsafe {
                let sel = sel_registerName(b"orderFront:\0".as_ptr().cast());
                let send: extern "C" fn(*mut c_void, *const c_void, *mut c_void) =
                    std::mem::transmute(objc_msgSend as *const ());
                send(ns_win, sel, std::ptr::null_mut());
            }
        }
    });
}

mod window_track {
    use super::{AttachedWindowInfo, DesktopRect, WindowTrackProbe};
    use std::ffi::{c_char, c_void, CStr};

    type CFTypeRef = *const c_void;
    type CFArrayRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CFTypeID = usize;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT32_TYPE: isize = 3;
    const K_CF_NUMBER_SINT64_TYPE: isize = 4;
    const K_CF_NUMBER_FLOAT64_TYPE: isize = 6;
    const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
    const K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW: u32 = 1 << 3;
    const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
        fn CGRectMakeWithDictionaryRepresentation(
            dict: CFDictionaryRef,
            rect: *mut CGRect,
        ) -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(the_array: CFArrayRef) -> isize;
        fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: isize) -> CFTypeRef;
        fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: CFTypeRef) -> CFTypeRef;
        fn CFStringCreateWithCString(
            alloc: CFAllocatorRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> bool;
        fn CFGetTypeID(cf: CFTypeRef) -> CFTypeID;
        fn CFNumberGetTypeID() -> CFTypeID;
        fn CFStringGetTypeID() -> CFTypeID;
        fn CFBooleanGetTypeID() -> CFTypeID;
        fn CFNumberGetValue(number: CFTypeRef, the_type: isize, value_ptr: *mut c_void) -> bool;
        fn CFBooleanGetValue(boolean: CFTypeRef) -> bool;
        fn CFRelease(cf: CFTypeRef);
    }

    unsafe fn make_cf_str(cstr: &'static [u8]) -> CFStringRef {
        CFStringCreateWithCString(
            std::ptr::null(),
            cstr.as_ptr().cast(),
            K_CF_STRING_ENCODING_UTF8,
        )
    }

    unsafe fn dict_get_i32(dict: CFDictionaryRef, key: CFStringRef) -> Option<i32> {
        let val = CFDictionaryGetValue(dict, key);
        if val.is_null() || CFGetTypeID(val) != CFNumberGetTypeID() {
            return None;
        }
        let mut out: i32 = 0;
        if CFNumberGetValue(val, K_CF_NUMBER_SINT32_TYPE, (&mut out as *mut i32).cast()) {
            Some(out)
        } else {
            None
        }
    }

    unsafe fn dict_get_i64(dict: CFDictionaryRef, key: CFStringRef) -> Option<i64> {
        let val = CFDictionaryGetValue(dict, key);
        if val.is_null() || CFGetTypeID(val) != CFNumberGetTypeID() {
            return None;
        }
        let mut out: i64 = 0;
        if CFNumberGetValue(val, K_CF_NUMBER_SINT64_TYPE, (&mut out as *mut i64).cast()) {
            Some(out)
        } else {
            None
        }
    }

    unsafe fn dict_get_f64(dict: CFDictionaryRef, key: CFStringRef) -> Option<f64> {
        let val = CFDictionaryGetValue(dict, key);
        if val.is_null() || CFGetTypeID(val) != CFNumberGetTypeID() {
            return None;
        }
        let mut out: f64 = 0.0;
        if CFNumberGetValue(val, K_CF_NUMBER_FLOAT64_TYPE, (&mut out as *mut f64).cast()) {
            Some(out)
        } else {
            None
        }
    }

    unsafe fn dict_get_bool(dict: CFDictionaryRef, key: CFStringRef) -> Option<bool> {
        let val = CFDictionaryGetValue(dict, key);
        if val.is_null() {
            return None;
        }
        let tid = CFGetTypeID(val);
        if tid == CFBooleanGetTypeID() {
            Some(CFBooleanGetValue(val))
        } else if tid == CFNumberGetTypeID() {
            let mut out: i32 = 0;
            if CFNumberGetValue(val, K_CF_NUMBER_SINT32_TYPE, (&mut out as *mut i32).cast()) {
                Some(out != 0)
            } else {
                None
            }
        } else {
            None
        }
    }

    unsafe fn dict_get_string(dict: CFDictionaryRef, key: CFStringRef) -> Option<String> {
        let val = CFDictionaryGetValue(dict, key);
        if val.is_null() || CFGetTypeID(val) != CFStringGetTypeID() {
            return None;
        }
        let mut buf = [0u8; 256];
        if CFStringGetCString(
            val,
            buf.as_mut_ptr().cast(),
            buf.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
        ) {
            CStr::from_ptr(buf.as_ptr().cast())
                .to_str()
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        }
    }

    unsafe fn dict_get_rect(dict: CFDictionaryRef, key: CFStringRef) -> Option<(i32, i32, i32, i32)> {
        let val = CFDictionaryGetValue(dict, key);
        if val.is_null() {
            return None;
        }
        let mut rect = CGRect::default();
        if !CGRectMakeWithDictionaryRepresentation(val, &mut rect) {
            return None;
        }
        let w = rect.size.width.round() as i32;
        let h = rect.size.height.round() as i32;
        if w <= 0 || h <= 0 {
            return None;
        }
        Some((
            rect.origin.x.round() as i32,
            rect.origin.y.round() as i32,
            w,
            h,
        ))
    }

    pub fn find_underlying_window_at(px: i32, py: i32) -> Option<AttachedWindowInfo> {
        let self_pid = std::process::id() as i32;
        unsafe {
            let list = CGWindowListCopyWindowInfo(
                K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
                0,
            );
            if list.is_null() {
                return None;
            }
            let k_num = make_cf_str(b"kCGWindowNumber\0");
            let k_pid = make_cf_str(b"kCGWindowOwnerPID\0");
            let k_layer = make_cf_str(b"kCGWindowLayer\0");
            let k_alpha = make_cf_str(b"kCGWindowAlpha\0");
            let k_bounds = make_cf_str(b"kCGWindowBounds\0");
            let k_owner = make_cf_str(b"kCGWindowOwnerName\0");
            let k_name = make_cf_str(b"kCGWindowName\0");

            let count = CFArrayGetCount(list);
            let mut found: Option<AttachedWindowInfo> = None;
            for i in 0..count {
                let dict = CFArrayGetValueAtIndex(list, i);
                if dict.is_null() {
                    continue;
                }
                let pid = dict_get_i32(dict, k_pid).unwrap_or(0);
                if pid <= 0 || pid == self_pid {
                    continue;
                }
                let layer = dict_get_i32(dict, k_layer).unwrap_or(0);
                if layer != 0 {
                    continue;
                }
                let alpha = dict_get_f64(dict, k_alpha).unwrap_or(1.0);
                if alpha <= 0.01 {
                    continue;
                }
                let Some((x, y, w, h)) = dict_get_rect(dict, k_bounds) else {
                    continue;
                };
                if w < 24 || h < 24 {
                    continue;
                }
                if px < x || px >= x + w || py < y || py >= y + h {
                    continue;
                }
                let Some(win_num) = dict_get_i64(dict, k_num).filter(|&n| n > 0) else {
                    continue;
                };
                let title = dict_get_string(dict, k_name)
                    .or_else(|| dict_get_string(dict, k_owner))
                    .unwrap_or_else(|| "Window".to_string());
                found = Some(AttachedWindowInfo {
                    handle: win_num as u64,
                    title,
                    rect: DesktopRect {
                        x,
                        y,
                        w: w as u32,
                        h: h as u32,
                    },
                });
                break;
            }

            for k in [k_num, k_pid, k_layer, k_alpha, k_bounds, k_owner, k_name] {
                if !k.is_null() {
                    CFRelease(k);
                }
            }
            CFRelease(list);
            found
        }
    }

    pub fn query_tracked_window(handle: u64) -> WindowTrackProbe {
        let Ok(win_id) = u32::try_from(handle) else {
            return WindowTrackProbe::Closed;
        };
        unsafe {
            let list = CGWindowListCopyWindowInfo(K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW, win_id);
            if list.is_null() {
                return WindowTrackProbe::Closed;
            }
            let count = CFArrayGetCount(list);
            if count <= 0 {
                CFRelease(list);
                return WindowTrackProbe::Closed;
            }
            let dict = CFArrayGetValueAtIndex(list, 0);
            if dict.is_null() {
                CFRelease(list);
                return WindowTrackProbe::Closed;
            }
            let k_bounds = make_cf_str(b"kCGWindowBounds\0");
            let k_onscreen = make_cf_str(b"kCGWindowIsOnscreen\0");
            let onscreen = dict_get_bool(dict, k_onscreen).unwrap_or(true);
            let res = if !onscreen {
                WindowTrackProbe::HiddenOrMinimized
            } else if let Some((x, y, w, h)) = dict_get_rect(dict, k_bounds) {
                WindowTrackProbe::Alive { x, y, w, h }
            } else {
                WindowTrackProbe::HiddenOrMinimized
            };
            if !k_bounds.is_null() {
                CFRelease(k_bounds);
            }
            if !k_onscreen.is_null() {
                CFRelease(k_onscreen);
            }
            CFRelease(list);
            res
        }
    }
}

pub fn find_underlying_window_at(px: i32, py: i32) -> Option<AttachedWindowInfo> {
    window_track::find_underlying_window_at(px, py)
}

pub fn query_tracked_window(handle: u64) -> WindowTrackProbe {
    window_track::query_tracked_window(handle)
}

/// Adaptive polling attachment tracker for macOS (decoupled from the cursor hit-test loop).
/// Polls at ~80ms when stationary and boosts to ~16ms while any tracked window is moving.
pub fn spawn_macos_attachment_tracker(
    app: AppHandle,
    state: Arc<Mutex<HitState>>,
    running: Arc<AtomicBool>,
) {
    thread::spawn(move || {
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
    });
}

pub fn read_macos_accent_hex() -> Option<String> {
    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CFTypeID = usize;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT32_TYPE: isize = 3;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFPreferencesAnyApplication: CFStringRef;
        fn CFStringCreateWithCString(
            alloc: CFAllocatorRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFPreferencesAppSynchronize(application_id: CFStringRef) -> bool;
        fn CFPreferencesCopyAppValue(key: CFStringRef, application_id: CFStringRef) -> CFTypeRef;
        fn CFGetTypeID(cf: CFTypeRef) -> CFTypeID;
        fn CFNumberGetTypeID() -> CFTypeID;
        fn CFStringGetTypeID() -> CFTypeID;
        fn CFNumberGetValue(number: CFTypeRef, the_type: isize, value_ptr: *mut c_void) -> bool;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> bool;
        fn CFRelease(cf: CFTypeRef);
    }

    unsafe {
        let key_cstr = b"AppleAccentColor\0";
        let key = CFStringCreateWithCString(
            std::ptr::null(),
            key_cstr.as_ptr().cast(),
            K_CF_STRING_ENCODING_UTF8,
        );
        if key.is_null() {
            return None;
        }
        let _ = CFPreferencesAppSynchronize(kCFPreferencesAnyApplication);
        let val = CFPreferencesCopyAppValue(key, kCFPreferencesAnyApplication);
        CFRelease(key);
        if val.is_null() {
            return None;
        }

        let type_id = CFGetTypeID(val);
        let mut parsed_code: Option<i32> = None;

        if type_id == CFNumberGetTypeID() {
            let mut num: i32 = 0;
            if CFNumberGetValue(val, K_CF_NUMBER_SINT32_TYPE, (&mut num as *mut i32).cast()) {
                parsed_code = Some(num);
            }
        } else if type_id == CFStringGetTypeID() {
            let mut buf = [0u8; 32];
            if CFStringGetCString(
                val,
                buf.as_mut_ptr().cast(),
                buf.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
            ) {
                if let Ok(s) = CStr::from_ptr(buf.as_ptr().cast()).to_str() {
                    parsed_code = s.trim().parse::<i32>().ok();
                }
            }
        }
        CFRelease(val);

        let hex = match parsed_code? {
            -1 => "#8E8E93",
            0 => "#FF3B30",
            1 => "#FF9500",
            2 => "#FFCC00",
            3 => "#34C759",
            4 => "#007AFF",
            5 => "#AF52DE",
            6 => "#FF2D55",
            _ => return None,
        };
        Some(hex.to_string())
    }
}

pub fn read_macos_apps_dark() -> Option<bool> {
    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CFTypeID = usize;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFPreferencesAnyApplication: CFStringRef;
        fn CFStringCreateWithCString(
            alloc: CFAllocatorRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFPreferencesAppSynchronize(application_id: CFStringRef) -> bool;
        fn CFPreferencesCopyAppValue(key: CFStringRef, application_id: CFStringRef) -> CFTypeRef;
        fn CFGetTypeID(cf: CFTypeRef) -> CFTypeID;
        fn CFStringGetTypeID() -> CFTypeID;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> bool;
        fn CFRelease(cf: CFTypeRef);
    }

    unsafe {
        let key_cstr = b"AppleInterfaceStyle\0";
        let key = CFStringCreateWithCString(
            std::ptr::null(),
            key_cstr.as_ptr().cast(),
            K_CF_STRING_ENCODING_UTF8,
        );
        if key.is_null() {
            return None;
        }
        let _ = CFPreferencesAppSynchronize(kCFPreferencesAnyApplication);
        let val = CFPreferencesCopyAppValue(key, kCFPreferencesAnyApplication);
        CFRelease(key);
        if val.is_null() {
            return Some(false);
        }
        let mut is_dark = false;
        if CFGetTypeID(val) == CFStringGetTypeID() {
            let mut buf = [0u8; 32];
            if CFStringGetCString(
                val,
                buf.as_mut_ptr().cast(),
                buf.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
            ) {
                if let Ok(s) = CStr::from_ptr(buf.as_ptr().cast()).to_str() {
                    is_dark = s.trim().eq_ignore_ascii_case("Dark");
                }
            }
        }
        CFRelease(val);
        Some(is_dark)
    }
}

pub fn spawn_macos_theme_watcher(window: WebviewWindow, state: Arc<Mutex<HitState>>) {
    type CFNotificationCenterRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CFNotificationCallback = extern "C" fn(
        center: CFNotificationCenterRef,
        observer: *mut c_void,
        name: CFStringRef,
        object: *const c_void,
        user_info: CFDictionaryRef,
    );

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NOTIFICATION_SUSPENSION_BEHAVIOR_DELIVER_IMMEDIATELY: isize = 4;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFNotificationCenterGetDistributedCenter() -> CFNotificationCenterRef;
        fn CFNotificationCenterAddObserver(
            center: CFNotificationCenterRef,
            observer: *const c_void,
            callback: CFNotificationCallback,
            name: CFStringRef,
            object: *const c_void,
            suspension_behavior: isize,
        );
        fn CFStringCreateWithCString(
            alloc: CFAllocatorRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFRelease(cf: *const c_void);
        fn CFRunLoopRun();
    }

    struct MacThemeObserverCtx {
        window: WebviewWindow,
        state: Arc<Mutex<HitState>>,
        last_accent: Mutex<Option<String>>,
        last_dark: Mutex<Option<bool>>,
    }

    extern "C" fn on_accent_changed(
        _center: CFNotificationCenterRef,
        observer: *mut c_void,
        _name: CFStringRef,
        _object: *const c_void,
        _user_info: CFDictionaryRef,
    ) {
        if observer.is_null() {
            return;
        }
        let ctx = unsafe { &*(observer as *const MacThemeObserverCtx) };
        let current = read_macos_accent_hex();
        let changed = if let Ok(mut prev) = ctx.last_accent.lock() {
            if *prev != current {
                *prev = current.clone();
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            let _ = ctx.window.emit("system-accent-changed", current);
        }
    }

    extern "C" fn on_interface_theme_changed(
        _center: CFNotificationCenterRef,
        observer: *mut c_void,
        _name: CFStringRef,
        _object: *const c_void,
        _user_info: CFDictionaryRef,
    ) {
        if observer.is_null() {
            return;
        }
        let ctx = unsafe { &*(observer as *const MacThemeObserverCtx) };
        let current = read_macos_apps_dark();
        let changed = if let Ok(mut prev) = ctx.last_dark.lock() {
            if *prev != current {
                *prev = current;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            if let Some(is_dark) = current {
                handle_system_theme_update(&ctx.window, &ctx.state, is_dark);
            }
        }
    }

    thread::spawn(move || {
        let ctx = Box::into_raw(Box::new(MacThemeObserverCtx {
            window,
            state,
            last_accent: Mutex::new(read_macos_accent_hex()),
            last_dark: Mutex::new(read_macos_apps_dark()),
        }));
        unsafe {
            let center = CFNotificationCenterGetDistributedCenter();
            if center.is_null() {
                return;
            }
            let accent_name = CFStringCreateWithCString(
                std::ptr::null(),
                b"AppleColorPreferencesChangedNotification\0".as_ptr().cast(),
                K_CF_STRING_ENCODING_UTF8,
            );
            if !accent_name.is_null() {
                CFNotificationCenterAddObserver(
                    center,
                    ctx.cast(),
                    on_accent_changed,
                    accent_name,
                    std::ptr::null(),
                    K_CF_NOTIFICATION_SUSPENSION_BEHAVIOR_DELIVER_IMMEDIATELY,
                );
                CFRelease(accent_name);
            }
            let theme_name = CFStringCreateWithCString(
                std::ptr::null(),
                b"AppleInterfaceThemeChangedNotification\0".as_ptr().cast(),
                K_CF_STRING_ENCODING_UTF8,
            );
            if !theme_name.is_null() {
                CFNotificationCenterAddObserver(
                    center,
                    ctx.cast(),
                    on_interface_theme_changed,
                    theme_name,
                    std::ptr::null(),
                    K_CF_NOTIFICATION_SUSPENSION_BEHAVIOR_DELIVER_IMMEDIATELY,
                );
                CFRelease(theme_name);
            }
            CFRunLoopRun();
        }
    });
}
