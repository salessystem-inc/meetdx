#[allow(unused_imports)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::ipc::{Channel, InvokeResponseBody};

use super::{
    CaptureSessionInfo, CaptureSourceInfo, MediaPermissionStatus, ScreenCaptureConfig,
};

#[allow(dead_code)]
fn compute_output_dims(src_w: u32, src_h: u32, max_width: Option<u32>) -> (u32, u32) {
    match max_width {
        Some(max_w) if max_w >= 160 && src_w > max_w => {
            let dst_w = max_w & !1;
            let dst_h = (((src_h as u64 * dst_w as u64) / src_w as u64) as u32).max(2) & !1;
            (dst_w, dst_h)
        }
        _ => (src_w.max(2) & !1, src_h.max(2) & !1),
    }
}

#[allow(dead_code)]
fn bgra_to_rgba_in_place(buf: &mut [u8]) {
    for px in buf.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
}

#[allow(dead_code)]
fn downscale_rgba8_nearest(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    dst: &mut Vec<u8>,
) {
    let needed = (dst_w as usize) * (dst_h as usize) * 4;
    dst.resize(needed, 0);

    let src_w_us = src_w as usize;
    let dst_w_us = dst_w as usize;

    for y in 0..(dst_h as usize) {
        let sy = (y * src_h as usize) / (dst_h as usize);
        let src_row = sy * src_w_us * 4;
        let dst_row = y * dst_w_us * 4;
        for x in 0..dst_w_us {
            let sx = (x * src_w_us) / dst_w_us;
            let si = src_row + sx * 4;
            let di = dst_row + x * 4;
            if si + 4 <= src.len() {
                dst[di..di + 4].copy_from_slice(&src[si..si + 4]);
            }
        }
    }
}

