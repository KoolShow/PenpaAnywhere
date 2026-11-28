use crate::geometry::{
    emit_safe_area_insets, point_in_quad_padded, point_in_rect_padded, point_on_quad_border,
    read_window_safe_area_insets, refit_overlay_if_mismatched,
};
use crate::state::{apply_ignore_cursor, handle_system_theme_update, HitState, SafeAreaInsets};
use std::ffi::{c_char, c_void, CStr};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{Emitter, WebviewWindow};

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

pub fn spawn_macos_overlay_poller(window: WebviewWindow, state: Arc<Mutex<HitState>>) {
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
        fn CGEventSourceButtonState(state_id: i32, button: u32) -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    const K_COMBINED_SESSION_STATE: i32 = 0;

    thread::spawn(move || {
        let mut last_emitted_cursor: (f64, f64) = (-10000.0, -10000.0);
        let mut last_safe_insets: Option<SafeAreaInsets> = None;
        let mut last_monitor_sig: Option<((i32, i32), (u32, u32))> = None;
        let mut safe_check_ticks: u32 = 0;

        loop {
            thread::sleep(Duration::from_millis(25));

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
            if safe_check_ticks % 20 == 0 {
                if is_overlay {
                    if let Ok(Some(mon)) = window.current_monitor().or_else(|_| window.primary_monitor()) {
                        let sig = (
                            (mon.position().x, mon.position().y),
                            (mon.size().width, mon.size().height),
                        );
                        if last_monitor_sig != Some(sig) || refit_overlay_if_mismatched(&window) {
                            last_monitor_sig = Some(sig);
                            if refit_overlay_if_mismatched(&window) {
                                emit_safe_area_insets(&window, true);
                            }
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
                CGEventSourceButtonState(K_COMBINED_SESSION_STATE, 0)
                    || CGEventSourceButtonState(K_COMBINED_SESSION_STATE, 1)
                    || CGEventSourceButtonState(K_COMBINED_SESSION_STATE, 2)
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

            let pt = unsafe {
                let ev = CGEventCreate(std::ptr::null());
                if ev.is_null() {
                    continue;
                }
                let loc = CGEventGetLocation(ev);
                CFRelease(ev);
                loc
            };

            let Ok(win_pos) = window.inner_position() else {
                continue;
            };
            let scale = window.scale_factor().unwrap_or(1.0);
            let win_logical_x = win_pos.x as f64 / scale;
            let win_logical_y = win_pos.y as f64 / scale;
            let local_x = pt.x - win_logical_x;
            let local_y = pt.y - win_logical_y;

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
