#![deny(unsafe_op_in_unsafe_fn)]

use std::alloc::{alloc_zeroed, dealloc, Layout};
use std::ptr;

use nnnoiseless::DenoiseState;

const HEADER_SIZE: usize = 16;
const ALIGN: usize = 16;

/// Returns the RNNoise processing frame size in 48 kHz mono samples (480 = 10 ms).
#[no_mangle]
pub extern "C" fn rnnoise_get_frame_size() -> usize {
    DenoiseState::FRAME_SIZE
}

/// Allocates and initializes a new RNNoise denoiser state with the built-in default model.
#[no_mangle]
pub extern "C" fn rnnoise_create(_model: usize) -> *mut DenoiseState<'static> {
    Box::into_raw(DenoiseState::new())
}

/// Resets an existing RNNoise denoiser state in-place, clearing ALL internal GRU/overlap-add history
/// without reallocating the WebAudio graph or output MediaStreamTrack (A87-01).
///
/// # Safety
/// `state` must be null or a valid pointer previously returned by `rnnoise_create` and not yet destroyed.
#[no_mangle]
pub unsafe extern "C" fn rnnoise_reset(state: *mut DenoiseState<'static>) {
    if !state.is_null() {
        let fresh = DenoiseState::new();
        unsafe {
            *state = *fresh;
        }
    }
}

/// Destroys a previously created RNNoise denoiser state.
///
/// # Safety
/// `state` must be null or a pointer previously returned by `rnnoise_create` and not yet destroyed.
#[no_mangle]
pub unsafe extern "C" fn rnnoise_destroy(state: *mut DenoiseState<'static>) {
    if !state.is_null() {
        drop(unsafe { Box::from_raw(state) });
    }
}

/// Denoises a single 480-sample 48 kHz float32 frame scaled to [-32768.0, 32767.0] and returns VAD probability.
///
/// # Safety
/// `state` must be valid; `out_ptr` and `in_ptr` must each point to at least `DenoiseState::FRAME_SIZE` `f32` values.
#[no_mangle]
pub unsafe extern "C" fn rnnoise_process_frame(
    state: *mut DenoiseState<'static>,
    out_ptr: *mut f32,
    in_ptr: *const f32,
) -> f32 {
    if state.is_null() || out_ptr.is_null() || in_ptr.is_null() {
        return 0.0;
    }
    let st = unsafe { &mut *state };
    let input = unsafe { core::slice::from_raw_parts(in_ptr, DenoiseState::FRAME_SIZE) };
    let output = unsafe { core::slice::from_raw_parts_mut(out_ptr, DenoiseState::FRAME_SIZE) };
    st.process_frame(output, input)
}

/// Allocates a 16-byte aligned zeroed buffer inside linear memory for FFI/WASM callers.
#[no_mangle]
pub extern "C" fn rnnoise_alloc(bytes: usize) -> *mut u8 {
    let payload = bytes.max(1);
    let Some(total) = payload.checked_add(HEADER_SIZE) else {
        return ptr::null_mut();
    };
    let Ok(layout) = Layout::from_size_align(total, ALIGN) else {
        return ptr::null_mut();
    };
    let raw = unsafe { alloc_zeroed(layout) };
    if raw.is_null() {
        return ptr::null_mut();
    }
    let hdr = total.to_ne_bytes();
    unsafe {
        ptr::copy_nonoverlapping(hdr.as_ptr(), raw, hdr.len());
        raw.add(HEADER_SIZE)
    }
}

