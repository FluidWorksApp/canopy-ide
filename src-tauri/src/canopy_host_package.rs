//! The canopy-host package this app carries (scripts/prepare-canopy-host.mjs
//! packs it at the app's version). The webview reads it in chunks to upload it
//! to one of your own machines whose host is older; the machine installs it
//! (packages/remote-host/host-self-update.mjs).
use base64::Engine;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use tauri::Manager;

/// Chunks match the host's upload limit (file-upload.mjs UPLOAD_CHUNK_BYTES).
const MAX_CHUNK: u32 = 256 * 1024;

#[derive(serde::Serialize, serde::Deserialize, Debug, PartialEq)]
pub struct HostPackage {
    version: String,
    size: u64,
    sha256: String,
}

fn package_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) {
        return Ok(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("canopy-host"));
    }
    Ok(app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("canopy-host"))
}

/// The manifest, when it describes the package beside it. A build without
/// the package (a dev checkout that never ran the hook) has none.
fn read_package(dir: &std::path::Path) -> Option<HostPackage> {
    let text = std::fs::read_to_string(dir.join("canopy-host.json")).ok()?;
    let package: HostPackage = serde_json::from_str(&text).ok()?;
    let size = std::fs::metadata(dir.join("canopy-host.tgz")).ok()?.len();
    let valid = size == package.size
        && package.sha256.len() == 64
        && package.sha256.bytes().all(|b| b.is_ascii_hexdigit())
        && !package.version.is_empty();
    valid.then_some(package)
}

#[tauri::command]
pub fn canopy_host_package(app: tauri::AppHandle) -> Result<Option<HostPackage>, String> {
    Ok(read_package(&package_dir(&app)?))
}

#[tauri::command]
pub fn canopy_host_package_read(
    app: tauri::AppHandle,
    offset: u64,
    length: u32,
) -> Result<String, String> {
    let mut file = std::fs::File::open(package_dir(&app)?.join("canopy-host.tgz"))
        .map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let mut buffer = Vec::with_capacity(length.min(MAX_CHUNK) as usize);
    file.take(u64::from(length.min(MAX_CHUNK)))
        .read_to_end(&mut buffer)
        .map_err(|e| e.to_string())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(buffer))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_a_manifest_that_matches_its_package() {
        let dir = std::env::temp_dir().join(format!("canopy-host-package-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(read_package(&dir), None);
        std::fs::write(dir.join("canopy-host.tgz"), b"12345").unwrap();
        let sha = "a".repeat(64);
        std::fs::write(
            dir.join("canopy-host.json"),
            format!(r#"{{"version":"0.5.24","size":5,"sha256":"{sha}"}}"#),
        )
        .unwrap();
        assert_eq!(
            read_package(&dir),
            Some(HostPackage {
                version: "0.5.24".into(),
                size: 5,
                sha256: sha.clone()
            })
        );
        std::fs::write(
            dir.join("canopy-host.json"),
            format!(r#"{{"version":"0.5.24","size":6,"sha256":"{sha}"}}"#),
        )
        .unwrap();
        assert_eq!(read_package(&dir), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
