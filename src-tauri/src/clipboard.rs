/// Native write-only text clipboard support for MeetDX desktop (v0.9.0).
/// - Windows: Win32 CF_UNICODETEXT (UTF-16LE, zero external crate dependencies)
/// - macOS: pbcopy (UTF-8 stdin)
/// - Linux: wl-copy / xclip / xsel (UTF-8 stdin)
/// Deliberately write-only: never reads clipboard contents.

pub fn encode_utf16_nul(text: &str) -> Vec<u16> {
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    wide.push(0);
    wide
}

#[cfg(target_os = "windows")]
pub fn write_clipboard_text_native(text: &str) -> Result<(), String> {
    use std::ffi::c_void;
    use std::ptr;

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(u_format: u32, h_mem: *mut c_void) -> *mut c_void;
        fn CloseClipboard() -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> *mut c_void;
        fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(h_mem: *mut c_void) -> i32;
        fn GlobalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    let wide = encode_utf16_nul(text);
    let byte_len = wide
        .len()
        .checked_mul(2)
        .ok_or_else(|| "Clipboard payload too large.".to_string())?;

    unsafe {
        if OpenClipboard(ptr::null_mut()) == 0 {
            return Err("Failed to open Windows clipboard.".to_string());
        }
        if EmptyClipboard() == 0 {
            CloseClipboard();
            return Err("Failed to clear Windows clipboard.".to_string());
        }
        let h_mem = GlobalAlloc(GMEM_MOVEABLE, byte_len);
        if h_mem.is_null() {
            CloseClipboard();
            return Err("Failed to allocate global clipboard memory.".to_string());
        }
        let dst = GlobalLock(h_mem) as *mut u16;
        if dst.is_null() {
            GlobalFree(h_mem);
            CloseClipboard();
            return Err("Failed to lock clipboard memory.".to_string());
        }
        ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
        GlobalUnlock(h_mem);
        if SetClipboardData(CF_UNICODETEXT, h_mem).is_null() {
            GlobalFree(h_mem);
            CloseClipboard();
            return Err("Failed to commit Unicode text to Windows clipboard.".to_string());
        }
        CloseClipboard();
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn write_clipboard_text_native(text: &str) -> Result<(), String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut child = Command::new("pbcopy")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to spawn pbcopy: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .map_err(|e| format!("Failed to write to pbcopy: {e}"))?;
    }
    let status = child.wait().map_err(|e| format!("pbcopy wait failed: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("pbcopy exited with status {status}"))
    }
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
pub fn write_clipboard_text_native(text: &str) -> Result<(), String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let candidates: &[(&str, &[&str])] = &[
        ("wl-copy", &[]),
        ("xclip", &["-selection", "clipboard"]),
        ("xsel", &["--clipboard", "--input"]),
    ];
    for (bin, args) in candidates {
        let Ok(mut child) = Command::new(bin)
            .args(*args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            continue;
        };
        if let Some(mut stdin) = child.stdin.take() {
            if stdin.write_all(text.as_bytes()).is_err() {
                let _ = child.wait();
                continue;
            }
        }
        if let Ok(status) = child.wait() {
            if status.success() {
                return Ok(());
            }
        }
    }
    Err("No desktop clipboard utility (wl-copy/xclip/xsel) succeeded.".to_string())
}

#[tauri::command]
pub fn clipboard_write_text(text: String) -> Result<(), String> {
    const MAX_CLIPBOARD_TEXT_BYTES: usize = 512 * 1024;
    if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
        return Err("Clipboard payload exceeds 512 KiB safety limit.".to_string());
    }
    write_clipboard_text_native(&text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_unicode_japanese_and_newlines_with_nul_terminator() {
        let sample = "{\n  \"label\": \"明るいオフィス\"\n}";
        let wide = encode_utf16_nul(sample);
        assert_eq!(*wide.last().unwrap(), 0u16);
        let decoded = String::from_utf16(&wide[..wide.len() - 1]).unwrap();
        assert_eq!(decoded, sample);
    }

    #[test]
    fn encodes_empty_string_as_single_nul() {
        assert_eq!(encode_utf16_nul(""), vec![0u16]);
    }
}