#[cfg(all(target_os = "windows", feature = "native-capture-windows"))]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
    use windows_capture::frame::Frame;
    use windows_capture::graphics_capture_api::InternalCaptureControl;
    use windows_capture::monitor::Monitor;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };
    use windows_capture::window::Window;

    use crate::media::pack_binary_frame;

    const FORMAT_RGBA8: u32 = 4;

    pub fn check_permissions() -> MediaPermissionStatus {
        MediaPermissionStatus {
            screen_capture: "granted".to_string(),
            system_audio: "granted".to_string(),
            backend: "wgc_wasapi".to_string(),
        }
    }

    pub fn enumerate_sources(_include_thumbnails: bool) -> Result<Vec<CaptureSourceInfo>, String> {
        let mut sources = Vec::new();
        let primary_name = Monitor::primary()
            .ok()
            .and_then(|m| m.name().ok())
            .unwrap_or_default();

        let monitors =
            Monitor::enumerate().map_err(|e| format!("Failed to enumerate monitors: {e}"))?;

        for (idx, monitor) in monitors.into_iter().enumerate() {
            let width = monitor.width().unwrap_or(0);
            let height = monitor.height().unwrap_or(0);
            if width == 0 || height == 0 {
                continue;
            }
            let raw_name = monitor
                .name()
                .unwrap_or_else(|_| format!("Display {}", idx + 1));
            let is_primary = !primary_name.is_empty() && raw_name == primary_name;

            sources.push(CaptureSourceInfo {
                id: format!("display:{idx}"),
                kind: "display".to_string(),
                title: if is_primary {
                    format!("ディスプレイ {} (メイン)", idx + 1)
                } else {
                    format!("ディスプレイ {}", idx + 1)
                },
                width,
                height,
                is_primary,
                thumbnail_data_url: None,
            });
        }

        let windows =
            Window::enumerate().map_err(|e| format!("Failed to enumerate windows: {e}"))?;

        for win in windows {
            if !win.is_valid() {
                continue;
            }
            let Ok(title) = win.title() else { continue };
            let title = title.trim().to_string();
            if title.is_empty() {
                continue;
            }
            let width = win.width().unwrap_or(0);
            let height = win.height().unwrap_or(0);
            if width < 64 || height < 64 {
                continue;
            }

            let hwnd = win.as_raw_hwnd() as usize;
            let pid = win.process_id().unwrap_or(0);

            sources.push(CaptureSourceInfo {
                id: format!("window:{hwnd}:{pid}"),
                kind: "window".to_string(),
                title,
                width,
                height,
                is_primary: false,
                thumbnail_data_url: None,
            });
        }

        Ok(sources)
    }

    struct WgcFlags {
        stop_flag: Arc<AtomicBool>,
        channel: Channel<InvokeResponseBody>,
        min_interval: Duration,
        max_width: Option<u32>,
    }

    struct WgcHandler {
        stop_flag: Arc<AtomicBool>,
        channel: Channel<InvokeResponseBody>,
        min_interval: Duration,
        max_width: Option<u32>,
        started_at: Instant,
        last_sent_at: Option<Instant>,
        nopad_scratch: Vec<u8>,
        scaled_scratch: Vec<u8>,
    }

    impl GraphicsCaptureApiHandler for WgcHandler {
        type Flags = WgcFlags;
        type Error = Box<dyn std::error::Error + Send + Sync>;

        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            Ok(Self {
                stop_flag: ctx.flags.stop_flag,
                channel: ctx.flags.channel,
                min_interval: ctx.flags.min_interval,
                max_width: ctx.flags.max_width,
                started_at: Instant::now(),
                last_sent_at: None,
                nopad_scratch: Vec::new(),
                scaled_scratch: Vec::new(),
            })
        }

        fn on_frame_arrived(
            &mut self,
            frame: &mut Frame,
            capture_control: InternalCaptureControl,
        ) -> Result<(), Self::Error> {
            if self.stop_flag.load(Ordering::Relaxed) {
                capture_control.stop();
                return Ok(());
            }

            let now = Instant::now();
            if let Some(last) = self.last_sent_at {
                if now.duration_since(last) < self.min_interval {
                    return Ok(());
                }
            }
            self.last_sent_at = Some(now);

            let mut fb = frame.buffer()?;
            let src_w = fb.width();
            let src_h = fb.height();
            if src_w == 0 || src_h == 0 {
                return Ok(());
            }

            let rgba_bytes: &[u8] = if fb.has_padding() {
                let tight = fb.as_nopadding_buffer()?;
                self.nopad_scratch.clear();
                self.nopad_scratch.extend_from_slice(tight);
                &self.nopad_scratch
            } else {
                fb.as_raw_buffer()
            };

            let (out_w, out_h, payload): (u32, u32, &[u8]) = match self.max_width {
                Some(max_w) if max_w >= 160 && src_w > max_w => {
                    let (dst_w, dst_h) = compute_output_dims(src_w, src_h, Some(max_w));
                    downscale_rgba8_nearest(
                        rgba_bytes,
                        src_w,
                        src_h,
                        dst_w,
                        dst_h,
                        &mut self.scaled_scratch,
                    );
                    (dst_w, dst_h, &self.scaled_scratch)
                }
                _ => (src_w, src_h, rgba_bytes),
            };

            let timestamp_us = self.started_at.elapsed().as_micros() as u64;
            let packet = pack_binary_frame(
                *b"MDXF",
                timestamp_us,
                out_w,
                out_h,
                FORMAT_RGBA8,
                payload,
            );

            if self.channel.send(InvokeResponseBody::Raw(packet)).is_err() {
                self.stop_flag.store(true, Ordering::SeqCst);
                capture_control.stop();
            }

            Ok(())
        }

        fn on_closed(&mut self) -> Result<(), Self::Error> {
            self.stop_flag.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    pub fn spawn_worker(
        req: ScreenCaptureConfig,
        stop_flag: Arc<AtomicBool>,
        on_frame: Channel<InvokeResponseBody>,
    ) -> Result<CaptureSessionInfo, String> {
        let fps = req.target_fps.clamp(1, 60);
        let min_interval = Duration::from_millis((1000 / fps) as u64);

        let cursor_setting = if req.capture_cursor {
            CursorCaptureSettings::WithCursor
        } else {
            CursorCaptureSettings::WithoutCursor
        };
        let interval_setting = MinimumUpdateIntervalSettings::Custom(min_interval);
        let flags = WgcFlags {
            stop_flag: stop_flag.clone(),
            channel: on_frame,
            min_interval,
            max_width: req.max_width,
        };

        let session_id = format!("scr_{}", unix_now_millis());

        if let Some(idx_str) = req.source_id.strip_prefix("display:") {
            let idx: usize = idx_str
                .parse()
                .map_err(|_| format!("Invalid display source_id: {}", req.source_id))?;
            let monitors =
                Monitor::enumerate().map_err(|e| format!("Failed to enumerate monitors: {e}"))?;
            let monitor = monitors
                .into_iter()
                .nth(idx)
                .ok_or_else(|| format!("Monitor index {idx} not found"))?;

            let (orig_w, orig_h) = (
                monitor.width().unwrap_or(1920),
                monitor.height().unwrap_or(1080),
            );
            let (neg_w, neg_h) = compute_output_dims(orig_w, orig_h, req.max_width);

            std::thread::Builder::new()
                .name(format!("meetdx-wgc-{session_id}"))
                .spawn(move || {
                    let settings = Settings::new(
                        monitor,
                        cursor_setting,
                        DrawBorderSettings::WithoutBorder,
                        SecondaryWindowSettings::Default,
                        interval_setting,
                        DirtyRegionSettings::Default,
                        ColorFormat::Rgba8,
                        flags,
                    );
                    if let Err(e) = WgcHandler::start(settings) {
                        eprintln!("[MeetDX WGC Monitor Error] {e:?}");
                    }
                    stop_flag.store(true, Ordering::SeqCst);
                })
                .map_err(|e| format!("Failed to spawn WGC monitor thread: {e}"))?;

            return Ok(CaptureSessionInfo {
                session_id,
                negotiated_width: neg_w,
                negotiated_height: neg_h,
                restore_token: None,
            });
        }

        if let Some(rest) = req.source_id.strip_prefix("window:") {
            let hwnd_str = rest.split(':').next().unwrap_or("");
            let hwnd_val: usize = hwnd_str
                .parse()
                .map_err(|_| format!("Invalid window source_id: {}", req.source_id))?;
            let window = Window::from_raw_hwnd(hwnd_val as *mut c_void);
            if !window.is_valid() {
                return Err("Selected window is no longer valid or visible".to_string());
            }

            let (orig_w, orig_h) = (
                window.width().unwrap_or(1280),
                window.height().unwrap_or(720),
            );
            let (neg_w, neg_h) = compute_output_dims(orig_w, orig_h, req.max_width);

            std::thread::Builder::new()
                .name(format!("meetdx-wgc-{session_id}"))
                .spawn(move || {
                    let settings = Settings::new(
                        window,
                        cursor_setting,
                        DrawBorderSettings::Default,
                        SecondaryWindowSettings::Default,
                        interval_setting,
                        DirtyRegionSettings::Default,
                        ColorFormat::Rgba8,
                        flags,
                    );
                    if let Err(e) = WgcHandler::start(settings) {
                        eprintln!("[MeetDX WGC Window Error] {e:?}");
                    }
                    stop_flag.store(true, Ordering::SeqCst);
                })
                .map_err(|e| format!("Failed to spawn WGC window thread: {e}"))?;

            return Ok(CaptureSessionInfo {
                session_id,
                negotiated_width: neg_w,
                negotiated_height: neg_h,
                restore_token: None,
            });
        }

        Err(format!("Unsupported source_id format: {}", req.source_id))
    }

    fn unix_now_millis() -> u128 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    }
}

