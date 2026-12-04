use serde::{Deserialize, Serialize};

#[cfg(desktop)]
use std::collections::HashMap;
#[cfg(desktop)]
use std::sync::Mutex;
#[cfg(desktop)]
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
#[cfg(all(desktop, not(target_os = "macos")))]
use tauri::{PhysicalPosition, PhysicalSize};

fn default_true() -> bool {
    true
}
fn default_mode() -> String {
    "floating".into()
}
fn default_material() -> String {
    "oled".into()
}
fn default_density() -> String {
    "standard".into()
}
fn default_scope() -> String {
    "all".into()
}
fn default_range() -> String {
    "today".into()
}
fn default_display_mode() -> String {
    "primary".into()
}
/// Below the menu bar by default: docking at the screen top puts the strip (and the floating
/// capsule on displays without a notch) over the system menu bar, whose items then can't be clicked.
fn default_top_position() -> String {
    "below-menubar".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopBarModules {
    #[serde(default = "default_true")]
    pub cost: bool,
    #[serde(default = "default_true")]
    pub tokens: bool,
    #[serde(default = "default_true")]
    pub wave: bool,
    #[serde(default = "default_true")]
    pub apps: bool,
    #[serde(default = "default_true")]
    pub cache: bool,
    #[serde(default)]
    pub quota: bool,
    #[serde(default)]
    pub speed: bool,
    #[serde(default = "default_true")]
    pub pace: bool,
    #[serde(default = "default_true")]
    pub live: bool,
    #[serde(default)]
    pub menubar_text: bool,
}

impl Default for TopBarModules {
    fn default() -> Self {
        Self {
            cost: true,
            tokens: true,
            wave: true,
            apps: true,
            cache: true,
            quota: false,
            speed: false,
            pace: true,
            live: true,
            menubar_text: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopBarConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_material")]
    pub material: String,
    #[serde(default = "default_density")]
    pub density: String,
    #[serde(default = "default_scope")]
    pub scope: String,
    #[serde(default = "default_range")]
    pub range: String,
    #[serde(default = "default_display_mode")]
    pub display_mode: String,
    #[serde(default)]
    pub monitor_id: String,
    #[serde(default = "default_top_position")]
    pub top_position: String,
    #[serde(default = "default_true")]
    pub hover_expand: bool,
    #[serde(default)]
    pub auto_fade: bool,
    /// Tuck the bar into a thin strip at the screen edge until the pointer touches it.
    #[serde(default)]
    pub auto_hide: bool,
    #[serde(default)]
    pub drag_offset_x: f64,
    #[serde(default)]
    pub modules: TopBarModules,
}

impl Default for TopBarConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: default_mode(),
            material: default_material(),
            density: default_density(),
            scope: default_scope(),
            range: default_range(),
            display_mode: default_display_mode(),
            monitor_id: String::new(),
            top_position: default_top_position(),
            hover_expand: true,
            auto_fade: false,
            auto_hide: false,
            drag_offset_x: 0.0,
            modules: TopBarModules::default(),
        }
    }
}

impl TopBarConfig {
    pub fn sanitized(mut self) -> Self {
        if !matches!(self.mode.as_str(), "floating" | "notch" | "strip") {
            self.mode = default_mode();
        }
        if !matches!(
            self.material.as_str(),
            "oled" | "glass-dark" | "glass-light"
        ) {
            self.material = default_material();
        }
        if !matches!(self.density.as_str(), "compact" | "standard" | "full") {
            self.density = default_density();
        }
        if !matches!(self.scope.as_str(), "all" | "local") {
            self.scope = default_scope();
        }
        if !matches!(self.range.as_str(), "today" | "7d" | "30d" | "cycle") {
            self.range = default_range();
        }
        if !matches!(
            self.display_mode.as_str(),
            "primary" | "active" | "all" | "specific"
        ) {
            self.display_mode = default_display_mode();
        }
        if !matches!(self.top_position.as_str(), "screen-top" | "below-menubar") {
            self.top_position = default_top_position();
        }
        if !self.drag_offset_x.is_finite() {
            self.drag_offset_x = 0.0;
        } else {
            self.drag_offset_x = self.drag_offset_x.clamp(-2000.0, 2000.0);
        }
        self
    }

    pub fn from_json_str(raw: Option<&str>) -> Self {
        raw.and_then(|s| serde_json::from_str::<Self>(s).ok())
            .map(Self::sanitized)
            .unwrap_or_default()
    }

