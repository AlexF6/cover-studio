#[cfg(target_os = "windows")]
use std::ffi::OsString;
#[cfg(target_os = "windows")]
use std::os::windows::ffi::{OsStrExt, OsStringExt};
#[cfg(target_os = "windows")]
use std::path::Path;

use crate::probe::{
    build_driver_candidates_from_registry, estimate_latency, AsioRegistryEntry, AudioDriverInfo,
    DriverKind, ExclusivityDiagnostic,
};

#[cfg(target_os = "windows")]
type HKEY = isize;
#[cfg(target_os = "windows")]
const HKEY_LOCAL_MACHINE: HKEY = -2147483646; // 0x80000002
#[cfg(target_os = "windows")]
const HKEY_CLASSES_ROOT: HKEY = -2147483648; // 0x80000000
#[cfg(target_os = "windows")]
const KEY_READ: u32 = 0x20019;
#[cfg(target_os = "windows")]
const ERROR_SUCCESS: i32 = 0;
#[cfg(target_os = "windows")]
const ERROR_NO_MORE_ITEMS: i32 = 259;
#[cfg(target_os = "windows")]
const REG_SZ: u32 = 1;
#[cfg(target_os = "windows")]
const REG_EXPAND_SZ: u32 = 2;

#[cfg(target_os = "windows")]
#[link(name = "advapi32")]
extern "system" {
    fn RegOpenKeyExW(
        hKey: HKEY,
        lpSubKey: *const u16,
        ulOptions: u32,
        samDesired: u32,
        phkResult: *mut HKEY,
    ) -> i32;
    fn RegEnumKeyExW(
        hKey: HKEY,
        dwIndex: u32,
        lpName: *mut u16,
        lpcchName: *mut u32,
        lpReserved: *mut u32,
        lpClass: *mut u16,
        lpcchClass: *mut u32,
        lpftLastWriteTime: *mut u8,
    ) -> i32;
    fn RegQueryValueExW(
        hKey: HKEY,
        lpValueName: *const u16,
        lpReserved: *mut u32,
        lpType: *mut u32,
        lpData: *mut u8,
        lpcbData: *mut u32,
    ) -> i32;
    fn RegCloseKey(hKey: HKEY) -> i32;
}