#[cfg(all(target_os = "macos", feature = "native-capture-macos"))]
mod imp {
    use super::*;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use screencapturekit::cm_sample_buffer::CMSampleBuffer;
    use screencapturekit::sc_content_filter::{InitParams, SCContentFilter};
    use screencapturekit::sc_output_handler::{SCStreamOutputType, StreamOutput};
    use screencapturekit::sc_shareable_content::SCShareableContent;
    use screencapturekit::sc_stream::SCStream;
    use screencapturekit::sc_stream_configuration::{PixelFormat, SCStreamConfiguration};

    use crate::media::pack_binary_frame;

    const FORMAT_RGBA8: u32 = 4;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    pub fn check_permissions() -> MediaPermissionStatus {
        let granted = unsafe { CGPreflightScreenCaptureAccess() };
        MediaPermissionStatus {
            screen_capture: if granted { "granted" } else { "prompt_required" }.to_string(),
            system_audio: if granted { "granted" } else { "prompt_required" }.to_string(),
            backend: "screencapturekit".to_string(),
        }
    }

    pub fn enumerate_sources(_include_thumbnails: bool) -> Result<Vec<CaptureSourceInfo>, String> {
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            let _ = unsafe { CGRequestScreenCaptureAccess() };
            return Err(
                "macOS の「システム設定 > プライバシーとセキュリティ > 画面収録」で MeetDX を許可してください。"
                    .to_string(),
            );
        }

        let content = SCShareableContent::get()
            .map_err(|e| format!("Failed to query SCShareableContent: {e:?}"))?;

