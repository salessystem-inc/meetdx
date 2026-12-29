/// Native write-only text clipboard support for MeetDX desktop (v0.9.3 — M092-05).
/// - Windows: Creates a valid non-NULL message-only owner HWND (CreateWindowExW + HWND_MESSAGE)
///   per Microsoft Win32 OpenClipboard / SetClipboardData owner requirements, allocates & fills
///   CF_UNICODETEXT HGLOBAL BEFORE opening/emptying the clipboard, retries briefly on contention,
///   and frees resources on every error path.
/// - macOS: pbcopy (UTF-8 stdin)
/// - Linux: wl-copy / xclip / xsel (UTF-8 stdin)
/// Deliberately write-only in production: never reads clipboard contents.

pub fn encode_utf16_nul(text: &str) -> Vec<u16> {
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    wide.push(0);
    wide
}

#[cfg(target_os = "windows")]
pub fn write_clipboard_text_native(text: &str) -> Result<(), String> {
    use std::ffi::c_void;
    use std::ptr;
    use std::thread;
    use std::time::Duration;

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;
    const HWND_MESSAGE: isize = -3;

    #[link(name = "user32")]
    extern "system" {
        fn CreateWindowExW(
            dw_ex_style: u32,
            lp_class_name: *const u16,
            lp_window_name: *const u16,
            dw_style: u32,
            x: i32,
            y: i32,
            n_width: i32,
            n_height: i32,
            hwnd_parent: *mut c_void,
            h_menu: *mut c_void,
            h_instance: *mut c_void,
            lp_param: *mut c_void,
        ) -> *mut c_void;
        fn DestroyWindow(hwnd: *mut c_void) -> i32;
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

    // Built-in Win32 "STATIC" class (no RegisterClassW needed) + empty title
    let static_class = encode_utf16_nul("STATIC");
    let empty_title = encode_utf16_nul("");

    unsafe {
        // 1. Prepare HGLOBAL memory BEFORE touching/emptying the existing clipboard (M092-05)!
        let h_mem = GlobalAlloc(GMEM_MOVEABLE, byte_len);
        if h_mem.is_null() {
            return Err("Failed to allocate global clipboard memory.".to_string());
        }
        let dst = GlobalLock(h_mem) as *mut u16;
        if dst.is_null() {
            GlobalFree(h_mem);
            return Err("Failed to lock clipboard memory.".to_string());
        }
        ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
        GlobalUnlock(h_mem);

        // 2. Create a valid non-NULL message-only owner HWND on this thread
        //    (Required by Microsoft Learn: OpenClipboard(NULL) + EmptyClipboard() causes SetClipboardData to fail!)
        let owner_hwnd = CreateWindowExW(
            0,
            static_class.as_ptr(),
            empty_title.as_ptr(),
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE as *mut c_void,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
        );
        if owner_hwnd.is_null() {
            GlobalFree(h_mem);
            return Err("Failed to create Windows clipboard owner window.".to_string());
        }

        // 3. Open clipboard with valid owner HWND (short retry loop for transient clipboard contention)
        let mut opened = false;
        for attempt in 0..6 {
            if OpenClipboard(owner_hwnd) != 0 {
                opened = true;
                break;
            }
            if attempt < 5 {
                thread::sleep(Duration::from_millis(15));
            }
        }
        if !opened {
            DestroyWindow(owner_hwnd);
            GlobalFree(h_mem);
            return Err("Failed to open Windows clipboard with owner window.".to_string());
        }

        if EmptyClipboard() == 0 {
            CloseClipboard();
            DestroyWindow(owner_hwnd);
            GlobalFree(h_mem);
            return Err("Failed to clear Windows clipboard.".to_string());
        }

        if SetClipboardData(CF_UNICODETEXT, h_mem).is_null() {
            CloseClipboard();
            DestroyWindow(owner_hwnd);
            GlobalFree(h_mem);
            return Err("Failed to commit Unicode text to Windows clipboard.".to_string());
        }

        // System now owns h_mem (do NOT call GlobalFree after SetClipboardData succeeds!).
        // With immediate (non-delayed) HGLOBAL data, DestroyWindow preserves the committed clipboard text.
        CloseClipboard();
        DestroyWindow(owner_hwnd);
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

    /// M092-05 (T23): Real Windows Win32 clipboard roundtrip test verifying Japanese + newlines + JSON
    /// survive OpenClipboard(owner_hwnd) -> EmptyClipboard -> SetClipboardData -> CloseClipboard -> DestroyWindow.
    /// Production code remains strictly write-only; read-back helper exists ONLY in #[cfg(test)].
    #[cfg(target_os = "windows")]
    #[test]
    fn windows_native_clipboard_writes_unicode_json_roundtrip() {
        use std::ffi::c_void;
        use std::ptr;

        const CF_UNICODETEXT: u32 = 13;

        #[link(name = "user32")]
        extern "system" {
            fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
            fn GetClipboardData(u_format: u32) -> *mut c_void;
            fn CloseClipboard() -> i32;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
            fn GlobalUnlock(h_mem: *mut c_void) -> i32;
        }

        let payload = "{\n  \"schemaVersion\": 2,\n  \"title\": \"グローバル企業のガラス張りオフィス\",\n  \"status\": \"tracking\"\n}";
        write_clipboard_text_native(payload).expect("write_clipboard_text_native must succeed on Windows");

        unsafe {
            assert_ne!(OpenClipboard(ptr::null_mut()), 0, "OpenClipboard for read verification failed");
            let h_data = GetClipboardData(CF_UNICODETEXT);
            assert!(!h_data.is_null(), "GetClipboardData(CF_UNICODETEXT) returned NULL after write");
            let p_wide = GlobalLock(h_data) as *const u16;
            assert!(!p_wide.is_null(), "GlobalLock failed during read verification");
            let mut len = 0usize;
            while *p_wide.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(p_wide, len);
            let actual = String::from_utf16(slice).expect("Valid UTF-16 from Windows clipboard");
            GlobalUnlock(h_data);
            CloseClipboard();
            assert_eq!(actual, payload);
        }
    }
}