#[cfg(target_os = "windows")]
fn to_wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(target_os = "windows")]
fn query_reg_string(hkey: HKEY, value_name: Option<&str>) -> Option<String> {
    let name_wide = value_name.map(to_wide);
    let name_ptr = name_wide
        .as_ref()
        .map_or(std::ptr::null(), |v| v.as_ptr());

    let mut reg_type: u32 = 0;
    let mut byte_len: u32 = 0;
    let status = unsafe {
        RegQueryValueExW(
            hkey,
            name_ptr,
            std::ptr::null_mut(),
            &mut reg_type,
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    if status != ERROR_SUCCESS || byte_len == 0 {
        return None;
    }
    if reg_type != REG_SZ && reg_type != REG_EXPAND_SZ {
        return None;
    }

    let mut buf = vec![0u16; (byte_len as usize + 1) / 2];
    let status = unsafe {
        RegQueryValueExW(
            hkey,
            name_ptr,
            std::ptr::null_mut(),
            &mut reg_type,
            buf.as_mut_ptr() as *mut u8,
            &mut byte_len,
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }

    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(OsString::from_wide(&buf[..end]).to_string_lossy().into_owned())
}

#[cfg(target_os = "windows")]
fn resolve_clsid_dll(clsid: &str) -> Option<String> {
    let subkey = format!("CLSID\\{}\\InprocServer32", clsid.trim());
    let subkey_w = to_wide(&subkey);
    let mut key: HKEY = 0;
    let status = unsafe { RegOpenKeyExW(HKEY_CLASSES_ROOT, subkey_w.as_ptr(), 0, KEY_READ, &mut key) };
    if status != ERROR_SUCCESS {
        return None;
    }
    let dll = query_reg_string(key, None);
    unsafe {
        RegCloseKey(key);
    }
    dll
}

#[cfg(target_os = "windows")]
pub fn read_windows_asio_registry() -> Vec<AsioRegistryEntry> {
    let mut entries = Vec::new();
    let subkeys = ["SOFTWARE\\ASIO", "SOFTWARE\\WOW6432Node\\ASIO"];

    for root_path in subkeys {
        let root_w = to_wide(root_path);
        let mut asio_root: HKEY = 0;
        let status = unsafe {
            RegOpenKeyExW(HKEY_LOCAL_MACHINE, root_w.as_ptr(), 0, KEY_READ, &mut asio_root)
        };
        if status != ERROR_SUCCESS {
            continue;
        }

        let mut index = 0u32;
        loop {
            let mut name_buf = [0u16; 256];
            let mut name_len = name_buf.len() as u32;
            let enum_status = unsafe {
                RegEnumKeyExW(
                    asio_root,
                    index,
                    name_buf.as_mut_ptr(),
                    &mut name_len,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            index += 1;

            if enum_status == ERROR_NO_MORE_ITEMS {
                break;
            }
            if enum_status != ERROR_SUCCESS {
                continue;
            }

            let key_name = OsString::from_wide(&name_buf[..name_len as usize])
                .to_string_lossy()
                .into_owned();

            // Evitar duplicar entradas si WOW6432Node refleja la misma clave
            if entries.iter().any(|e: &AsioRegistryEntry| e.key_name == key_name) {
                continue;
            }

            let driver_subkey_w = to_wide(&format!("{}\\{}", root_path, key_name));
            let mut driver_key: HKEY = 0;
            if unsafe {
                RegOpenKeyExW(
                    HKEY_LOCAL_MACHINE,
                    driver_subkey_w.as_ptr(),
                    0,
                    KEY_READ,
                    &mut driver_key,
                )
            } != ERROR_SUCCESS
            {
                continue;
            }

            let clsid = query_reg_string(driver_key, Some("CLSID")).unwrap_or_default();
            let description = query_reg_string(driver_key, Some("Description"))
                .unwrap_or_else(|| key_name.clone());
            unsafe {
                RegCloseKey(driver_key);
            }

            let dll_path = if clsid.is_empty() {
                None
            } else {
                resolve_clsid_dll(&clsid)
            };
            let dll_exists = dll_path
                .as_ref()
                .map(|p| Path::new(p).exists())
                .unwrap_or(false);

            entries.push(AsioRegistryEntry {
                key_name,
                clsid,
                description,
                dll_path,
                dll_exists,
            });
        }

        unsafe {
            RegCloseKey(asio_root);
        }
    }

    entries
}

/// Sondeo completo en Windows: drivers ASIO (`ASIO4ALL` / `4SIO`) + respaldo WASAPI.
#[cfg(target_os = "windows")]
pub fn probe_windows_drivers() -> Vec<AudioDriverInfo> {
    let reg_entries = read_windows_asio_registry();
    let mut drivers = build_driver_candidates_from_registry(&reg_entries);

    drivers.push(AudioDriverInfo {
        id: String::from("wasapi:exclusive"),
        display_name: String::from("Windows WASAPI (Modo Exclusivo)"),
        matched_4sio_alias: false,
        kind: DriverKind::WasapiExclusive,
        priority: 60,
        available: true,
        supports_control_panel: false,
        supported_sample_rates: vec![44100, 48000],
        supported_buffer_sizes: vec![256, 512, 1024],
        active_sample_rate: 48000,
        active_buffer_size: 256,
        channels: Vec::new(),
        diagnostic: ExclusivityDiagnostic {
            has_conflict: false,
            blocked_pins: Vec::new(),
            summary: String::from("Respaldo Windows WASAPI Exclusivo disponible."),
            suggested_action: String::new(),
        },
        latency: estimate_latency(48000, 256, 256, 0),
    });

    drivers.push(AudioDriverInfo {
        id: String::from("wasapi:shared"),
        display_name: String::from("Windows WASAPI (Modo Compartido)"),
        matched_4sio_alias: false,
        kind: DriverKind::WasapiShared,
        priority: 40,
        available: true,
        supports_control_panel: false,
        supported_sample_rates: vec![44100, 48000],
        supported_buffer_sizes: vec![512, 1024],
        active_sample_rate: 48000,
        active_buffer_size: 512,
        channels: Vec::new(),
        diagnostic: ExclusivityDiagnostic {
            has_conflict: false,
            blocked_pins: Vec::new(),
            summary: String::from(
                "Modo compartido seguro (no bloquea YouTube/navegador, mayor latencia).",
            ),
            suggested_action: String::new(),
        },
        latency: estimate_latency(48000, 512, 512, 0),
    });

    drivers
}

#[cfg(not(target_os = "windows"))]
pub fn probe_windows_drivers() -> Vec<AudioDriverInfo> {
    let _ = (
        build_driver_candidates_from_registry,
        estimate_latency,
        std::mem::size_of::<AsioRegistryEntry>(),
        DriverKind::Asio4All,
        ExclusivityDiagnostic {
            has_conflict: false,
            blocked_pins: Vec::new(),
            summary: String::new(),
            suggested_action: String::new(),
        },
    );
    Vec::new()
}