    #[cfg(desktop)]
    pub fn apply_patch(
        &mut self,
        mut patch: serde_json::Map<String, serde_json::Value>,
    ) -> Result<(), String> {
        let mut config = serde_json::to_value(&*self).map_err(|e| e.to_string())?;
        let fields = config.as_object_mut().ok_or("无效的信息栏设置")?;
        if let Some(modules) = patch.remove("modules") {
            let modules = modules.as_object().ok_or("无效的信息栏模块设置")?;
            let current = fields
                .get_mut("modules")
                .and_then(serde_json::Value::as_object_mut)
                .ok_or("无效的信息栏模块设置")?;
            current.extend(modules.clone());
        }
        fields.extend(patch);
        *self = serde_json::from_value(config).map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopBarMonitorInfo {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub is_primary: bool,
    pub has_notch: bool,
    pub notch_width: f64,
    pub menu_bar_height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TopBarDisplayInfo {
    pub has_notch: bool,
    pub notch_width: f64,
    pub menu_bar_height: f64,
    pub platform: String,
    pub monitor_id: String,
    pub monitor_name: String,
    pub monitors: Vec<TopBarMonitorInfo>,
}

impl Default for TopBarDisplayInfo {
    fn default() -> Self {
        Self {
            has_notch: false,
            notch_width: 0.0,
            menu_bar_height: 28.0,
            platform: std::env::consts::OS.to_string(),
            monitor_id: String::new(),
            monitor_name: String::new(),
            monitors: Vec::new(),
        }
    }
}

pub fn is_top_bar_label(label: &str) -> bool {
    label == "top-bar" || label.starts_with("top-bar-")
}

pub fn slot_label(slot: usize) -> String {
    if slot == 0 {
        "top-bar".to_string()
    } else {
        format!("top-bar-{slot}")
    }
}

pub fn default_height_for_mode(mode: &str) -> f64 {
    match mode {
        "notch" => 36.0,
        "strip" => 38.0,
        _ => 48.0,
    }
}

#[cfg(desktop)]
#[derive(Debug, Clone)]
pub struct WindowGeometry {
    pub content_width: f64,
    pub content_height: f64,
    pub expanded: bool,
    pub monitor_id: String,
}

#[cfg(desktop)]
impl Default for WindowGeometry {
    fn default() -> Self {
        Self {
            content_width: 480.0,
            content_height: 48.0,
            expanded: false,
            monitor_id: String::new(),
        }
    }
}

#[cfg(desktop)]
pub struct TopBarState(pub Mutex<TopBarRuntime>);

#[cfg(desktop)]
pub struct TopBarRuntime {
    pub config: TopBarConfig,
    pub windows: HashMap<String, WindowGeometry>,
    pub active_monitor_idx: Option<usize>,
    monitor_signature: Vec<ResolvedMonitor>,
}

#[cfg(desktop)]
impl Default for TopBarState {
    fn default() -> Self {
        Self(Mutex::new(TopBarRuntime {
            config: TopBarConfig::default(),
            windows: HashMap::new(),
            active_monitor_idx: None,
            monitor_signature: Vec::new(),
        }))
    }
}

pub fn format_compact_tokens(tokens: u64) -> String {
    if tokens >= 1_000_000_000 {
        format!("{:.1}B", tokens as f64 / 1_000_000_000.0)
    } else if tokens >= 1_000_000 {
        format!("{:.1}M", tokens as f64 / 1_000_000.0)
    } else if tokens >= 1_000 {
        format!("{:.1}K", tokens as f64 / 1_000.0)
    } else {
        tokens.to_string()
    }
}

pub fn format_menubar_title(total_cost: &str, real_total_tokens: u64) -> String {
    let cost = total_cost
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .map(|v| format!("${v:.2}"))
        .unwrap_or_else(|| "—".into());
    format!("{cost} · {}", format_compact_tokens(real_total_tokens))
}

/// Choose which monitor indices should display a top bar for the active display policy.
pub fn select_monitor_indices(
    display_mode: &str,
    monitor_id: &str,
    active_monitor_idx: Option<usize>,
    monitors: &[TopBarMonitorInfo],
) -> Vec<usize> {
    if monitors.is_empty() {
        return Vec::new();
    }
    let primary_idx = monitors.iter().position(|m| m.is_primary).unwrap_or(0);
    match display_mode {
        "all" => (0..monitors.len()).collect(),
        "active" => {
            let idx = active_monitor_idx
                .filter(|&i| i < monitors.len())
                .unwrap_or(primary_idx);
            vec![idx]
        }
        "specific" => {
            let idx = if !monitor_id.is_empty() {
                monitors
                    .iter()
                    .position(|m| m.id == monitor_id)
                    .unwrap_or(primary_idx)
            } else {
                primary_idx
            };
            vec![idx]
        }
        _ => vec![primary_idx],
    }
}

/// Whether the bar should dock flush against the physical top edge of the screen
/// (overlapping the system menu bar layer) instead of sitting just under the menu bar.
pub fn should_dock_at_screen_top(mode: &str, top_position: &str, has_notch: bool) -> bool {
    match mode {
        "notch" => true,
        "strip" => top_position == "screen-top",
        // On a screen with a physical camera notch, a centered floating capsule at y=0
        // would have its middle covered by the hardware notch, so dock flush below the
        // notch there; on any non-notch display dock flush against the physical top bezel.
        _ => top_position == "screen-top" && !has_notch,
    }
}

/// Computes the physical window `(x, y, width, height)` for the top bar window
/// (used on non-macOS desktop platforms and unit tests).
#[cfg_attr(target_os = "macos", allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub fn compute_top_bar_rect(
    mode: &str,
    top_position: &str,
    has_notch: bool,
    content_width: f64,
    content_height: f64,
    drag_offset_x: f64,
    monitor_x: i32,
    monitor_y: i32,
    monitor_w: u32,
    monitor_h: u32,
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
    scale_factor: f64,
) -> (i32, i32, u32, u32) {
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let mw = monitor_w.max(1);
    let mh = monitor_h.max(1);
    let ww = work_w.max(1);
    let wh = work_h.max(1);
    let dock_top = should_dock_at_screen_top(mode, top_position, has_notch);

    match mode {
        "strip" => {
            let max_h = if dock_top { mh } else { wh };
            let h = ((content_height.clamp(4.0, 560.0)) * scale)
                .round()
                .clamp(4.0, max_h as f64) as u32;
            if dock_top {
                (monitor_x, monitor_y, mw, h)
            } else {
                (work_x, work_y, ww, h)
            }
        }
        "notch" => {
            let w = ((content_width.clamp(120.0, 900.0)) * scale)
                .round()
                .clamp(120.0, mw as f64) as u32;
            let h = ((content_height.clamp(4.0, 560.0)) * scale)
                .round()
                .clamp(4.0, mh as f64) as u32;
            let x = monitor_x + ((mw as i32 - w as i32) / 2);
            (x, monitor_y, w, h)
        }
        _ => {
            // "floating"
            let (base_x, base_w, base_y, max_h) = if dock_top {
                (monitor_x, mw, monitor_y, mh)
            } else {
                (work_x, ww, work_y, wh)
            };
            let w = ((content_width.clamp(200.0, 1500.0)) * scale)
                .round()
                .clamp(200.0, base_w as f64) as u32;
            let h = ((content_height.clamp(4.0, 560.0)) * scale)
                .round()
                .clamp(4.0, max_h as f64) as u32;
            let centered = base_x as f64 + (base_w as f64 - w as f64) / 2.0 + drag_offset_x * scale;
            let min_x = base_x as f64;
            let max_x = (base_x as f64 + base_w as f64 - w as f64).max(min_x);
            let x = centered.clamp(min_x, max_x).round() as i32;
            (x, base_y, w, h)
        }
    }
}

#[cfg(desktop)]
#[derive(Debug, Clone, PartialEq)]
struct ResolvedMonitor {
    info: TopBarMonitorInfo,
    monitor_x: i32,
    monitor_y: i32,
    monitor_w: u32,
    monitor_h: u32,
    #[cfg(not(target_os = "macos"))]
    work_x: i32,
    #[cfg(not(target_os = "macos"))]
    work_y: i32,
    #[cfg(not(target_os = "macos"))]
    work_w: u32,
    #[cfg(not(target_os = "macos"))]
    work_h: u32,
    #[cfg(target_os = "macos")]
    cocoa_frame: (f64, f64, f64, f64),
    #[cfg(target_os = "macos")]
    cocoa_visible: (f64, f64, f64, f64),
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone)]
struct MacScreenMetrics {
    name: String,
    logical_w: u32,
    logical_h: u32,
    has_notch: bool,
    notch_width: f64,
    menu_bar_height: f64,
    cocoa_frame: (f64, f64, f64, f64),
    cocoa_visible: (f64, f64, f64, f64),
}

#[cfg(target_os = "macos")]
fn query_macos_screens(app: &tauri::AppHandle) -> Vec<MacScreenMetrics> {
    let (tx, rx) = std::sync::mpsc::channel();
    let run_ok = app.run_on_main_thread(move || {
        use objc2::runtime::Bool;
        use objc2::{msg_send, sel};
        use objc2_app_kit::NSScreen;
        use objc2_foundation::MainThreadMarker;

        let mut list = Vec::new();
        if let Some(mtm) = MainThreadMarker::new() {
            let screens = NSScreen::screens(mtm);
            for screen in screens.iter() {
                let frame = screen.frame();
                let visible = screen.visibleFrame();
                let mut menu_h =
                    (frame.size.height - (visible.origin.y - frame.origin.y) - visible.size.height)
                        .max(0.0);
                if menu_h <= 0.0 {
                    menu_h = 28.0;
                }
                let mut has_notch = false;
                let mut notch_width = 0.0;
                let supports_safe_area: Bool =
                    unsafe { msg_send![&*screen, respondsToSelector: sel!(safeAreaInsets)] };
                let supports_aux: Bool =
                    unsafe { msg_send![&*screen, respondsToSelector: sel!(auxiliaryTopLeftArea)] };
                if supports_safe_area.as_bool() {
                    let insets = screen.safeAreaInsets();
                    if insets.top > 0.0 {
                        has_notch = true;
                        menu_h = insets.top.max(menu_h);
                        if supports_aux.as_bool() {
                            let left = screen.auxiliaryTopLeftArea();
                            let right = screen.auxiliaryTopRightArea();
                            let gap = frame.size.width - left.size.width - right.size.width;
                            notch_width = if gap.is_finite() && gap > 60.0 {
                                gap.clamp(120.0, 320.0)
                            } else {
                                180.0
                            };
                        } else {
                            notch_width = 180.0;
                        }
                    }
                }
                let name = screen.localizedName().to_string();
                list.push(MacScreenMetrics {
                    name,
                    logical_w: frame.size.width.max(1.0).round() as u32,
                    logical_h: frame.size.height.max(1.0).round() as u32,
                    has_notch,
                    notch_width,
                    menu_bar_height: menu_h,
                    cocoa_frame: (
                        frame.origin.x,
                        frame.origin.y,
                        frame.size.width.max(1.0),
                        frame.size.height.max(1.0),
                    ),
                    cocoa_visible: (
                        visible.origin.x,
                        visible.origin.y,
                        visible.size.width.max(1.0),
                        visible.size.height.max(1.0),
                    ),
                });
            }
        }
        let _ = tx.send(list);
    });
    if run_ok.is_ok() {
        rx.recv_timeout(std::time::Duration::from_millis(500))
            .unwrap_or_default()
    } else {
        Vec::new()
    }
}

#[cfg(desktop)]
fn resolve_monitors(app: &tauri::AppHandle) -> Vec<ResolvedMonitor> {
    let raw_monitors = app.available_monitors().unwrap_or_default();
    let primary = app.primary_monitor().ok().flatten();
    #[cfg(target_os = "macos")]
    let mac_screens = query_macos_screens(app);

    let mut used_mac = vec![
        false;
        {
            #[cfg(target_os = "macos")]
            {
                mac_screens.len()
            }
            #[cfg(not(target_os = "macos"))]
            {
                0
            }
        }
    ];

    raw_monitors
        .into_iter()
        .enumerate()
        .map(|(idx, monitor)| {
            let pos = monitor.position();
            let size = monitor.size();
            #[cfg(not(target_os = "macos"))]
            let work = monitor.work_area();
            let scale = monitor.scale_factor();
            let safe_scale = if scale.is_finite() && scale > 0.0 {
                scale
            } else {
                1.0
            };
            let logical_w = (size.width as f64 / safe_scale).round().max(1.0) as u32;
            let logical_h = (size.height as f64 / safe_scale).round().max(1.0) as u32;
            let is_primary = primary.as_ref().map_or(idx == 0, |p| {
                p.position().x == pos.x
                    && p.position().y == pos.y
                    && p.size().width == size.width
                    && p.size().height == size.height
            });
            let fallback_name = monitor
                .name()
                .cloned()
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| format!("显示器 {}", idx + 1));

            #[cfg(target_os = "macos")]
            let (name, has_notch, notch_width, menu_bar_height, cocoa_frame, cocoa_visible) = {
                // Convert AppKit bottom-left screen origins into top-left logical coordinates
                // so identical dual monitors are matched by position instead of swapping.
                let primary_cocoa_h = mac_screens
                    .iter()
                    .find(|s| s.cocoa_frame.0.abs() < 1.0 && s.cocoa_frame.1.abs() < 1.0)
                    .or_else(|| mac_screens.first())
                    .map(|s| s.cocoa_frame.3)
                    .unwrap_or(0.0);
                let mon_logical_x = pos.x as f64 / safe_scale;
                let mon_logical_y = pos.y as f64 / safe_scale;
                let pos_matches = |s: &MacScreenMetrics| {
                    let s_top_left_x = s.cocoa_frame.0;
                    let s_top_left_y = primary_cocoa_h - (s.cocoa_frame.1 + s.cocoa_frame.3);
                    (s_top_left_x - mon_logical_x).abs() <= 2.5
                        && (s_top_left_y - mon_logical_y).abs() <= 2.5
                };
                let size_matches = |s: &MacScreenMetrics| {
                    s.logical_w.abs_diff(logical_w) <= 2 && s.logical_h.abs_diff(logical_h) <= 2
                };

                let matched_idx = mac_screens
                    .iter()
                    .enumerate()
                    .find(|(mi, s)| {
                        !used_mac[*mi]
                            && s.name == fallback_name
                            && size_matches(s)
                            && pos_matches(s)
                    })
                    .or_else(|| {
                        mac_screens
                            .iter()
                            .enumerate()
                            .find(|(mi, s)| !used_mac[*mi] && size_matches(s) && pos_matches(s))
                    })
                    .or_else(|| {
                        mac_screens.iter().enumerate().find(|(mi, s)| {
                            !used_mac[*mi] && s.name == fallback_name && size_matches(s)
                        })
                    })
                    .or_else(|| {
                        mac_screens
                            .iter()
                            .enumerate()
                            .find(|(mi, s)| !used_mac[*mi] && size_matches(s))
                    })
                    .or_else(|| {
                        (idx < mac_screens.len() && !used_mac[idx])
                            .then_some((idx, &mac_screens[idx]))
                    })
                    .map(|(mi, _)| mi);

                if let Some(mi) = matched_idx {
                    used_mac[mi] = true;
                    let s = &mac_screens[mi];
                    let display_name = if s.name.trim().is_empty() {
                        fallback_name.clone()
                    } else {
                        s.name.clone()
                    };
                    (
                        display_name,
                        s.has_notch,
                        s.notch_width,
                        s.menu_bar_height,
                        s.cocoa_frame,
                        s.cocoa_visible,
                    )
                } else {
                    let fb_frame = (0.0, 0.0, f64::from(logical_w), f64::from(logical_h));
                    let fb_vis = (
                        0.0,
                        0.0,
                        f64::from(logical_w),
                        (f64::from(logical_h) - 28.0).max(1.0),
                    );
                    (fallback_name.clone(), false, 0.0, 28.0, fb_frame, fb_vis)
                }
            };

            #[cfg(not(target_os = "macos"))]
            let (name, has_notch, notch_width, menu_bar_height) = {
                let _ = &mut used_mac;
                (fallback_name.clone(), false, 0.0, 28.0)
            };

            let id = format!(
                "{}@{}x{}@{},{}",
                fallback_name, size.width, size.height, pos.x, pos.y
            );

            ResolvedMonitor {
                info: TopBarMonitorInfo {
                    id,
                    name,
                    width: logical_w,
                    height: logical_h,
                    scale_factor: safe_scale,
                    is_primary,
                    has_notch,
                    notch_width,
                    menu_bar_height,
                },
                monitor_x: pos.x,
                monitor_y: pos.y,
                monitor_w: size.width,
                monitor_h: size.height,
                #[cfg(not(target_os = "macos"))]
                work_x: work.position.x,
                #[cfg(not(target_os = "macos"))]
                work_y: work.position.y,
                #[cfg(not(target_os = "macos"))]
                work_w: work.size.width,
                #[cfg(not(target_os = "macos"))]
                work_h: work.size.height,
                #[cfg(target_os = "macos")]
                cocoa_frame,
                #[cfg(target_os = "macos")]
                cocoa_visible,
            }
        })
        .collect()
}