        let mut sources = Vec::new();
        for (idx, disp) in content.displays().into_iter().enumerate() {
            let id = disp.display_id();
            sources.push(CaptureSourceInfo {
                id: format!("display:{id}"),
                kind: "display".to_string(),
                title: if idx == 0 {
                    "メインディスプレイ".to_string()
                } else {
                    format!("ディスプレイ {}", idx + 1)
                },
                width: disp.width(),
                height: disp.height(),
                is_primary: idx == 0,
                thumbnail_data_url: None,
            });
        }

        for win in content.windows() {
            let title = win.title().unwrap_or_default().trim().to_string();
            if title.is_empty() {
                continue;
            }
            let frame = win.frame();
            let w = frame.size.width.max(0.0) as u32;
            let h = frame.size.height.max(0.0) as u32;
            if w < 64 || h < 64 {
                continue;
            }
            sources.push(CaptureSourceInfo {
                id: format!("window:{}", win.window_id()),
                kind: "window".to_string(),
                title,
                width: w,
                height: h,
                is_primary: false,
                thumbnail_data_url: None,
            });
        }

        Ok(sources)
    }

    struct ScFrameHandler {
        stop_flag: Arc<AtomicBool>,
        channel: Channel<InvokeResponseBody>,
        started_at: Instant,
        width: u32,
        height: u32,
    }

    impl StreamOutput for ScFrameHandler {
        fn did_output_sample_buffer(
            &self,
            sample: CMSampleBuffer,
            of_type: SCStreamOutputType,
        ) {
            if self.stop_flag.load(Ordering::Relaxed) || of_type != SCStreamOutputType::Screen {
                return;
            }
            let Ok(pixel_buf) = sample.get_image_buffer() else {
                return;
            };
            let Ok(bgra) = pixel_buf.lock_base_address_readonly_bytes() else {
                return;
            };
            let mut rgba = bgra.to_vec();
            bgra_to_rgba_in_place(&mut rgba);
            let ts_us = self.started_at.elapsed().as_micros() as u64;
            let packet = pack_binary_frame(
                *b"MDXF",
                ts_us,
                self.width,
                self.height,
                FORMAT_RGBA8,
                &rgba,
            );
            if self.channel.send(InvokeResponseBody::Raw(packet)).is_err() {
                self.stop_flag.store(true, Ordering::SeqCst);
            }
        }
    }

    pub fn spawn_worker(
        req: ScreenCaptureConfig,
        stop_flag: Arc<AtomicBool>,
        on_frame: Channel<InvokeResponseBody>,
    ) -> Result<CaptureSessionInfo, String> {
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            return Err("macOS の画面収録権限が許可されていません。".to_string());
        }

        let session_id = format!("scr_mac_{}", unix_now_millis());
        let (init_tx, init_rx) = std::sync::mpsc::sync_channel::<Result<(u32, u32), String>>(1);

        std::thread::Builder::new()
            .name(format!("meetdx-sck-{session_id}"))
            .spawn(move || {
                let mut retried = false;
                let mut sent_init = false;

                while !stop_flag.load(Ordering::Relaxed) {
                    match build_sc_stream(&req, stop_flag.clone(), on_frame.clone()) {
                        Ok((mut stream, w, h)) => {
                            if !sent_init {
                                let _ = init_tx.send(Ok((w, h)));
                                sent_init = true;
                            }
                            if let Err(e) = stream.start_capture() {
                                eprintln!("[MeetDX SCK start_capture Error] {e:?}");
                                if !retried {
                                    retried = true;
                                    std::thread::sleep(Duration::from_millis(250));
                                    continue;
                                }
                                break;
                            }
                            while !stop_flag.load(Ordering::Relaxed) {
                                std::thread::sleep(Duration::from_millis(100));
                            }
                            let _ = stream.stop_capture();
                            break;
                        }
                        Err(err) => {
                            if !retried {
                                retried = true;
                                std::thread::sleep(Duration::from_millis(250));
                                continue;
                            }
                            if !sent_init {
                                let _ = init_tx.send(Err(err));
                            }
                            break;
                        }
                    }
                }
                stop_flag.store(true, Ordering::SeqCst);
            })
            .map_err(|e| format!("Failed to spawn macOS SCK thread: {e}"))?;

        let (neg_w, neg_h) = init_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "macOS ScreenCaptureKit 起動がタイムアウトしました。".to_string())??;

        Ok(CaptureSessionInfo {
            session_id,
            negotiated_width: neg_w,
            negotiated_height: neg_h,
            restore_token: None,
        })
    }

    fn build_sc_stream(
        req: &ScreenCaptureConfig,
        stop_flag: Arc<AtomicBool>,
        on_frame: Channel<InvokeResponseBody>,
    ) -> Result<(SCStream, u32, u32), String> {
        let content = SCShareableContent::get()
            .map_err(|e| format!("SCShareableContent::get failed: {e:?}"))?;

        let (filter, orig_w, orig_h) = if let Some(id_str) = req.source_id.strip_prefix("display:") {
            let target_id: u32 = id_str.parse().unwrap_or(0);
            let displays = content.displays();
            let disp = displays
                .into_iter()
                .find(|d| d.display_id() == target_id)
                .or_else(|| content.displays().into_iter().next())
                .ok_or_else(|| "共有可能な macOS ディスプレイが見つかりません。".to_string())?;
            let filter = SCContentFilter::new(InitParams::Display(disp.clone()));
            let scale = filter.point_pixel_scale().max(1.0) as f64;
            let pw = ((disp.width() as f64) * scale).round() as u32;
            let ph = ((disp.height() as f64) * scale).round() as u32;
            (filter, pw, ph)
        } else if let Some(id_str) = req.source_id.strip_prefix("window:") {
            let target_id: u32 = id_str
                .parse()
                .map_err(|_| format!("Invalid macOS window id: {}", req.source_id))?;
            let win = content
                .windows()
                .into_iter()
                .find(|w| w.window_id() == target_id)
                .ok_or_else(|| "選択した macOS ウィンドウが見つかりません。".to_string())?;
            let frame = win.frame();
            let filter = SCContentFilter::new(InitParams::DesktopIndependentWindow(win));
            let scale = filter.point_pixel_scale().max(1.0) as f64;
            let pw = (frame.size.width.max(64.0) * scale).round() as u32;
            let ph = (frame.size.height.max(64.0) * scale).round() as u32;
            (filter, pw, ph)
        } else {
            return Err(format!("Unsupported macOS source_id: {}", req.source_id));
        };

        let (out_w, out_h) = compute_output_dims(orig_w, orig_h, req.max_width);
        let fps = req.target_fps.clamp(1, 60);

        let config = SCStreamConfiguration::new()
            .set_width(out_w)
            .set_height(out_h)
            .set_pixel_format(PixelFormat::BGRA)
            .set_shows_cursor(req.capture_cursor)
            .set_minimum_frame_interval(Duration::from_millis((1000 / fps) as u64));

        let mut stream = SCStream::new(&filter, &config);
        stream.add_output_handler(
            ScFrameHandler {
                stop_flag,
                channel: on_frame,
                started_at: Instant::now(),
                width: out_w,
                height: out_h,
            },
            SCStreamOutputType::Screen,
        );
        Ok((stream, out_w, out_h))
    }

    fn unix_now_millis() -> u128 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    }
}

