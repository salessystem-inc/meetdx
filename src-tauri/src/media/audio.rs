#[allow(unused_imports)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::ipc::{Channel, InvokeResponseBody};

use super::{AudioSessionInfo, SystemAudioConfig};

#[cfg(all(target_os = "windows", feature = "native-capture-windows"))]
mod imp {
    use super::*;
    use std::collections::VecDeque;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    use wasapi::{
        deinitialize, initialize_mta, AudioClient, DeviceEnumerator, Direction, SampleType,
        StreamMode, WaveFormat,
    };

    use crate::media::pack_binary_frame;

    const FORMAT_PCM_F32LE: u32 = 10;
    const CHUNK_MS: u32 = 20;

    pub fn spawn_worker(
        req: SystemAudioConfig,
        stop_flag: Arc<AtomicBool>,
        on_audio: Channel<InvokeResponseBody>,
    ) -> Result<AudioSessionInfo, String> {
        let sample_rate = if req.sample_rate == 0 {
            48_000
        } else {
            req.sample_rate
        };
        let channels = if req.channels == 0 {
            2
        } else {
            req.channels.clamp(1, 2)
        };
        let target_pid = req
            .target_source_id
            .as_deref()
            .and_then(extract_pid_from_source_id);

        let session_id = format!("aud_{}", unix_now_millis());
        let (init_tx, init_rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);

        std::thread::Builder::new()
            .name(format!("meetdx-wasapi-{session_id}"))
            .spawn(move || {
                if let Err(e) = initialize_mta().ok() {
                    let _ = init_tx.send(Err(format!("COM initialize_mta failed: {e:?}")));
                    return;
                }

                let run_result = run_loopback_loop(
                    sample_rate,
                    channels,
                    target_pid,
                    stop_flag.clone(),
                    on_audio,
                    init_tx,
                );

                if let Err(e) = run_result {
                    eprintln!("[MeetDX WASAPI Loopback Error] {e}");
                }

                stop_flag.store(true, Ordering::SeqCst);
                deinitialize();
            })
            .map_err(|e| format!("Failed to spawn WASAPI thread: {e}"))?;

        init_rx
            .recv()
            .map_err(|_| "WASAPI worker terminated unexpectedly during init".to_string())??;

        Ok(AudioSessionInfo {
            session_id,
            sample_rate,
            channels,
        })
    }