#[cfg(desktop)]
fn monitor_index_at_cursor(app: &tauri::AppHandle, monitors: &[ResolvedMonitor]) -> Option<usize> {
    let cursor = app.cursor_position().ok()?;
    let cx = cursor.x;
    let cy = cursor.y;
    monitors.iter().position(|m| {
        let left = m.monitor_x as f64;
        let top = m.monitor_y as f64;
        let right = left + m.monitor_w as f64;
        let bottom = top + m.monitor_h as f64;
        cx >= left && cx < right && cy >= top && cy < bottom
    })
}

/// Marks a Tauri `NSWindow` as allowed to sit above the macOS menu bar without touching
/// the instance's `isa` pointer (which would break AppKit's KVO `NSKVONotifying_*` class).
///
/// Instead, we install one `constrainFrameRect:toScreen:` override on the base `TaoWindow`
/// class: registered top-bar windows return `frameRect` untouched, while all other windows
/// (`main`, `tray-panel`) delegate straight to the original `NSWindow` implementation.
#[cfg(target_os = "macos")]
unsafe fn register_unconstrained_window(ns_window_ptr: *mut std::ffi::c_void) {
    use objc2::ffi::{
        class_addMethod, class_getInstanceMethod, method_getImplementation, method_getTypeEncoding,
        method_setImplementation,
    };
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{msg_send, sel};
    use objc2_foundation::NSRect;
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::OnceLock;

    type ConstrainFn =
        unsafe extern "C" fn(*const AnyObject, Sel, NSRect, *const AnyObject) -> NSRect;

    static UNCONSTRAINED: OnceLock<Mutex<HashSet<usize>>> = OnceLock::new();
    static INSTALLED: AtomicBool = AtomicBool::new(false);
    static ORIG_IMP: AtomicUsize = AtomicUsize::new(0);

    unsafe extern "C" fn top_bar_constrain_frame_rect(
        this: *const AnyObject,
        cmd: Sel,
        frame_rect: NSRect,
        screen: *const AnyObject,
    ) -> NSRect {
        let is_top_bar = UNCONSTRAINED
            .get()
            .and_then(|m| m.lock().ok())
            .is_some_and(|set| set.contains(&(this as usize)));
        if is_top_bar {
            return frame_rect;
        }
        let orig = ORIG_IMP.load(Ordering::Acquire);
        if orig != 0 {
            let func: ConstrainFn = std::mem::transmute(orig);
            return func(this, cmd, frame_rect, screen);
        }
        frame_rect
    }

    if let Ok(mut set) = UNCONSTRAINED
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
    {
        set.insert(ns_window_ptr as usize);
    }

    if INSTALLED.load(Ordering::Acquire) {
        return;
    }

    let obj = ns_window_ptr as *const AnyObject;
    // `[obj class]` returns the true `TaoWindow` class even when KVO has wrapped `isa`
    // in `NSKVONotifying_TaoWindow`.
    let base_cls: *const AnyClass = msg_send![obj, class];
    if base_cls.is_null() {
        return;
    }
    let selector = sel!(constrainFrameRect:toScreen:);
    let method = class_getInstanceMethod(base_cls, selector);
    if method.is_null() {
        return;
    }
    let orig_imp = method_getImplementation(method);
    let Some(orig_imp_fn) = orig_imp else {
        return;
    };
    let types = method_getTypeEncoding(method);
    if types.is_null() {
        return;
    }
    ORIG_IMP.store(orig_imp_fn as usize, Ordering::Release);
    let new_imp: Imp = std::mem::transmute::<ConstrainFn, Imp>(top_bar_constrain_frame_rect);
    if !class_addMethod(base_cls as *mut AnyClass, selector, new_imp, types).as_bool() {
        let _ = method_setImplementation(method, new_imp);
    }
    INSTALLED.store(true, Ordering::Release);
}