#[cfg(all(target_os = "linux", feature = "native-capture-linux"))]
mod imp {
    use super::*;
    use std::io::Read;
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use ashpd::desktop::screencast::{CursorMode, Screencast, SourceType};
    use ashpd::desktop::PersistMode;
    use ashpd::WindowIdentifier;
    use xcap::Monitor;

    use crate::media::pack_binary_frame;

    const FORMAT_RGBA8: u32 = 4;

    fn is_wayland_session() -> bool {
        let session_type = std::env::var("XDG_SESSION_TYPE")
            .unwrap_or_default()
            .to_lowercase();
        session_type == "wayland" || std::env::var_os("WAYLAND_DISPLAY").is_some()
    }

    pub fn check_permissions() -> MediaPermissionStatus {
        if is_wayland_session() {
            MediaPermissionStatus {
                screen_capture: "prompt_required".to_string(),
                system_audio: "granted".to_string(),
                backend: "pipewire_portal".to_string(),
            }
        } else {
            MediaPermissionStatus {
                screen_capture: "granted".to_string(),
                system_audio: "granted".to_string(),
                backend: "x11".to_string(),
            }
        }
    }

    pub fn enumerate_sources(_include_thumbnails: bool) -> Result<Vec<CaptureSourceInfo>, String> {
        if is_wayland_session() {
            return Ok(vec![CaptureSourceInfo {
                id: "wayland:portal".to_string(),
                kind: "portal_picker".to_string(),
                title: "Wayland 画面・ウィンドウを選択 (ScreenCast Portal)".to_string(),
                width: 1920,
                height: 1080,
                is_primary: true,
                thumbnail_data_url: None,
            }]);
        }

        let monitors = Monitor::all().map_err(|e| format!("X11 Monitor::all failed: {e}"))?;
        let mut sources = Vec::new();
        for (idx, m) in monitors.into_iter().enumerate() {
            let is_primary = m.is_primary();
            sources.push(CaptureSourceInfo {
                id: format!("display:{idx}"),
                kind: "display".to_string(),
                title: if is_primary {
                    format!("{} (メイン)", m.name())
                } else {
                    m.name().to_string()
                },
                width: m.width(),
                height: m.height(),
                is_primary,
                thumbnail_data_url: None,
            });
        }
        Ok(sources)
    }

