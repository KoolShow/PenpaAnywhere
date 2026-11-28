use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri::{window::Color, Emitter, PhysicalPosition, PhysicalSize, Theme, WebviewWindow};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct SafeAreaInsets {
    pub top: u32,
    pub right: u32,
    pub bottom: u32,
    pub left: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TaskbarAutoHideEdge {
    #[default]
    None,
    Left,
    Top,
    Right,
    Bottom,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct Point2D {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Default)]
pub struct HitState {
    pub is_overlay_mode: bool,
    pub always_on_top: bool,
    pub window_theme_mode: String,
    pub window_is_dark: bool,
    pub auto_passthrough: bool,
    pub force_click_through: bool,
    pub drag_active: bool,
    pub initialized: bool,
    pub bar_rect: HitRect,
    pub dock_rect: HitRect,
    pub ui_rects: Vec<HitRect>,
    pub quads: Vec<Vec<Point2D>>,
    pub gizmo_quad: Option<Vec<Point2D>>,
    pub last_ignore: Option<bool>,
    pub saved_normal_bounds: Option<(PhysicalPosition<i32>, PhysicalSize<u32>)>,
}

pub struct AppOverlayState(pub Arc<Mutex<HitState>>);

pub fn lock_state_overlay(state: &Arc<Mutex<HitState>>) -> bool {
    state.lock().map(|g| g.is_overlay_mode).unwrap_or(true)
}

pub fn apply_ignore_cursor(window: &WebviewWindow, ignore: bool) {
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        let _ = win.set_ignore_cursor_events(ignore);
    });
}

pub fn apply_window_theme(window: &WebviewWindow, mode: &str, dark: bool, is_overlay: bool) {
    let target = match mode {
        "dark" => Some(Theme::Dark),
        "light" => Some(Theme::Light),
        _ => None,
    };
    let _ = window.set_theme(target);
    if !is_overlay {
        let bg = if dark {
            Color(17, 19, 24, 255)
        } else {
            Color(248, 249, 252, 255)
        };
        let _ = window.set_background_color(Some(bg));
    }
}

pub fn handle_system_theme_update(
    window: &WebviewWindow,
    state: &Arc<Mutex<HitState>>,
    is_dark: bool,
) {
    let (is_auto, is_overlay) = if let Ok(mut guard) = state.lock() {
        let auto_mode = guard.window_theme_mode == "auto";
        if auto_mode {
            guard.window_is_dark = is_dark;
        }
        (auto_mode, guard.is_overlay_mode)
    } else {
        (true, true)
    };
    if is_auto && !is_overlay {
        let w = window.clone();
        let _ = window.run_on_main_thread(move || {
            let bg = if is_dark {
                Color(17, 19, 24, 255)
            } else {
                Color(248, 249, 252, 255)
            };
            let _ = w.set_background_color(Some(bg));
        });
    }
    let _ = window.emit(
        "system-theme-changed",
        if is_dark { "dark" } else { "light" },
    );
}