    fn run_loopback_loop(
        sample_rate: u32,
        channels: u16,
        target_pid: Option<u32>,
        stop_flag: Arc<AtomicBool>,
        on_audio: Channel<InvokeResponseBody>,
        init_tx: std::sync::mpsc::SyncSender<Result<(), String>>,
    ) -> Result<(), String> {
        let audio_client_res = match target_pid {
            Some(pid) if pid > 0 => AudioClient::new_application_loopback_client(pid, true)
                .map_err(|e| format!("Failed to create app loopback client (pid={pid}): {e}")),
            _ => {
                let enumerator = DeviceEnumerator::new()
                    .map_err(|e| format!("DeviceEnumerator::new failed: {e}"))?;
                let device = enumerator
                    .get_default_device(Direction::Render)
                    .map_err(|e| format!("get_default_device(Render) failed: {e}"))?;
                device
                    .get_iaudioclient()
                    .map_err(|e| format!("get_iaudioclient failed: {e}"))
            }
        };

        let mut audio_client = match audio_client_res {
            Ok(c) => c,
            Err(e) => {
                let _ = init_tx.send(Err(e.clone()));
                return Err(e);
            }
        };

        let desired_format = WaveFormat::new(
            32,
            32,
            &SampleType::Float,
            sample_rate as usize,
            channels as usize,
            None,
        );

        let mode = StreamMode::EventsShared {
            autoconvert: true,
            buffer_duration_hns: (CHUNK_MS as i64) * 10_000,
        };

        if let Err(e) =
            audio_client.initialize_client(&desired_format, &Direction::Capture, &mode)
        {
            let msg = format!("WASAPI initialize_client failed: {e}");
            let _ = init_tx.send(Err(msg.clone()));
            return Err(msg);
        }

        let h_event = match audio_client.set_get_eventhandle() {
            Ok(h) => h,
            Err(e) => {
                let msg = format!("WASAPI set_get_eventhandle failed: {e}");
                let _ = init_tx.send(Err(msg.clone()));
                return Err(msg);
            }
        };

        let capture_client = match audio_client.get_audiocaptureclient() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("WASAPI get_audiocaptureclient failed: {e}");
                let _ = init_tx.send(Err(msg.clone()));
                return Err(msg);
            }
        };

        if let Err(e) = audio_client.start_stream() {
            let msg = format!("WASAPI start_stream failed: {e}");
            let _ = init_tx.send(Err(msg.clone()));
            return Err(msg);
        }

        let _ = init_tx.send(Ok(()));

        let bytes_per_chunk =
            ((sample_rate as usize * CHUNK_MS as usize) / 1000) * (channels as usize) * 4;
        let mut queue: VecDeque<u8> = VecDeque::with_capacity(bytes_per_chunk * 4);
        let mut chunk_buf: Vec<u8> = Vec::with_capacity(bytes_per_chunk);
        let started_at = Instant::now();

        while !stop_flag.load(Ordering::Relaxed) {
            let _ = h_event.wait_for_event(100);
            if stop_flag.load(Ordering::Relaxed) {
                break;
            }

            loop {
                let next_frames = match capture_client.get_next_packet_size() {
                    Ok(Some(n)) => n,
                    Ok(None) | Err(_) => 0,
                };
                if next_frames == 0 {
                    break;
                }
                if let Err(e) = capture_client.read_from_device_to_deque(&mut queue) {
                    eprintln!("[MeetDX WASAPI Read Error] {e}");
                    break;
                }
            }

            while queue.len() >= bytes_per_chunk {
                chunk_buf.clear();
                chunk_buf.extend(queue.drain(..bytes_per_chunk));

                let timestamp_us = started_at.elapsed().as_micros() as u64;
                let packet = pack_binary_frame(
                    *b"MDXA",
                    timestamp_us,
                    sample_rate,
                    channels as u32,
                    FORMAT_PCM_F32LE,
                    &chunk_buf,
                );

                if on_audio.send(InvokeResponseBody::Raw(packet)).is_err() {
                    stop_flag.store(true, Ordering::SeqCst);
                    break;
                }
            }
        }

        let _ = audio_client.stop_stream();
        Ok(())
    }

    fn extract_pid_from_source_id(source_id: &str) -> Option<u32> {
        let rest = source_id.strip_prefix("window:")?;
        let pid_str = rest.split(':').nth(1)?;
        pid_str.parse::<u32>().ok().filter(|&pid| pid > 0)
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
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use screencapturekit::cm_sample_buffer::CMSampleBuffer;
    use screencapturekit::sc_content_filter::{InitParams, SCContentFilter};
    use screencapturekit::sc_output_handler::{SCStreamOutputType, StreamOutput};
    use screencapturekit::sc_shareable_content::SCShareableContent;
    use screencapturekit::sc_stream::SCStream;
    use screencapturekit::sc_stream_configuration::SCStreamConfiguration;

    use crate::media::pack_binary_frame;

    const FORMAT_PCM_F32LE: u32 = 10;
    const CHUNK_MS: u32 = 20;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }

    struct ScAudioHandler {
        stop_flag: Arc<AtomicBool>,
        channel: Channel<InvokeResponseBody>,
        sample_rate: u32,
        channels: u16,
        bytes_per_chunk: usize,
        started_at: Instant,
        queue: Mutex<VecDeque<u8>>,
    }

    impl StreamOutput for ScAudioHandler {
        fn did_output_sample_buffer(
            &self,
            sample: CMSampleBuffer,
            of_type: SCStreamOutputType,
        ) {
            if self.stop_flag.load(Ordering::Relaxed) || of_type != SCStreamOutputType::Audio {
                return;
            }
            let Ok(audio_list) = sample.get_audio_buffer_list() else {
                return;
            };
            let interleaved_bytes = normalize_sc_audio_to_f32le_interleaved(
                &audio_list,
                self.channels as usize,
            );
            if interleaved_bytes.is_empty() {
                return;
            }

            let Ok(mut q) = self.queue.lock() else {
                return;
            };
            q.extend(interleaved_bytes);

            let mut chunk_buf = Vec::with_capacity(self.bytes_per_chunk);
            while q.len() >= self.bytes_per_chunk {
                chunk_buf.clear();
                chunk_buf.extend(q.drain(..self.bytes_per_chunk));

                let ts_us = self.started_at.elapsed().as_micros() as u64;
                let packet = pack_binary_frame(
                    *b"MDXA",
                    ts_us,
                    self.sample_rate,
                    self.channels as u32,
                    FORMAT_PCM_F32LE,
                    &chunk_buf,
                );
                if self.channel.send(InvokeResponseBody::Raw(packet)).is_err() {
                    self.stop_flag.store(true, Ordering::SeqCst);
                    break;
                }
            }
        }
    }

    fn normalize_sc_audio_to_f32le_interleaved(
        buffers: &[Vec<u8>],
        target_channels: usize,
    ) -> Vec<u8> {
        if buffers.is_empty() {
            return Vec::new();
        }
        if buffers.len() == 1 {
            return buffers[0].clone();
        }
        let frames = buffers[0].len() / 4;
        let ch_count = target_channels.min(buffers.len()).max(1);
        let mut out = Vec::with_capacity(frames * ch_count * 4);
        for f in 0..frames {
            let off = f * 4;
            for ch in 0..ch_count {
                let src = &buffers[ch];
                if off + 4 <= src.len() {
                    out.extend_from_slice(&src[off..off + 4]);
                } else {
                    out.extend_from_slice(&0.0f32.to_le_bytes());
                }
            }
        }
        out
    }

    pub fn spawn_worker(
        req: SystemAudioConfig,
        stop_flag: Arc<AtomicBool>,
        on_audio: Channel<InvokeResponseBody>,
    ) -> Result<AudioSessionInfo, String> {
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            return Err("macOS の画面収録権限が許可されていないためシステム音声を取得できません。".into());
        }

        let sample_rate = if req.sample_rate == 0 { 48_000 } else { req.sample_rate };
        let channels = if req.channels == 0 { 2 } else { req.channels.clamp(1, 2) };
        let session_id = format!("aud_mac_{}", unix_now_millis());
        let (init_tx, init_rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);

        std::thread::Builder::new()
            .name(format!("meetdx-sck-aud-{session_id}"))
            .spawn(move || {
                let content = match SCShareableContent::get() {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = init_tx.send(Err(format!("SCShareableContent failed: {e:?}")));
                        return;
                    }
                };
                let Some(display) = content.displays().into_iter().next() else {
                    let _ = init_tx.send(Err("macOS ディスプレイが見つかりません。".into()));
                    return;
                };

                let filter = SCContentFilter::new(InitParams::Display(display));
                let config = SCStreamConfiguration::new()
                    .set_width(2)
                    .set_height(2)
                    .set_minimum_frame_interval(Duration::from_secs(1))
                    .set_captures_audio(true)
                    .set_excludes_current_process_audio(true)
                    .set_sample_rate(sample_rate)
                    .set_channel_count(channels as u32);

                let bytes_per_chunk =
                    ((sample_rate as usize * CHUNK_MS as usize) / 1000) * (channels as usize) * 4;

                let mut stream = SCStream::new(&filter, &config);
                stream.add_output_handler(
                    ScAudioHandler {
                        stop_flag: stop_flag.clone(),
                        channel: on_audio,
                        sample_rate,
                        channels,
                        bytes_per_chunk,
                        started_at: Instant::now(),
                        queue: Mutex::new(VecDeque::with_capacity(bytes_per_chunk * 4)),
                    },
                    SCStreamOutputType::Audio,
                );

                if let Err(e) = stream.start_capture() {
                    let _ = init_tx.send(Err(format!("macOS 音声キャプチャ開始失敗: {e:?}")));
                    return;
                }
                let _ = init_tx.send(Ok(()));

                while !stop_flag.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(100));
                }
                let _ = stream.stop_capture();
                stop_flag.store(true, Ordering::SeqCst);
            })
            .map_err(|e| format!("Failed to spawn macOS audio thread: {e}"))?;

        init_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "macOS システム音声の初期化がタイムアウトしました。".to_string())??;

        Ok(AudioSessionInfo {
            session_id,
            sample_rate,
            channels,
        })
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
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use crate::media::pack_binary_frame;

    const FORMAT_PCM_F32LE: u32 = 10;
    const CHUNK_MS: u32 = 20;

    fn resolve_default_monitor_source() -> Option<String> {
        let out = Command::new("pactl")
            .args(["get-default-sink"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let sink = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if sink.is_empty() {
            None
        } else {
            Some(format!("{sink}.monitor"))
        }
    }

    fn spawn_linux_audio_child(sample_rate: u32, channels: u16) -> Result<Child, String> {
        let rate_str = sample_rate.to_string();
        let ch_str = channels.to_string();

        if let Some(monitor_src) = resolve_default_monitor_source() {
            if let Ok(child) = Command::new("parec")
                .args([
                    "--format=float32le",
                    &format!("--rate={rate_str}"),
                    &format!("--channels={ch_str}"),
                    "--latency-msec=20",
                    "--device",
                    &monitor_src,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            {
                return Ok(child);
            }
        }

        Command::new("pw-record")
            .args([
                "--raw",
                "--format=f32",
                &format!("--rate={rate_str}"),
                &format!("--channels={ch_str}"),
                "--properties=stream.capture.sink=true",
                "-",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                format!(
                    "Linux システム音声取得ツール (parec / pw-record) を起動できません: {e}"
                )
            })
    }

    pub fn spawn_worker(
        req: SystemAudioConfig,
        stop_flag: Arc<AtomicBool>,
        on_audio: Channel<InvokeResponseBody>,
    ) -> Result<AudioSessionInfo, String> {
        let sample_rate = if req.sample_rate == 0 { 48_000 } else { req.sample_rate };
        let channels = if req.channels == 0 { 2 } else { req.channels.clamp(1, 2) };
        let session_id = format!("aud_lnx_{}", unix_now_millis());
        let (init_tx, init_rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);

        std::thread::Builder::new()
            .name(format!("meetdx-lnx-aud-{session_id}"))
            .spawn(move || {
                let bytes_per_chunk =
                    ((sample_rate as usize * CHUNK_MS as usize) / 1000) * (channels as usize) * 4;
                let mut chunk_buf = vec![0u8; bytes_per_chunk];
                let started_at = Instant::now();
                let mut sent_init = false;

                for attempt in 0..3 {
                    if stop_flag.load(Ordering::Relaxed) {
                        break;
                    }
                    let mut child = match spawn_linux_audio_child(sample_rate, channels) {
                        Ok(c) => c,
                        Err(err) => {
                            if !sent_init {
                                let _ = init_tx.send(Err(err));
                            }
                            break;
                        }
                    };

                    let Some(mut stdout) = child.stdout.take() else {
                        let _ = child.kill();
                        if !sent_init {
                            let _ = init_tx.send(Err("Linux audio stdout pipe unavailable".into()));
                        }
                        break;
                    };

                    if !sent_init {
                        let _ = init_tx.send(Ok(()));
                        sent_init = true;
                    }

                    loop {
                        if stop_flag.load(Ordering::Relaxed) {
                            break;
                        }
                        if let Err(e) = stdout.read_exact(&mut chunk_buf) {
                            eprintln!("[MeetDX Linux Audio] attempt={attempt} read ended: {e}");
                            break;
                        }
                        let ts_us = started_at.elapsed().as_micros() as u64;
                        let packet = pack_binary_frame(
                            *b"MDXA",
                            ts_us,
                            sample_rate,
                            channels as u32,
                            FORMAT_PCM_F32LE,
                            &chunk_buf,
                        );
                        if on_audio.send(InvokeResponseBody::Raw(packet)).is_err() {
                            stop_flag.store(true, Ordering::SeqCst);
                            break;
                        }
                    }

                    let _ = child.kill();
                    let _ = child.wait();
                    if !stop_flag.load(Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(300));
                    }
                }

                stop_flag.store(true, Ordering::SeqCst);
            })
            .map_err(|e| format!("Failed to spawn Linux audio thread: {e}"))?;

        init_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "Linux システム音声の初期化がタイムアウトしました。".to_string())??;

        Ok(AudioSessionInfo {
            session_id,
            sample_rate,
            channels,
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

    pub fn spawn_worker(
        _req: SystemAudioConfig,
        _stop_flag: Arc<AtomicBool>,
        _on_audio: Channel<InvokeResponseBody>,
    ) -> Result<AudioSessionInfo, String> {
        Err("Native audio loopback feature is disabled; use WebView standard audio share.".to_string())
    }
}

pub fn spawn_loopback_worker(
    req: SystemAudioConfig,
    stop_flag: Arc<AtomicBool>,
    on_audio: Channel<InvokeResponseBody>,
) -> Result<AudioSessionInfo, String> {
    imp::spawn_worker(req, stop_flag, on_audio)
}