    pub fn spawn_worker(
        req: ScreenCaptureConfig,
        stop_flag: Arc<AtomicBool>,
        on_frame: Channel<InvokeResponseBody>,
    ) -> Result<CaptureSessionInfo, String> {
        if is_wayland_session() {
            return spawn_wayland_portal_worker(req, stop_flag, on_frame);
        }
        spawn_x11_worker(req, stop_flag, on_frame)
    }

    fn spawn_wayland_portal_worker(
        req: ScreenCaptureConfig,
        stop_flag: Arc<AtomicBool>,
        on_frame: Channel<InvokeResponseBody>,
    ) -> Result<CaptureSessionInfo, String> {
        let session_id = format!("scr_wl_{}", unix_now_millis());
        let (init_tx, init_rx) =
            std::sync::mpsc::sync_channel::<Result<(u32, u32, Option<String>), String>>(1);

        std::thread::Builder::new()
            .name(format!("meetdx-wl-{session_id}"))
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    let _ = init_tx
                        .send(Err("Failed to create tokio runtime for Wayland Portal".into()));
                    return;
                };

                let mut current_restore_token = req.restore_token.clone();
                let mut sent_init = false;

                for portal_attempt in 0..2 {
                    if stop_flag.load(Ordering::Relaxed) {
                        break;
                    }

                    let auth = rt.block_on(authorize_wayland_screencast(
                        req.capture_cursor,
                        current_restore_token.take(),
                    ));

                    let (node_id, fd, orig_w, orig_h, new_token) = match auth {
                        Ok(v) => v,
                        Err(err) => {
                            if !sent_init {
                                let _ = init_tx.send(Err(err));
                            }
                            break;
                        }
                    };

                    if new_token.is_some() {
                        current_restore_token = new_token.clone();
                    }

                    let (out_w, out_h) = compute_output_dims(orig_w, orig_h, req.max_width);
                    if !sent_init {
                        let _ = init_tx.send(Ok((out_w, out_h, new_token)));
                        sent_init = true;
                    }

                    let fps = req.target_fps.clamp(1, 60);
                    for stream_attempt in 0..2 {
                        if stop_flag.load(Ordering::Relaxed) {
                            break;
                        }
                        let stream_res = run_pipewire_gst_stream(
                            fd.as_raw_fd(),
                            node_id,
                            out_w,
                            out_h,
                            fps,
                            &stop_flag,
                            &on_frame,
                        );
                        if stream_res.is_ok() || stop_flag.load(Ordering::Relaxed) {
                            break;
                        }
                        eprintln!(
                            "[MeetDX Wayland PipeWire] portal={portal_attempt} stream={stream_attempt} err={:?}",
                            stream_res.err()
                        );
                        std::thread::sleep(Duration::from_millis(300));
                    }
                }