#[cfg(target_os = "macos")]
fn configure_macos_window(window: &tauri::WebviewWindow, above_menu_bar: bool) {
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        use objc2_app_kit::{NSColor, NSWindow, NSWindowCollectionBehavior};

        let Ok(ptr) = win.ns_window() else {
            return;
        };
        if ptr.is_null() {
            return;
        }
        // SAFETY: `win.ns_window()` yields a valid `NSWindow` pointer owned by Tauri on the main thread.
        unsafe {
            register_unconstrained_window(ptr);
            let ns_window = &*(ptr as *const NSWindow);
            // NSMainMenuWindowLevel = 24; 27 floats cleanly over the menu bar / hardware notch.
            // NSFloatingWindowLevel = 3 floats above normal windows while staying below system menus.
            let level: isize = if above_menu_bar { 27 } else { 3 };
            ns_window.setLevel(level);
            ns_window.setOpaque(false);
            ns_window.setHasShadow(false);
            ns_window.setBackgroundColor(Some(&NSColor::clearColor()));
            ns_window.setMovable(false);
            let behavior = NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::Stationary
                | NSWindowCollectionBehavior::FullScreenAuxiliary
                | NSWindowCollectionBehavior::IgnoresCycle;
            ns_window.setCollectionBehavior(behavior);
        }
    });
}