/// Frees a buffer previously allocated by `rnnoise_alloc`.
///
/// # Safety
/// `ptr` must be null or a pointer previously returned by `rnnoise_alloc` and not yet freed.
#[no_mangle]
pub unsafe extern "C" fn rnnoise_free(ptr: *mut u8) {
    if ptr.is_null() {
        return;
    }
    let raw = unsafe { ptr.sub(HEADER_SIZE) };
    let mut hdr = [0u8; core::mem::size_of::<usize>()];
    unsafe {
        ptr::copy_nonoverlapping(raw, hdr.as_mut_ptr(), hdr.len());
    }
    let total = usize::from_ne_bytes(hdr);
    if let Ok(layout) = Layout::from_size_align(total, ALIGN) {
        unsafe { dealloc(raw, layout) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_size_is_480_and_ffi_roundtrips_cleanly() {
        assert_eq!(rnnoise_get_frame_size(), 480);

        let raw_buf = rnnoise_alloc(480 * 4);
        assert!(!raw_buf.is_null());
        assert_eq!((raw_buf as usize) % 16, 0);
        unsafe { rnnoise_free(raw_buf) };

        let state = rnnoise_create(0);
        assert!(!state.is_null());

        let mut in_arr = [0.0f32; 480];
        let mut out_arr = [0.0f32; 480];
        let mut seed: u32 = 0x1234_5678;
        let mut lp: f32 = 0.0;
        let mut in_energy = 0.0f64;
        let mut out_energy = 0.0f64;

        for frame_idx in 0..120 {
            for sample in &mut in_arr {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let unit = ((seed >> 8) as f32 / ((1u32 << 24) as f32)) * 2.0 - 1.0;
                lp = lp * 0.85 + unit * 0.15;
                *sample = lp * 6000.0;
            }
            let _vad =
                unsafe { rnnoise_process_frame(state, out_arr.as_mut_ptr(), in_arr.as_ptr()) };
            if frame_idx >= 60 {
                for (&inp, &outp) in in_arr.iter().zip(out_arr.iter()) {
                    assert!(outp.is_finite(), "RNNoise output must be finite");
                    in_energy += f64::from(inp) * f64::from(inp);
                    out_energy += f64::from(outp) * f64::from(outp);
                }
            }
        }

        let attenuation_db = 10.0 * (in_energy / out_energy.max(1e-9)).log10();
        assert!(
            attenuation_db > 6.0,
            "Expected >= 6 dB stationary noise suppression, got {attenuation_db:.2} dB"
        );

        unsafe {
            rnnoise_destroy(state);
        }
    }

    #[test]
    fn rnnoise_reset_eliminates_prior_voiced_residual_after_mute() {
        let state = rnnoise_create(0);
        assert!(!state.is_null());

        let mut in_arr = [0.0f32; 480];
        let mut out_arr = [0.0f32; 480];

        // Feed 1.0s of voiced-like multi-harmonic signal
        for frame_idx in 0..100 {
            for (i, sample) in in_arr.iter_mut().enumerate() {
                let t = ((frame_idx * 480 + i) as f32) / 48_000.0;
                let s = (2.0 * core::f32::consts::PI * 180.0 * t).sin() * 0.5
                    + (2.0 * core::f32::consts::PI * 360.0 * t).sin() * 0.3
                    + (2.0 * core::f32::consts::PI * 720.0 * t).sin() * 0.15;
                *sample = s * 12_000.0;
            }
            let _ = unsafe { rnnoise_process_frame(state, out_arr.as_mut_ptr(), in_arr.as_ptr()) };
        }

        // Mute/reset clears internal GRU + overlap-add state completely
        unsafe { rnnoise_reset(state) };

        // Feed 100 ms of strict silence -> output MUST be strictly 0.0 on every sample!
        in_arr.fill(0.0);
        let mut max_abs = 0.0f32;
        for _ in 0..10 {
            let _ = unsafe { rnnoise_process_frame(state, out_arr.as_mut_ptr(), in_arr.as_ptr()) };
            for &v in &out_arr {
                assert!(v.is_finite());
                if v.abs() > max_abs {
                    max_abs = v.abs();
                }
            }
        }
        assert_eq!(
            max_abs, 0.0,
            "Expected strictly 0.0 output after rnnoise_reset + silence, got peak {max_abs}"
        );

        unsafe {
            rnnoise_destroy(state);
        }
    }
}