                stop_flag.store(true, Ordering::SeqCst);
            })
            .map_err(|e| format!("Failed to spawn Wayland worker: {e}"))?;

        let (neg_w, neg_h, new_token) = init_rx
            .recv_timeout(Duration::from_secs(180))
            .map_err(|_| "Wayland 画面共有の許可ダイアログがタイムアウトしました。".to_string())??;

        Ok(CaptureSessionInfo {
            session_id,
            negotiated_width: neg_w,
            negotiated_height: neg_h,
            restore_token: new_token,
        })
    }

    async fn authorize_wayland_screencast(
        capture_cursor: bool,
        restore_token: Option<String>,
    ) -> Result<(u32, std::os::fd::OwnedFd, u32, u32, Option<String>), String> {
        let proxy = Screencast::new()
            .await
            .map_err(|e| format!("XDG ScreenCast Portal に接続できません: {e}"))?;
        let session = proxy
            .create_session()
            .await
            .map_err(|e| format!("ScreenCast セッション作成失敗: {e}"))?;

        let cursor_mode = if capture_cursor {
            CursorMode::Embedded
        } else {
            CursorMode::Hidden
        };

        proxy
            .select_sources(
                &session,
                cursor_mode,
                SourceType::Monitor | SourceType::Window,
                false,
                restore_token.as_deref(),
                PersistMode::ExplicitlyRevoked,
            )
            .await
            .map_err(|e| format!("ScreenCast SelectSources 失敗: {e}"))?;

        let response = proxy
            .start(&session, &WindowIdentifier::default())
            .await
            .map_err(|e| format!("ScreenCast 許可がキャンセルまたは拒否されました: {e}"))?
            .response()
            .map_err(|e| format!("ScreenCast Start 応答エラー: {e}"))?;

        let stream = response
            .streams()
            .first()
            .ok_or_else(|| "Wayland で共有する画面が選択されませんでした。".to_string())?;
        let node_id = stream.pipe_wire_node_id();
        let (w, h) = stream
            .size()
            .map(|(sw, sh)| (sw.max(64) as u32, sh.max(64) as u32))
            .unwrap_or((1920, 1080));
        let new_token = response.restore_token().map(|s| s.to_string());

        let fd = proxy
            .open_pipe_wire_remote(&session)
            .await
            .map_err(|e| format!("OpenPipeWireRemote 失敗: {e}"))?;

        Ok((node_id, fd, w, h, new_token))
    }

    fn run_pipewire_gst_stream(
        raw_fd: i32,
        node_id: u32,
        out_w: u32,
        out_h: u32,
        fps: u32,
        stop_flag: &Arc<AtomicBool>,
        on_frame: &Channel<InvokeResponseBody>,
    ) -> Result<(), String> {
        let mut cmd = Command::new("gst-launch-1.0");
        cmd.args([
            "-q",
            "pipewiresrc",
            &format!("fd={raw_fd}"),
            &format!("path={node_id}"),
            "do-timestamp=true",
            "keepalive-time=1000",
            "!",
            "videorate",
            "!",
            "videoscale",
            "!",
            "videoconvert",
            "!",
            &format!(
                "video/x-raw,format=RGBA,width={out_w},height={out_h},framerate={fps}/1"
            ),
            "!",
            "fdsink",
            "fd=1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

        // Clear FD_CLOEXEC so the child inherits the authorized PipeWire FD
        unsafe {
            cmd.pre_exec(move || {
                let flags = libc::fcntl(raw_fd, libc::F_GETFD);
                if flags >= 0 {
                    libc::fcntl(raw_fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC);
                }
                Ok(())
            });
        }

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "gst-launch-1.0 の起動に失敗しました（gstreamer1.0-pipewire を確認してください）: {e}"
            )
        })?;

        let Some(mut stdout) = child.stdout.take() else {
            let _ = child.kill();
            return Err("PipeWire stdout pipe を取得できませんでした。".to_string());
        };

        let frame_bytes = (out_w as usize) * (out_h as usize) * 4;
        let mut frame_buf = vec![0u8; frame_bytes];
        let started_at = Instant::now();

        let result = loop {
            if stop_flag.load(Ordering::Relaxed) {
                break Ok(());
            }
            if let Err(e) = stdout.read_exact(&mut frame_buf) {
                break Err(format!("PipeWire frame read ended: {e}"));
            }
            let ts_us = started_at.elapsed().as_micros() as u64;
            let packet = pack_binary_frame(
                *b"MDXF",
                ts_us,
                out_w,
                out_h,
                FORMAT_RGBA8,
                &frame_buf,
            );
            if on_frame.send(InvokeResponseBody::Raw(packet)).is_err() {
                stop_flag.store(true, Ordering::SeqCst);
                break Ok(());
            }
        };

        let _ = child.kill();
        let _ = child.wait();
        result
    }

    fn spawn_x11_worker(
        req: ScreenCaptureConfig,
        stop_flag: Arc<AtomicBool>,
        on_frame: Channel<InvokeResponseBody>,
    ) -> Result<CaptureSessionInfo, String> {
        let idx: usize = req
            .source_id
            .strip_prefix("display:")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);

        let monitors = Monitor::all().map_err(|e| format!("X11 Monitor::all failed: {e}"))?;
        let initial = monitors
            .get(idx)
            .or_else(|| monitors.first())
            .ok_or_else(|| "利用可能な X11 モニターが見つかりません。".to_string())?;
        let (neg_w, neg_h) = compute_output_dims(initial.width(), initial.height(), req.max_width);
        let session_id = format!("scr_x11_{}", unix_now_millis());
        let fps = req.target_fps.clamp(1, 60);
        let frame_interval = Duration::from_millis((1000 / fps) as u64);

        std::thread::Builder::new()
            .name(format!("meetdx-x11-{session_id}"))
            .spawn(move || {
                let started_at = Instant::now();
                let mut scaled_scratch = Vec::new();

                while !stop_flag.load(Ordering::Relaxed) {
                    let tick_start = Instant::now();
                    let monitors = match Monitor::all() {
                        Ok(list) if !list.is_empty() => list,
                        _ => {
                            std::thread::sleep(Duration::from_millis(500));
                            continue;
                        }
                    };
                    let mon = monitors.get(idx).unwrap_or(&monitors[0]);
                    if let Ok(img) = mon.capture_image() {
                        let (src_w, src_h) = img.dimensions();
                        let raw = img.into_raw();
                        let (out_w, out_h, payload): (u32, u32, &[u8]) = match req.max_width {
                            Some(max_w) if max_w >= 160 && src_w > max_w => {
                                let (dw, dh) = compute_output_dims(src_w, src_h, Some(max_w));
                                downscale_rgba8_nearest(
                                    &raw,
                                    src_w,
                                    src_h,
                                    dw,
                                    dh,
                                    &mut scaled_scratch,
                                );
                                (dw, dh, &scaled_scratch)
                            }
                            _ => (src_w, src_h, &raw),
                        };

                        let ts_us = started_at.elapsed().as_micros() as u64;
                        let packet = pack_binary_frame(
                            *b"MDXF",
                            ts_us,
                            out_w,
                            out_h,
                            FORMAT_RGBA8,
                            payload,
                        );
                        if on_frame.send(InvokeResponseBody::Raw(packet)).is_err() {
                            stop_flag.store(true, Ordering::SeqCst);
                            break;
                        }
                    }

                    let elapsed = tick_start.elapsed();
                    if elapsed < frame_interval {
                        std::thread::sleep(frame_interval - elapsed);
                    }
                }

                stop_flag.store(true, Ordering::SeqCst);
            })
            .map_err(|e| format!("Failed to spawn X11 worker: {e}"))?;

        Ok(CaptureSessionInfo {
            session_id,
            negotiated_width: neg_w,
            negotiated_height: neg_h,
            restore_token: None,
        })
    }

    fn unix_now_millis() -> u128 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    }
}