#[cfg(desktop)]
pub fn ensure_top_bar_labeled(app: &tauri::AppHandle, label: &str) -> Option<tauri::WebviewWindow> {
    if let Some(window) = app.get_webview_window(label) {
        return Some(window);
    }
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App("index.html?surface=top-bar".into()),
    )
    .title("观测台顶部信息栏")
    .inner_size(480.0, 48.0)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .visible_on_all_workspaces(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false);

    let window = builder.build().ok()?;
    #[cfg(target_os = "macos")]
    configure_macos_window(&window, false);
    Some(window)
}

#[cfg(desktop)]
pub fn detect_display_info_for_window(
    app: &tauri::AppHandle,
    window_label: &str,
) -> TopBarDisplayInfo {
    let resolved = resolve_monitors(app);
    let monitors: Vec<TopBarMonitorInfo> = resolved.iter().map(|m| m.info.clone()).collect();
    if monitors.is_empty() {
        return TopBarDisplayInfo::default();
    }

    let (assigned_id, display_mode, config_monitor_id, active_idx) = app
        .state::<TopBarState>()
        .0
        .lock()
        .ok()
        .map(|g| {
            let assigned = g
                .windows
                .get(window_label)
                .map(|w| w.monitor_id.clone())
                .unwrap_or_default();
            (
                assigned,
                g.config.display_mode.clone(),
                g.config.monitor_id.clone(),
                g.active_monitor_idx,
            )
        })
        .unwrap_or_else(|| (String::new(), default_display_mode(), String::new(), None));

    let chosen = if is_top_bar_label(window_label) && !assigned_id.is_empty() {
        monitors
            .iter()
            .find(|m| m.id == assigned_id)
            .cloned()
            .unwrap_or_else(|| monitors[0].clone())
    } else {
        let targets =
            select_monitor_indices(&display_mode, &config_monitor_id, active_idx, &monitors);
        let idx = targets.first().copied().unwrap_or(0);
        monitors[idx].clone()
    };

    TopBarDisplayInfo {
        has_notch: chosen.has_notch,
        notch_width: chosen.notch_width,
        menu_bar_height: chosen.menu_bar_height,
        platform: std::env::consts::OS.to_string(),
        monitor_id: chosen.id,
        monitor_name: chosen.name,
        monitors,
    }
}

#[cfg(desktop)]
fn hide_all_top_bars(app: &tauri::AppHandle) {
    for (label, win) in app.webview_windows() {
        if is_top_bar_label(&label) {
            let _ = win.hide();
        }
    }
}

#[cfg(target_os = "macos")]
fn position_window_on_monitor(
    window: &tauri::WebviewWindow,
    config: &TopBarConfig,
    geom: &WindowGeometry,
    monitor: &ResolvedMonitor,
    show_if_hidden: bool,
) {
    let dock_top =
        should_dock_at_screen_top(&config.mode, &config.top_position, monitor.info.has_notch);
    let (fx, fy, fw, fh) = monitor.cocoa_frame;
    let (vx, vy, vw, vh) = monitor.cocoa_visible;
    let (base_x, base_w, top_y, max_h) = if dock_top {
        (fx, fw, fy + fh, fh)
    } else {
        (vx, vw, vy + vh, vh)
    };

    let w = match config.mode.as_str() {
        "strip" => base_w,
        "notch" => geom.content_width.clamp(120.0, 900.0).min(base_w),
        _ => geom.content_width.clamp(200.0, 1500.0).min(base_w),
    };
    // Down to 4pt for the auto-hide strip; the visible bar always asks for 36pt or more.
    let h = geom.content_height.clamp(4.0, 560.0).min(max_h);
    let origin_x = match config.mode.as_str() {
        "strip" => base_x,
        "notch" => base_x + (base_w - w) / 2.0,
        _ => {
            let centered = base_x + (base_w - w) / 2.0 + config.drag_offset_x;
            let min_x = base_x;
            let max_x = (base_x + base_w - w).max(min_x);
            centered.clamp(min_x, max_x)
        }
    };
    let origin_y = top_y - h;

    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        use objc2_app_kit::{NSColor, NSWindow, NSWindowCollectionBehavior};
        use objc2_foundation::{NSPoint, NSRect, NSSize};

        let Ok(ptr) = win.ns_window() else {
            return;
        };
        if ptr.is_null() {
            return;
        }
        // SAFETY: Executed on the macOS main thread with a Tauri-owned `NSWindow`.
        unsafe {
            register_unconstrained_window(ptr);
            let ns_window = &*(ptr as *const NSWindow);
            let level: isize = if dock_top { 27 } else { 3 };
            ns_window.setLevel(level);
            ns_window.setOpaque(false);
            ns_window.setHasShadow(false);
            ns_window.setBackgroundColor(Some(&NSColor::clearColor()));
            ns_window.setMovable(false);
            let behavior = NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::Stationary
                | NSWindowCollectionBehavior::FullScreenAuxiliary
                | NSWindowCollectionBehavior::IgnoresCycle;
            ns_window.setCollectionBehavior(behavior);
            let frame = NSRect::new(NSPoint::new(origin_x, origin_y), NSSize::new(w, h));
            ns_window.setFrame_display(frame, true);
            if show_if_hidden {
                ns_window.orderFrontRegardless();
            }
        }
    });
}

