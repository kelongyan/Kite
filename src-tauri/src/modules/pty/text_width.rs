//! Windows text-width selection for the backend chosen by portable-pty 0.9.

use std::ffi::OsString;
use std::mem::size_of;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use std::sync::OnceLock;
use windows_sys::core::{s, w};
use windows_sys::Win32::Foundation::{FreeLibrary, HMODULE};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VFT_APP, VFT_DLL,
    VS_FFI_SIGNATURE, VS_FIXEDFILEINFO,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleFileNameW, GetModuleHandleExW, GetProcAddress,
};

/// Call under the ConPTY lifecycle lock immediately after openpty succeeds.
/// The measured pair is Microsoft conpty.dll and OpenConsole.exe 1.25.2611.9001.
pub(super) fn profile() -> &'static str {
    // portable-pty keeps its selected library for the life of the process. The
    // adjacent executable can be replaced between sessions, so recheck it.
    static HOST: OnceLock<Option<PathBuf>> = OnceLock::new();
    let openconsole = HOST
        .get_or_init(|| {
            let mut module = null_mut();
            // Acquire a reference only if this process already loaded conpty.dll.
            if unsafe { GetModuleHandleExW(0, w!("conpty.dll"), &mut module) } == 0 {
                return None;
            }
            let host = conpty_path(module).and_then(|dll| {
                verified_file(&dll, VFT_DLL).then(|| dll.with_file_name("OpenConsole.exe"))
            });
            unsafe { FreeLibrary(module) };
            host
        })
        .as_deref()
        .is_some_and(|host| verified_file(host, VFT_APP));
    if openconsole {
        "openconsole-console"
    } else {
        "conpty-console"
    }
}

fn conpty_path(module: HMODULE) -> Option<PathBuf> {
    // Mirror the three mandatory symbols in portable-pty's win/psuedocon.rs.
    let exports = [
        s!("CreatePseudoConsole"),
        s!("ResizePseudoConsole"),
        s!("ClosePseudoConsole"),
    ];
    if !exports
        .into_iter()
        .all(|name| unsafe { GetProcAddress(module, name).is_some() })
    {
        return None;
    }
    let mut path = vec![0u16; 32_768]; // Maximum extended-length Windows path, including NUL.
    let len = unsafe { GetModuleFileNameW(module, path.as_mut_ptr(), path.len() as u32) } as usize;
    (len > 0 && len < path.len()).then(|| PathBuf::from(OsString::from_wide(&path[..len])))
}

fn verified_file(path: &Path, kind: i32) -> bool {
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let len = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), null_mut()) };
    if len == 0 {
        return false;
    }
    let mut buffer = vec![0u32; (len as usize).div_ceil(size_of::<u32>())];
    if unsafe { GetFileVersionInfoW(path.as_ptr(), 0, len, buffer.as_mut_ptr().cast()) } == 0 {
        return false;
    }
    let mut root = null_mut();
    let mut bytes = 0;
    if unsafe { VerQueryValueW(buffer.as_ptr().cast(), w!("\\"), &mut root, &mut bytes) } == 0
        || root.is_null()
        || (bytes as usize) < size_of::<VS_FIXEDFILEINFO>()
    {
        return false;
    }
    // VerQueryValue's root points into the live version-info buffer.
    let info = unsafe { root.cast::<VS_FIXEDFILEINFO>().read_unaligned() };
    verified_build(&info, kind)
}

fn verified_build(info: &VS_FIXEDFILEINFO, kind: i32) -> bool {
    info.dwSignature == VS_FFI_SIGNATURE as u32
        && info.dwFileType == kind as u32
        && info.dwFileVersionMS == (1 << 16 | 25)
        && info.dwFileVersionLS == (2611 << 16 | 9001)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;

    #[test]
    fn requires_exact_numeric_file_version_and_kind() {
        for kind in [VFT_DLL, VFT_APP] {
            let info = VS_FIXEDFILEINFO {
                dwSignature: VS_FFI_SIGNATURE as u32,
                dwFileType: kind as u32,
                dwFileVersionMS: 0x0001_0019,
                dwFileVersionLS: 0x0a33_2329,
                ..Default::default()
            };
            assert!(verified_build(&info, kind));
            for other in [
                VS_FIXEDFILEINFO {
                    dwFileVersionMS: info.dwFileVersionMS + 1,
                    ..info
                },
                VS_FIXEDFILEINFO {
                    dwFileVersionLS: info.dwFileVersionLS - 1,
                    ..info
                },
                VS_FIXEDFILEINFO {
                    dwFileVersionLS: info.dwFileVersionLS + 1,
                    ..info
                },
                VS_FIXEDFILEINFO {
                    dwFileType: 0,
                    ..info
                },
                VS_FIXEDFILEINFO {
                    dwSignature: 0,
                    ..info
                },
            ] {
                assert!(!verified_build(&other, kind));
            }
        }
    }

    #[test]
    fn missing_exports_or_host_are_ineligible() {
        let ntdll = unsafe { GetModuleHandleW(w!("ntdll.dll")) };
        assert!(!ntdll.is_null());
        assert!(conpty_path(ntdll).is_none());
        let missing = std::env::current_exe().unwrap().join("OpenConsole.exe");
        assert!(!verified_file(&missing, VFT_APP));
    }

    // Run each ignored case in its own test process. Let portable-pty choose
    // its backend normally. Only the positive case needs the measured pair on PATH.
    fn after_openpty() -> &'static str {
        let _pair = portable_pty::native_pty_system()
            .openpty(Default::default())
            .unwrap();
        profile()
    }

    #[test]
    #[ignore = "requires the system ConPTY or an unverified pair"]
    fn scalar_after_openpty() {
        assert_eq!(after_openpty(), "conpty-console");
    }

    #[test]
    #[ignore = "requires Microsoft's measured 1.25.2611.9001 pair"]
    fn graphemes_after_openpty() {
        assert_eq!(after_openpty(), "openconsole-console");
    }
}