#[cfg(not(any(
    all(target_os = "windows", feature = "native-capture-windows"),
    all(target_os = "macos", feature = "native-capture-macos"),
    all(target_os = "linux", feature = "native-capture-linux")
)))]
mod imp {
    use super::*;

    pub fn check_permissions() -> MediaPermissionStatus {
        MediaPermissionStatus {
            screen_capture: "granted".to_string(),
            system_audio: "granted".to_string(),
            backend: "webview_standard".to_string(),
        }
    }

    pub fn enumerate_sources(_include_thumbnails: bool) -> Result<Vec<CaptureSourceInfo>, String> {
        Ok(Vec::new())
    }

    pub fn spawn_worker(
        _req: ScreenCaptureConfig,
        _stop_flag: Arc<AtomicBool>,
        _on_frame: Channel<InvokeResponseBody>,
    ) -> Result<CaptureSessionInfo, String> {
        Err("Native capture feature is disabled; use WebView standard getDisplayMedia.".to_string())
    }
}

pub fn check_os_permissions() -> MediaPermissionStatus {
    imp::check_permissions()
}

pub fn enumerate_os_sources(include_thumbnails: bool) -> Result<Vec<CaptureSourceInfo>, String> {
    imp::enumerate_sources(include_thumbnails)
}

pub fn spawn_capture_worker(
    req: ScreenCaptureConfig,
    stop_flag: Arc<AtomicBool>,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<CaptureSessionInfo, String> {
    imp::spawn_worker(req, stop_flag, on_frame)
}