#[cfg(all(desktop, not(target_os = "macos")))]
fn position_window_on_monitor(
    window: &tauri::WebviewWindow,
    config: &TopBarConfig,
    geom: &WindowGeometry,
    monitor: &ResolvedMonitor,
    show_if_hidden: bool,
) {
    let (x, y, w, h) = compute_top_bar_rect(
        &config.mode,
        &config.top_position,
        monitor.info.has_notch,
        geom.content_width,
        geom.content_height,
        config.drag_offset_x,
        monitor.monitor_x,
        monitor.monitor_y,
        monitor.monitor_w,
        monitor.monitor_h,
        monitor.work_x,
        monitor.work_y,
        monitor.work_w,
        monitor.work_h,
        monitor.info.scale_factor,
    );
    let _ = window.set_size(PhysicalSize::new(w, h));
    let _ = window.set_position(PhysicalPosition::new(x, y));
    if show_if_hidden && !window.is_visible().unwrap_or(false) {
        let _ = window.show();
    }
}

/// Runs [`apply_window_layout`] on a background thread. Call this from commands and event
/// handlers: the layout may create the bar window, and on Windows creating a window inside a
/// synchronous command or an event handler deadlocks (WebView2), so turning the bar on from the
/// settings or the tray menu would hang instead of showing it.
#[cfg(desktop)]
pub fn schedule_window_layout(app: &tauri::AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static LAYOUT_PENDING: AtomicBool = AtomicBool::new(false);
    static LAYOUT_RUNNING: AtomicBool = AtomicBool::new(false);

    struct ResetRunningOnPanic(&'static AtomicBool);
    impl Drop for ResetRunningOnPanic {
        fn drop(&mut self) {
            if std::thread::panicking() {
                self.0.store(false, Ordering::SeqCst);
            }
        }
    }

    LAYOUT_PENDING.store(true, Ordering::SeqCst);
    if LAYOUT_RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    let app = app.clone();
    std::thread::spawn(move || {
        let _panic_guard = ResetRunningOnPanic(&LAYOUT_RUNNING);
        loop {
            LAYOUT_PENDING.store(false, Ordering::SeqCst);
            apply_window_layout(&app);
            if !LAYOUT_PENDING.load(Ordering::SeqCst) {
                LAYOUT_RUNNING.store(false, Ordering::SeqCst);
                if LAYOUT_PENDING.load(Ordering::SeqCst)
                    && LAYOUT_RUNNING
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                {
                    continue;
                }
                break;
            }
        }
    });
}

/// Places (creating when needed) one bar window per selected monitor. Never call it on the
/// main thread: it waits on the main thread for monitor queries while holding the layout lock,
/// so use [`schedule_window_layout`] from commands and event handlers.
#[cfg(desktop)]
pub fn apply_window_layout(app: &tauri::AppHandle) {
    // One layout at a time: each run reads the configuration when it starts, so serializing
    // them makes the last run always apply the latest configuration.
    static LAYOUT_LOCK: Mutex<()> = Mutex::new(());
    let _layout = LAYOUT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let config = {
        let state = app.state::<TopBarState>();
        let Ok(guard) = state.0.lock() else {
            return;
        };
        guard.config.clone()
    };

    if !config.enabled {
        hide_all_top_bars(app);
        return;
    }

    let resolved = resolve_monitors(app);
    if resolved.is_empty() {
        return;
    }

    let monitors: Vec<TopBarMonitorInfo> = resolved.iter().map(|m| m.info.clone()).collect();
    let cursor_idx = if config.display_mode == "active" {
        monitor_index_at_cursor(app, &resolved)
    } else {
        None
    };

    let active_idx = {
        let state = app.state::<TopBarState>();
        let Ok(mut guard) = state.0.lock() else {
            return;
        };
        if let Some(idx) = cursor_idx {
            guard.active_monitor_idx = Some(idx);
        }
        guard.monitor_signature.clone_from(&resolved);
        guard.active_monitor_idx
    };

    let targets = select_monitor_indices(
        &config.display_mode,
        &config.monitor_id,
        active_idx,
        &monitors,
    );
    let mut active_labels = Vec::with_capacity(targets.len());
    let mut changed_labels = Vec::new();

    for (slot, &monitor_idx) in targets.iter().enumerate() {
        let label = slot_label(slot);
        let monitor = &resolved[monitor_idx];
        let (geom, monitor_changed) = {
            let state = app.state::<TopBarState>();
            let Ok(mut guard) = state.0.lock() else {
                continue;
            };
            let entry = guard
                .windows
                .entry(label.clone())
                .or_insert_with(|| WindowGeometry {
                    content_width: 480.0,
                    content_height: default_height_for_mode(&config.mode),
                    expanded: false,
                    monitor_id: String::new(),
                });
            let changed = entry.monitor_id != monitor.info.id;
            entry.monitor_id = monitor.info.id.clone();
            (entry.clone(), changed)
        };

        if let Some(window) = ensure_top_bar_labeled(app, &label) {
            position_window_on_monitor(&window, &config, &geom, monitor, true);
            if monitor_changed {
                changed_labels.push(label.clone());
            }
        }
        active_labels.push(label);
    }

    // Hide any extra top-bar-* windows no longer needed (e.g. switched out of "all" or unplugged a display).
    for (label, win) in app.webview_windows() {
        if is_top_bar_label(&label) && !active_labels.contains(&label) {
            let _ = win.hide();
        }
    }

    for label in changed_labels {
        let _ = app.emit_to(&label, "top-bar-display-changed", ());
    }
}

#[cfg(desktop)]
pub fn apply_single_window_resize(
    app: &tauri::AppHandle,
    label: &str,
    width: f64,
    height: f64,
    expanded: bool,
) {
    let (config, geom) = {
        let state = app.state::<TopBarState>();
        let Ok(mut guard) = state.0.lock() else {
            return;
        };
        let cfg = guard.config.clone();
        let entry = guard
            .windows
            .entry(label.to_string())
            .or_insert_with(|| WindowGeometry {
                content_width: 480.0,
                content_height: default_height_for_mode(&cfg.mode),
                expanded: false,
                monitor_id: String::new(),
            });
        if width.is_finite() && width > 0.0 {
            entry.content_width = width;
        }
        if height.is_finite() && height > 0.0 {
            entry.content_height = height;
        }
        entry.expanded = expanded;
        (cfg, entry.clone())
    };

    if !config.enabled {
        return;
    }

    let Some(window) = app.get_webview_window(label) else {
        return;
    };
    let resolved = resolve_monitors(app);
    let monitor = resolved
        .iter()
        .find(|m| m.info.id == geom.monitor_id)
        .or_else(|| resolved.iter().find(|m| m.info.is_primary))
        .or_else(|| resolved.first());
    if let Some(monitor) = monitor {
        position_window_on_monitor(&window, &config, &geom, monitor, false);
    }
}

/// Set by macOS when the display configuration changes (plug, unplug, arrangement, resolution).
#[cfg(target_os = "macos")]
static DISPLAYS_CHANGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Registers a CoreGraphics display reconfiguration callback on the main thread (its run loop
/// delivers the callback), so the watcher learns about display changes without polling the
/// screens through the main thread every couple of seconds.
#[cfg(target_os = "macos")]
fn register_display_change_callback(app: &tauri::AppHandle) {
    use std::ffi::c_void;
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGDisplayRegisterReconfigurationCallback(
            callback: extern "C" fn(u32, u32, *mut c_void),
            user_info: *mut c_void,
        ) -> i32;
    }
    extern "C" fn on_display_change(_display: u32, _flags: u32, _user_info: *mut c_void) {
        DISPLAYS_CHANGED.store(true, std::sync::atomic::Ordering::Release);
    }
    let _ = app.run_on_main_thread(|| {
        // SAFETY: registers a plain C callback with no user data; it only sets an atomic flag.
        unsafe {
            CGDisplayRegisterReconfigurationCallback(on_display_change, std::ptr::null_mut());
        }
    });
}

/// Whether the displays changed since the last call (macOS); elsewhere the watcher polls.
#[cfg(desktop)]
fn take_displays_changed() -> bool {
    #[cfg(target_os = "macos")]
    {
        DISPLAYS_CHANGED.swap(false, std::sync::atomic::Ordering::AcqRel)
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(desktop)]
pub fn start_display_watcher(app: tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    register_display_change_callback(&app);
    // macOS reports display changes, so the full screen query is only a slow safety net there
    // (every 30 s); other platforms keep checking every 2 s.
    #[cfg(target_os = "macos")]
    const TOPOLOGY_FALLBACK_TICKS: u64 = 60;
    #[cfg(not(target_os = "macos"))]
    const TOPOLOGY_FALLBACK_TICKS: u64 = 4;
    std::thread::spawn(move || {
        let mut tick: u64 = 0;
        // Screens as last resolved; the pointer check in "active" mode reuses them.
        let mut cached: Vec<ResolvedMonitor> = Vec::new();
        loop {
            let (enabled, display_mode, any_expanded, prev_active, prev_sig) = app
                .state::<TopBarState>()
                .0
                .lock()
                .ok()
                .map(|g| {
                    let expanded = g.windows.values().any(|w| w.expanded);
                    (
                        g.config.enabled,
                        g.config.display_mode.clone(),
                        expanded,
                        g.active_monitor_idx,
                        g.monitor_signature.clone(),
                    )
                })
                .unwrap_or((false, default_display_mode(), false, None, Vec::new()));

            if !enabled {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                continue;
            }

            tick = tick.wrapping_add(1);
            let check_cursor = display_mode == "active" && !any_expanded;
            let check_topology = take_displays_changed()
                || cached.is_empty()
                || tick.is_multiple_of(TOPOLOGY_FALLBACK_TICKS);

            let mut topology_changed = false;
            if check_topology {
                cached = resolve_monitors(&app);
                topology_changed = !cached.is_empty() && cached != prev_sig;
            }
            let cursor_changed = check_cursor && {
                let cur = monitor_index_at_cursor(&app, &cached);
                cur.is_some() && cur != prev_active
            };

            if topology_changed || cursor_changed {
                apply_window_layout(&app);
                if topology_changed {
                    let _ = app.emit("top-bar-display-changed", ());
                }
            }

            std::thread::sleep(std::time::Duration::from_millis(500));
        }
    });
}

#[cfg(desktop)]
pub fn emit_config(app: &tauri::AppHandle, config: &TopBarConfig) {
    let _ = app.emit("top-bar-config-changed", config);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_monitors() -> Vec<TopBarMonitorInfo> {
        vec![
            TopBarMonitorInfo {
                id: "Built-in@3024x1964@0,0".into(),
                name: "Built-in Retina Display".into(),
                width: 1512,
                height: 982,
                scale_factor: 2.0,
                is_primary: true,
                has_notch: true,
                notch_width: 180.0,
                menu_bar_height: 37.0,
            },
            TopBarMonitorInfo {
                id: "Studio@5120x2880@3024,0".into(),
                name: "Studio Display".into(),
                width: 2560,
                height: 1440,
                scale_factor: 2.0,
                is_primary: false,
                has_notch: false,
                notch_width: 0.0,
                menu_bar_height: 25.0,
            },
        ]
    }

    #[cfg(desktop)]
    #[test]
    fn monitor_geometry_changes_without_a_new_display_id() {
        let monitor = ResolvedMonitor {
            info: sample_monitors().remove(0),
            monitor_x: 0,
            monitor_y: 0,
            monitor_w: 3024,
            monitor_h: 1964,
            #[cfg(not(target_os = "macos"))]
            work_x: 0,
            #[cfg(not(target_os = "macos"))]
            work_y: 0,
            #[cfg(not(target_os = "macos"))]
            work_w: 3024,
            #[cfg(not(target_os = "macos"))]
            work_h: 1964,
            #[cfg(target_os = "macos")]
            cocoa_frame: (0.0, 0.0, 1512.0, 982.0),
            #[cfg(target_os = "macos")]
            cocoa_visible: (0.0, 0.0, 1512.0, 945.0),
        };
        let mut moved = monitor.clone();
        #[cfg(target_os = "macos")]
        {
            moved.cocoa_visible.3 = 982.0;
        }
        #[cfg(not(target_os = "macos"))]
        {
            moved.work_y = 50;
            moved.work_h -= 50;
        }
        assert_eq!(monitor.info.id, moved.info.id);
        assert_ne!(monitor, moved);

        let mut scaled = monitor.clone();
        scaled.info.scale_factor = 1.5;
        assert_ne!(monitor, scaled);
    }

    #[cfg(desktop)]
    #[test]
    fn config_edits_preserve_other_windows_changes() {
        let mut cfg = TopBarConfig::default();
        let mut edit = |value: serde_json::Value| {
            cfg.apply_patch(value.as_object().unwrap().clone()).unwrap();
        };
        edit(serde_json::json!({"enabled": true, "range": "7d", "modules": {"cost": false}}));
        edit(serde_json::json!({"range": "30d", "modules": {"quota": true}}));
        assert!(cfg.enabled);
        assert_eq!(cfg.range, "30d");
        assert!(!cfg.modules.cost);
        assert!(cfg.modules.quota);
    }

    #[test]
    fn config_sanitizes_unknown_values_and_clamps_offset() {
        let raw = r#"{
            "enabled": true,
            "mode": "invalid",
            "material": "neon",
            "density": "huge",
            "scope": "mars",
            "range": "century",
            "displayMode": "vr-headset",
            "dragOffsetX": 99999.0,
            "modules": { "menubarText": true }
        }"#;
        let cfg = TopBarConfig::from_json_str(Some(raw));
        assert!(cfg.enabled);
        assert_eq!(cfg.mode, "floating");
        assert_eq!(cfg.material, "oled");
        assert_eq!(cfg.density, "standard");
        assert_eq!(cfg.scope, "all");
        assert_eq!(cfg.range, "today");
        assert_eq!(cfg.display_mode, "primary");
        // Missing or unknown positions sit below the menu bar so the menu bar stays clickable.
        assert_eq!(cfg.top_position, "below-menubar");
        assert!(!cfg.auto_hide);
        assert!(TopBarConfig::from_json_str(Some(r#"{"autoHide":true}"#)).auto_hide);
        assert_eq!(cfg.drag_offset_x, 2000.0);
        assert!(cfg.modules.menubar_text);
        assert!(cfg.modules.cost);
    }

    #[test]
    fn select_monitor_indices_handles_all_four_display_modes() {
        let monitors = sample_monitors();
        assert_eq!(
            select_monitor_indices("primary", "", Some(1), &monitors),
            vec![0]
        );
        assert_eq!(
            select_monitor_indices("active", "", Some(1), &monitors),
            vec![1]
        );
        assert_eq!(
            select_monitor_indices("active", "", None, &monitors),
            vec![0]
        );
        assert_eq!(
            select_monitor_indices("all", "", None, &monitors),
            vec![0, 1]
        );
        assert_eq!(
            select_monitor_indices("specific", "Studio@5120x2880@3024,0", None, &monitors),
            vec![1]
        );
        // Unplugged monitor ID falls back cleanly to primary.
        assert_eq!(
            select_monitor_indices("specific", "Missing@1920x1080@0,0", None, &monitors),
            vec![0]
        );
    }

    #[test]
    fn compute_rect_handles_floating_notch_and_strip_with_dpi() {
        // Non-notch external display @ 2x (3024x1964), menu bar 74px physical (37pt)
        // Floating + screen-top docks flush at y = 0 on non-notch display.
        let (x, y, w, h) = compute_top_bar_rect(
            "floating",
            "screen-top",
            false,
            500.0,
            38.0,
            100.0,
            0,
            0,
            3024,
            1964,
            0,
            74,
            3024,
            1890,
            2.0,
        );
        assert_eq!(w, 1000);
        assert_eq!(h, 76);
        assert_eq!(x, 1012 + 200);
        assert_eq!(y, 0);

        // Floating + screen-top on a notch display sits flush right below the notch (0px gap)
        // so the hardware notch never covers the centered capsule text.
        let (_, notch_float_y, _, _) = compute_top_bar_rect(
            "floating",
            "screen-top",
            true,
            500.0,
            38.0,
            0.0,
            0,
            0,
            3024,
            1964,
            0,
            74,
            3024,
            1890,
            2.0,
        );
        assert_eq!(notch_float_y, 74);

        // Floating drag clamps inside monitor work area
        let (clamped_x, below_y, _, _) = compute_top_bar_rect(
            "floating",
            "below-menubar",
            false,
            500.0,
            48.0,
            -5000.0,
            0,
            0,
            3024,
            1964,
            0,
            74,
            3024,
            1890,
            2.0,
        );
        assert_eq!(clamped_x, 0);
        assert_eq!(below_y, 74);

        // Notch always anchors flush at physical monitor y = 0 centered
        let (nx, ny, nw, nh) = compute_top_bar_rect(
            "notch",
            "below-menubar",
            true,
            360.0,
            36.0,
            150.0,
            0,
            0,
            3024,
            1964,
            0,
            74,
            3024,
            1890,
            2.0,
        );
        assert_eq!(nw, 720);
        assert_eq!(nh, 72);
        assert_eq!(nx, (3024 - 720) / 2);
        assert_eq!(ny, 0);

        // Strip + screen-top spans full monitor width at y = 0; below-menubar sits at work_y
        let (sx, sy, sw, sh) = compute_top_bar_rect(
            "strip",
            "screen-top",
            false,
            500.0,
            38.0,
            0.0,
            0,
            0,
            3024,
            1964,
            0,
            74,
            3024,
            1890,
            2.0,
        );
        assert_eq!((sx, sy, sw, sh), (0, 0, 3024, 76));

        let (bx, by, bw, bh) = compute_top_bar_rect(
            "strip",
            "below-menubar",
            false,
            500.0,
            38.0,
            0.0,
            0,
            0,
            3024,
            1964,
            0,
            74,
            3024,
            1890,
            2.0,
        );
        assert_eq!((bx, by, bw, bh), (0, 74, 3024, 76));
    }

    #[test]
    fn menubar_title_formats_compact_cost_and_tokens() {
        assert_eq!(format_menubar_title("18.426", 14_820_000), "$18.43 · 14.8M");
        assert_eq!(format_menubar_title("0.00", 850), "$0.00 · 850");
        assert_eq!(format_menubar_title("not-a-num", 12_500), "— · 12.5K");
    }
}
