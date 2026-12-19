//! In-app updates: query Gitee and GitHub Releases, select the newest stable
//! Windows installer, download it through the Rust network stack, verify its
//! SHA256, and launch the NSIS installer.

use semver::Version;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

// Gitee lists releases oldest-first by default, so the newest ones would fall
// off a later page once the repo has enough releases. Ask for the newest page.
const GITEE_RELEASES_API: &str =
    "https://gitee.com/api/v5/repos/yankelong/Kite/releases?per_page=100&direction=desc";
const GITEE_RELEASES_BASE: &str = "https://gitee.com/yankelong/Kite/releases/tag";
const GITHUB_RELEASES_API: &str = "https://api.github.com/repos/kelongyan/Kite/releases/latest";
const GITHUB_RELEASES_BASE: &str = "https://github.com/kelongyan/Kite/releases/tag";
const UPDATE_USER_AGENT: &str = "Kite-Terminal-Updater";
const META_TIMEOUT_SECS: u64 = 10;
const CONNECT_TIMEOUT_SECS: u64 = 10;
const READ_TIMEOUT_SECS: u64 = 30;
const MAX_METADATA_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CHECKSUM_BYTES: u64 = 1024 * 1024;
const UPDATE_DIR_NAME: &str = "kite-updates";

#[derive(Clone, Debug)]
struct ReleaseAsset {
    name: String,
    url: String,
    digest: Option<String>,
}

#[derive(Clone, Debug)]
struct ReleaseHit {
    tag: String,
    notes: Option<String>,
    page: String,
    source: &'static str,
    assets: Vec<ReleaseAsset>,
}

impl ReleaseHit {
    fn version(&self) -> Option<Version> {
        parse_version(&self.tag)
    }

    fn installer(&self) -> Option<&ReleaseAsset> {
        self.assets.iter().find(|asset| {
            let name = asset.name.to_ascii_lowercase();
            name.ends_with("_x64-setup.exe")
        })
    }

    fn checksum_url(&self) -> Option<&str> {
        let installer = self.installer()?;
        let sidecar = format!("{}.sha256", installer.name);
        self.assets
            .iter()
            .find(|asset| asset.name == sidecar)
            .map(|asset| asset.url.as_str())
    }

    fn digest(&self) -> Option<String> {
        let installer = self.installer()?;
        installer.digest.as_deref().and_then(normalize_sha256)
    }

    fn has_complete_asset(&self) -> bool {
        self.installer().is_some() && (self.checksum_url().is_some() || self.digest().is_some())
    }

    fn source_priority(&self) -> u8 {
        if self.source == "gitee" {
            0
        } else {
            1
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct UpdateCheck {
    pub latest: Option<String>,
    pub notes: Option<String>,
    pub download_url: Option<String>,
    pub sha256: Option<String>,
    pub release_page: String,
    pub source: &'static str,
}

#[derive(Debug)]
struct SelectedRelease {
    latest: Option<String>,
    notes: Option<String>,
    download_url: Option<String>,
    sha256: Option<String>,
    checksum_url: Option<String>,
    release_page: String,
    source: &'static str,
}

fn parse_version(value: &str) -> Option<Version> {
    let value = value.trim();
    if let Some(tag) = value.strip_prefix(['v', 'V']) {
        return Version::parse(tag).ok();
    }
    // Keep the legacy major.minor shorthand for unprefixed versions.
    if value.matches('.').count() == 1 && value.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return Version::parse(&format!("{value}.0")).ok();
    }
    Version::parse(value).ok()
}

fn is_newer_version(remote: &str, local: &str) -> bool {
    parse_version(remote)
        .zip(parse_version(local))
        .is_some_and(|(remote, local)| remote.cmp_precedence(&local).is_gt())
}

fn choose_newest(hits: Vec<ReleaseHit>) -> Option<ReleaseHit> {
    hits.into_iter()
        .filter(|hit| hit.tag.starts_with(['v', 'V']))
        .filter_map(|hit| {
            let version = hit.version()?;
            Some((hit, version))
        })
        .max_by(|(a, a_version), (b, b_version)| {
            a_version
                .cmp_precedence(b_version)
                .then_with(|| a.has_complete_asset().cmp(&b.has_complete_asset()))
                .then_with(|| b.source_priority().cmp(&a.source_priority()))
        })
        .map(|(hit, _)| hit)
}

fn select_update(
    gitee: Result<Vec<ReleaseHit>, String>,
    github: Result<Vec<ReleaseHit>, String>,
    local: &str,
) -> Result<SelectedRelease, String> {
    let mut hits = Vec::new();
    let mut errors = Vec::new();
    for source in [gitee, github] {
        match source {
            Ok(mut releases) => hits.append(&mut releases),
            Err(error) => errors.push(error),
        }
    }
    let Some(best) = choose_newest(hits) else {
        return Err(if errors.is_empty() {
            "No release sources returned a version tag".to_string()
        } else {
            errors.join("; ")
        });
    };
    let latest = is_newer_version(&best.tag, local).then(|| best.tag.clone());
    Ok(SelectedRelease {
        latest,
        notes: best.notes.clone(),
        download_url: best.installer().map(|asset| asset.url.clone()),
        sha256: best.digest(),
        checksum_url: best.checksum_url().map(str::to_string),
        release_page: best.page,
        source: best.source,
    })
}

fn normalize_sha256(value: &str) -> Option<String> {
    let value = value.trim();
    if value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Some(value.to_ascii_lowercase())
    } else {
        None
    }
}

fn checksum_from_text(text: &str) -> Option<String> {
    text.split_whitespace().find_map(normalize_sha256)
}

fn update_agent(global_timeout: Option<Duration>) -> ureq::Agent {
    let mut builder = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(CONNECT_TIMEOUT_SECS)))
        .timeout_recv_response(Some(Duration::from_secs(READ_TIMEOUT_SECS)))
        .timeout_per_read(Some(Duration::from_secs(READ_TIMEOUT_SECS)))
        .proxy(ureq::Proxy::try_from_env());
    if let Some(timeout) = global_timeout {
        builder = builder.timeout_global(Some(timeout));
    }
    builder.build().into()
}

fn request_json(
    agent: &ureq::Agent,
    url: &str,
    accept: &str,
    source_name: &str,
) -> Result<Value, String> {
    let mut response = agent
        .get(url)
        .header("Accept", accept)
        .header("User-Agent", UPDATE_USER_AGENT)
        .call()
        .map_err(|error| {
            if matches!(
                error,
                ureq::Error::StatusCode(404) | ureq::Error::StatusCode(403)
            ) {
                format!("{source_name} unavailable (rate limited or no releases)")
            } else {
                format!("{source_name} network error: {error}")
            }
        })?;
    let body = response
        .body_mut()
        .with_config()
        .limit(MAX_METADATA_BYTES)
        .read_to_string()
        .map_err(|error| format!("{source_name} read error: {error}"))?;
    serde_json::from_str(&body).map_err(|error| format!("{source_name} JSON error: {error}"))
}

fn fetch_text(agent: &ureq::Agent, url: &str) -> Result<String, String> {
    if !url.starts_with("https://") {
        return Err("checksum URL must use HTTPS".to_string());
    }
    let mut response = agent
        .get(url)
        .header("User-Agent", UPDATE_USER_AGENT)
        .call()
        .map_err(|error| format!("checksum network error: {error}"))?;
    response
        .body_mut()
        .with_config()
        .limit(MAX_CHECKSUM_BYTES)
        .read_to_string()
        .map_err(|error| format!("checksum read error: {error}"))
}

fn parse_assets(value: &Value) -> Vec<ReleaseAsset> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|asset| {
            let name = asset.get("name").and_then(Value::as_str)?;
            let url = asset.get("browser_download_url").and_then(Value::as_str)?;
            let digest = asset
                .get("digest")
                .and_then(Value::as_str)
                .map(|digest| digest.strip_prefix("sha256:").unwrap_or(digest));
            Some(ReleaseAsset {
                name: name.to_string(),
                url: url.to_string(),
                digest: digest.map(str::to_string),
            })
        })
        .collect()
}

fn parse_gitee_releases(value: &Value) -> Result<Vec<ReleaseHit>, String> {
    let releases = value
        .as_array()
        .ok_or_else(|| "Gitee release response was not a list".to_string())?;
    Ok(releases
        .iter()
        .filter(|release| release.get("prerelease").and_then(Value::as_bool) != Some(true))
        .filter_map(|release| {
            let tag = release.get("tag_name").and_then(Value::as_str)?;
            Some(ReleaseHit {
                tag: tag.to_string(),
                notes: release
                    .get("body")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                page: format!("{GITEE_RELEASES_BASE}/{tag}"),
                source: "gitee",
                assets: release.get("assets").map(parse_assets).unwrap_or_default(),
            })
        })
        .collect())
}

fn parse_github_release(value: &Value) -> Result<Vec<ReleaseHit>, String> {
    if value.get("prerelease").and_then(Value::as_bool) == Some(true) {
        return Ok(Vec::new());
    }
    let tag = value
        .get("tag_name")
        .and_then(Value::as_str)
        .ok_or_else(|| "GitHub release response without tag_name".to_string())?;
    Ok(vec![ReleaseHit {
        tag: tag.to_string(),
        notes: value
            .get("body")
            .and_then(Value::as_str)
            .map(str::to_string),
        page: format!("{GITHUB_RELEASES_BASE}/{tag}"),
        source: "github",
        assets: value.get("assets").map(parse_assets).unwrap_or_default(),
    }])
}

fn fetch_gitee_releases(agent: &ureq::Agent) -> Result<Vec<ReleaseHit>, String> {
    let value = request_json(agent, GITEE_RELEASES_API, "application/json", "Gitee")?;
    parse_gitee_releases(&value)
}

fn fetch_github_release(agent: &ureq::Agent) -> Result<Vec<ReleaseHit>, String> {
    let value = request_json(
        agent,
        GITHUB_RELEASES_API,
        "application/vnd.github+json",
        "GitHub",
    )?;
    parse_github_release(&value)
}

fn resolve_checksum(agent: &ureq::Agent, selected: &SelectedRelease) -> Option<String> {
    selected.sha256.clone().or_else(|| {
        let url = selected.checksum_url.as_deref()?;
        fetch_text(agent, url)
            .ok()
            .and_then(|text| checksum_from_text(&text))
    })
}

#[tauri::command]
pub async fn check_for_update() -> Result<UpdateCheck, String> {
    tauri::async_runtime::spawn_blocking(|| {
        // Honor HTTP(S)_PROXY/ALL_PROXY when set. Gitee is the primary source,
        // but proxy support keeps the GitHub fallback usable on some networks.
        let agent = update_agent(Some(Duration::from_secs(META_TIMEOUT_SECS)));
        let selected = select_update(
            fetch_gitee_releases(&agent),
            fetch_github_release(&agent),
            env!("CARGO_PKG_VERSION"),
        )?;
        let sha256 = selected
            .latest
            .as_ref()
            .and_then(|_| resolve_checksum(&agent, &selected));
        let download_url = sha256.as_ref().and_then(|_| selected.download_url.clone());
        Ok(UpdateCheck {
            latest: selected.latest,
            notes: selected.notes,
            download_url,
            sha256,
            release_page: selected.release_page,
            source: selected.source,
        })
    })
    .await
    .map_err(|error| format!("join error: {error}"))?
}

#[derive(Default)]
struct ActiveDownload {
    request_id: u32,
    cancel: Arc<AtomicBool>,
}

#[derive(Clone, Default)]
pub struct UpdateDownloadState {
    active: Arc<Mutex<Option<ActiveDownload>>>,
}

impl UpdateDownloadState {
    fn begin(&self, request_id: u32) -> Result<Arc<AtomicBool>, String> {
        let mut active = self.active.lock().map_err(|error| error.to_string())?;
        if active.is_some() {
            return Err("已有更新下载正在进行".to_string());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *active = Some(ActiveDownload {
            request_id,
            cancel: Arc::clone(&cancel),
        });
        Ok(cancel)
    }

    fn cancel(&self, request_id: u32) -> Result<(), String> {
        let active = self.active.lock().map_err(|error| error.to_string())?;
        if let Some(download) = active
            .as_ref()
            .filter(|download| download.request_id == request_id)
        {
            download.cancel.store(true, Ordering::Relaxed);
        }
        Ok(())
    }

    fn finish(&self, request_id: u32) -> Result<(), String> {
        let mut active = self.active.lock().map_err(|error| error.to_string())?;
        if active
            .as_ref()
            .is_some_and(|download| download.request_id == request_id)
        {
            *active = None;
        }
        Ok(())
    }
}

struct DownloadLease {
    state: UpdateDownloadState,
    request_id: u32,
}

impl Drop for DownloadLease {
    fn drop(&mut self) {
        let _ = self.state.finish(self.request_id);
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "phase",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DownloadEvent {
    Connecting,
    Downloading {
        downloaded_bytes: u64,
        total_bytes: u64,
        speed_bps: u64,
    },
    Verifying,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DownloadResult {
    Ready {
        installer_path: String,
        verified: bool,
    },
    Cancelled,
}

struct PartialInstaller {
    path: Option<PathBuf>,
}

impl PartialInstaller {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for PartialInstaller {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn update_dir() -> PathBuf {
    std::env::temp_dir().join(UPDATE_DIR_NAME)
}

fn is_allowed_download_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains('@') {
        return false;
    }
    let host = authority
        .strip_prefix('[')
        .and_then(|value| value.split(']').next())
        .or_else(|| authority.split(':').next())
        .unwrap_or_default();
    let path = rest.split(['?', '#']).next().unwrap_or_default();
    let allowed_host = ["gitee.com", "github.com", "objects.githubusercontent.com"]
        .iter()
        .any(|allowed| host.eq_ignore_ascii_case(allowed));
    allowed_host && path.to_ascii_lowercase().ends_with(".exe")
}

fn validate_download_url(url: &str) -> Result<(), String> {
    if !is_allowed_download_url(url) {
        return Err("更新下载地址不合法（仅支持受信任的 HTTPS 安装包）".to_string());
    }
    Ok(())
}

fn normalize_expected_sha(expected: Option<String>) -> Result<Option<String>, String> {
    let Some(expected) = expected else {
        return Ok(None);
    };
    normalize_sha256(&expected)
        .map(Some)
        .ok_or_else(|| "安装包校验值格式不合法".to_string())
}

fn has_pe_header(path: &Path) -> Result<bool, String> {
    let mut file = std::fs::File::open(path).map_err(|error| format!("读取安装包失败：{error}"))?;
    let mut header = [0_u8; 2];
    file.read_exact(&mut header)
        .map_err(|error| format!("读取安装包失败：{error}"))?;
    Ok(header == *b"MZ")
}

fn download_installer(
    agent: &ureq::Agent,
    url: &str,
    expected_sha256: Option<&str>,
    cancel: &AtomicBool,
    report: impl Fn(DownloadEvent),
) -> Result<DownloadResult, String> {
    if cancel.load(Ordering::Relaxed) {
        return Ok(DownloadResult::Cancelled);
    }

    let directory = update_dir();
    std::fs::create_dir_all(&directory).map_err(|error| format!("创建更新目录失败：{error}"))?;
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let partial_path = directory.join(format!("Kite-update-{unique}.part"));
    let final_path = directory.join(format!("Kite-update-{unique}.exe"));
    let file = std::fs::File::create(&partial_path)
        .map_err(|error| format!("创建更新文件失败：{error}"))?;
    let mut partial = PartialInstaller::new(partial_path);
    let mut file = file;

    let mut response = agent
        .get(url)
        .header("User-Agent", UPDATE_USER_AGENT)
        .header("Accept-Encoding", "identity")
        .call()
        .map_err(|error| format!("下载请求失败：{error}"))?;
    let total_bytes = response.body().content_length().unwrap_or(0);
    let mut reader = response.body_mut().as_reader();
    let mut hasher = expected_sha256.map(|_| Sha256::new());
    let mut downloaded_bytes = 0_u64;
    let started = Instant::now();
    let mut last_emit = started;
    let mut buffer = [0_u8; 64 * 1024];

    report(DownloadEvent::Downloading {
        downloaded_bytes: 0,
        total_bytes,
        speed_bps: 0,
    });

    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(DownloadResult::Cancelled);
        }
        let read = reader
            .read(&mut buffer)
            .map_err(|error| format!("读取更新文件失败：{error}"))?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])
            .map_err(|error| format!("写入更新文件失败：{error}"))?;
        if let Some(hasher) = &mut hasher {
            hasher.update(&buffer[..read]);
        }
        downloaded_bytes += read as u64;
        if last_emit.elapsed() >= Duration::from_millis(100) {
            last_emit = Instant::now();
            let elapsed_secs = started.elapsed().as_secs_f64();
            report(DownloadEvent::Downloading {
                downloaded_bytes,
                total_bytes,
                speed_bps: if elapsed_secs > 0.0 {
                    (downloaded_bytes as f64 / elapsed_secs) as u64
                } else {
                    0
                },
            });
        }
    }

    file.flush()
        .map_err(|error| format!("同步更新文件失败：{error}"))?;
    drop(file);
    report(DownloadEvent::Downloading {
        downloaded_bytes,
        total_bytes,
        speed_bps: if started.elapsed().as_secs_f64() > 0.0 {
            (downloaded_bytes as f64 / started.elapsed().as_secs_f64()) as u64
        } else {
            0
        },
    });

    let partial_path = partial
        .path
        .as_deref()
        .ok_or_else(|| "更新文件状态异常".to_string())?;
    if !has_pe_header(partial_path)? {
        return Err("下载内容不是有效的 Windows 安装包".to_string());
    }

    let mut verified = false;
    if let (Some(expected), Some(hasher)) = (expected_sha256, hasher) {
        report(DownloadEvent::Verifying);
        let actual = format!("{:x}", hasher.finalize());
        if actual != expected {
            return Err("安装包完整性校验失败（SHA256 不匹配）".to_string());
        }
        verified = true;
    }

    if cancel.load(Ordering::Relaxed) {
        return Ok(DownloadResult::Cancelled);
    }
    if final_path.exists() {
        std::fs::remove_file(&final_path).map_err(|error| format!("清理旧安装包失败：{error}"))?;
    }
    std::fs::rename(
        partial
            .path
            .as_deref()
            .ok_or_else(|| "更新文件状态异常".to_string())?,
        &final_path,
    )
    .map_err(|error| format!("保存安装包失败：{error}"))?;
    partial.disarm();
    Ok(DownloadResult::Ready {
        installer_path: final_path.to_string_lossy().into_owned(),
        verified,
    })
}

#[tauri::command]
pub fn cancel_update_download(
    request_id: u32,
    state: tauri::State<'_, UpdateDownloadState>,
) -> Result<(), String> {
    state.cancel(request_id)
}

#[tauri::command]
pub async fn download_update_file(
    request_id: u32,
    url: String,
    expected_sha256: Option<String>,
    on_progress: Channel<DownloadEvent>,
    state: tauri::State<'_, UpdateDownloadState>,
) -> Result<DownloadResult, String> {
    validate_download_url(&url)?;
    let expected_sha256 = normalize_expected_sha(expected_sha256)?;
    let cancel = state.begin(request_id)?;
    let lease = DownloadLease {
        state: state.inner().clone(),
        request_id,
    };
    let report = move |event| {
        let _ = on_progress.send(event);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _lease = lease;
        let agent = update_agent(None);
        download_installer(&agent, &url, expected_sha256.as_deref(), &cancel, report)
    })
    .await
    .map_err(|error| format!("join error: {error}"))?
}

fn validate_installer_path(raw: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(raw);
    if path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_none_or(|extension| !extension.eq_ignore_ascii_case("exe"))
    {
        return Err("安装包路径不合法".to_string());
    }
    let directory = update_dir()
        .canonicalize()
        .map_err(|error| format!("读取更新目录失败：{error}"))?;
    let path = path
        .canonicalize()
        .map_err(|error| format!("安装包文件不存在：{error}"))?;
    if !path.starts_with(&directory) {
        return Err("安装包路径不合法".to_string());
    }
    Ok(path)
}

#[cfg(target_os = "windows")]
fn spawn_installer_with_retry(path: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let waits = [0_u64, 500, 1_000, 1_500, 2_000];
    let mut last_error = None;
    for wait in waits {
        if wait > 0 {
            std::thread::sleep(Duration::from_millis(wait));
        }
        match std::process::Command::new(path)
            .creation_flags(0x0000_0008) // DETACHED_PROCESS
            .spawn()
        {
            Ok(_) => return Ok(()),
            Err(error) if error.raw_os_error() == Some(32) => {
                last_error = Some(error.to_string());
            }
            Err(error) => return Err(format!("启动安装程序失败：{error}")),
        }
    }
    Err(format!(
        "启动安装程序失败：{}（安装包可能被杀毒软件暂时锁定，请稍后重试）",
        last_error.unwrap_or_default()
    ))
}

#[tauri::command]
pub async fn launch_installer_and_exit(
    app: tauri::AppHandle,
    installer_path: String,
) -> Result<(), String> {
    let path = validate_installer_path(&installer_path)?;
    #[cfg(target_os = "windows")]
    tauri::async_runtime::spawn_blocking(move || spawn_installer_with_retry(&path))
        .await
        .map_err(|error| format!("join error: {error}"))??;

    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        return Err("应用内更新仅支持 Windows 安装包".to_string());
    }

    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        checksum_from_text, download_installer, is_allowed_download_url, is_newer_version,
        normalize_expected_sha, parse_gitee_releases, parse_version, select_update, DownloadResult,
        ReleaseAsset, ReleaseHit, UpdateDownloadState, GITEE_RELEASES_API,
    };
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;
    use std::time::Duration;

    fn asset(name: &str, url: &str) -> ReleaseAsset {
        ReleaseAsset {
            name: name.into(),
            url: url.into(),
            digest: None,
        }
    }

    fn hit(source: &'static str, tag: &str, complete: bool) -> ReleaseHit {
        let mut assets = vec![asset(
            "Kite_2.0.0_x64-setup.exe",
            "https://gitee.com/yankelong/Kite/releases/download/v2.0.0/Kite_2.0.0_x64-setup.exe",
        )];
        if complete {
            assets.push(asset(
                "Kite_2.0.0_x64-setup.exe.sha256",
                "https://gitee.com/yankelong/Kite/releases/download/v2.0.0/Kite_2.0.0_x64-setup.exe.sha256",
            ));
        }
        ReleaseHit {
            tag: tag.into(),
            notes: Some("notes".into()),
            page: format!("https://example.com/{tag}"),
            source,
            assets,
        }
    }

    #[test]
    fn compares_semver_segments() {
        assert!(is_newer_version("2.1.0", "2.0.0"));
        assert!(is_newer_version("v2.1.0", "2.0.0"));
        assert!(is_newer_version("2.0.10", "2.0.9"));
        assert!(!is_newer_version("2.0.0", "2.0.0"));
        assert!(!is_newer_version("1.9.9", "2.0.0"));
        assert!(is_newer_version("3.0", "2.9.9"));
        assert!(is_newer_version("2.0.0", "2.0.0-beta.1"));
        assert!(!is_newer_version("2.0.0-beta.1", "2.0.0"));
    }

    #[test]
    fn orders_prerelease_identifiers_before_comparing_later_numbers() {
        assert!(is_newer_version("2.1.0-rc.1", "2.1.0-beta.10"));
        assert!(is_newer_version("2.1.0-beta.10", "2.1.0-beta.2"));
        assert!(is_newer_version("2.1.0-beta.0", "2.1.0-beta"));
        assert!(is_newer_version("2.1.0-beta.a", "2.1.0-beta.9"));
        assert!(parse_version("v2.1.0").is_some());
    }

    #[test]
    fn chooses_newest_release_and_keeps_gitee_on_tie() {
        let best = select_update(
            Ok(vec![hit("gitee", "v2.0.0", true)]),
            Ok(vec![hit("github", "v2.1.0", false)]),
            "2.0.0",
        )
        .unwrap();
        assert_eq!(best.latest.as_deref(), Some("v2.1.0"));
        assert_eq!(best.source, "github");

        let tie = select_update(
            Ok(vec![hit("gitee", "v2.1.0", true)]),
            Ok(vec![hit("github", "v2.1.0", true)]),
            "2.0.0",
        )
        .unwrap();
        assert_eq!(tie.source, "gitee");
    }

    #[test]
    fn prefers_a_complete_asset_at_the_same_version() {
        let selected = select_update(
            Ok(vec![hit("gitee", "v2.1.0", false)]),
            Ok(vec![hit("github", "v2.1.0", true)]),
            "2.0.0",
        )
        .unwrap();
        assert_eq!(selected.source, "github");
        assert!(selected.download_url.is_some());
    }

    #[test]
    fn ignores_build_metadata_for_update_and_source_priority() {
        assert!(!is_newer_version("2.1.0", "2.1.0+local.1"));
        let result = select_update(
            Ok(vec![hit("gitee", "v2.1.0+mirror.1", true)]),
            Ok(vec![hit("github", "v2.1.0", true)]),
            "2.1.0",
        )
        .unwrap();
        assert_eq!(result.release_page, "https://example.com/v2.1.0+mirror.1");
        assert_eq!(result.latest, None);
    }

    #[test]
    fn invalid_tags_cannot_mask_the_other_source() {
        for tag in [
            "v99.1",
            "99.1.0",
            "v99oops",
            "v99..1",
            "vv99.1.0",
            "v99.1.0-01",
            "v99.1.0+",
        ] {
            let invalid = || Ok(vec![hit("gitee", tag, true)]);
            let result =
                select_update(invalid(), Ok(vec![hit("github", "v2.1.0", true)]), "2.0.0").unwrap();
            assert_eq!(result.source, "github", "{tag}");
            assert!(
                select_update(invalid(), Ok(vec![]), "2.0.0").is_err(),
                "{tag}"
            );
        }
    }

    #[test]
    fn uses_either_available_source_and_reports_both_failures() {
        let github = select_update(
            Err("Gitee unavailable".into()),
            Ok(vec![hit("github", "v2.1.0", true)]),
            "2.0.0",
        )
        .unwrap();
        assert_eq!(github.latest.as_deref(), Some("v2.1.0"));
        assert_eq!(github.source, "github");

        let gitee = select_update(
            Ok(vec![
                hit("gitee", "v2.1.0", true),
                hit("gitee", "v2.2.0", true),
                hit("gitee", "v2.0.0", true),
            ]),
            Err("GitHub unavailable".into()),
            "2.0.0",
        )
        .unwrap();
        assert_eq!(gitee.latest.as_deref(), Some("v2.2.0"));
        assert_eq!(gitee.source, "gitee");

        let failure = select_update(
            Err("Gitee unavailable".into()),
            Err("GitHub unavailable".into()),
            "2.0.0",
        );
        assert_eq!(
            failure.err().as_deref(),
            Some("Gitee unavailable; GitHub unavailable")
        );
    }

    #[test]
    fn gitee_query_page_holds_the_newest_releases() {
        assert!(GITEE_RELEASES_API.contains("direction=desc"));
        assert!(GITEE_RELEASES_API.contains("per_page=100"));
    }

    #[test]
    fn parses_gitee_release_assets_and_notes() {
        let raw = json!([{
            "tag_name": "v2.1.0",
            "prerelease": false,
            "body": "Release notes",
            "assets": [
                {
                    "name": "Kite_2.1.0_x64-setup.exe",
                    "browser_download_url": "https://gitee.com/yankelong/Kite/releases/download/v2.1.0/Kite_2.1.0_x64-setup.exe"
                },
                {
                    "name": "Kite_2.1.0_x64-setup.exe.sha256",
                    "browser_download_url": "https://gitee.com/yankelong/Kite/releases/download/v2.1.0/Kite_2.1.0_x64-setup.exe.sha256"
                }
            ]
        }]);
        let releases = parse_gitee_releases(&raw).unwrap();
        assert_eq!(releases.len(), 1);
        assert_eq!(releases[0].notes.as_deref(), Some("Release notes"));
        assert_eq!(
            releases[0].installer().unwrap().name,
            "Kite_2.1.0_x64-setup.exe"
        );
        assert!(releases[0].has_complete_asset());
    }

    #[test]
    fn extracts_a_sha256_from_a_sidecar() {
        let text = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  Kite.exe";
        assert_eq!(
            checksum_from_text(text).as_deref(),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        );
        assert_eq!(checksum_from_text("not a checksum"), None);
    }

    #[test]
    fn only_accepts_https_installers_from_release_hosts() {
        assert!(is_allowed_download_url(
            "https://gitee.com/yankelong/Kite/releases/download/v2.1.0/Kite_2.1.0_x64-setup.exe"
        ));
        assert!(is_allowed_download_url(
            "https://github.com/kelongyan/Kite/releases/download/v2.1.0/Kite_2.1.0_x64-setup.exe"
        ));
        assert!(!is_allowed_download_url(
            "http://gitee.com/yankelong/Kite/releases/download/v2.1.0/Kite.exe"
        ));
        assert!(!is_allowed_download_url(
            "https://example.com/Kite_2.1.0_x64-setup.exe"
        ));
        assert!(!is_allowed_download_url(
            "https://gitee.com/yankelong/Kite/releases/download/v2.1.0/payload.zip"
        ));
        assert!(!is_allowed_download_url("https://user@gitee.com/Kite.exe"));
    }

    #[test]
    fn only_one_download_can_be_active_and_cancel_targets_its_request() {
        let state = UpdateDownloadState::default();
        let cancel = state.begin(7).unwrap();
        assert!(state.begin(8).is_err());

        state.cancel(8).unwrap();
        assert!(!cancel.load(Ordering::Relaxed));
        state.cancel(7).unwrap();
        assert!(cancel.load(Ordering::Relaxed));

        state.finish(8).unwrap();
        assert!(state.begin(8).is_err());
        state.finish(7).unwrap();
        assert!(state.begin(8).is_ok());
    }

    #[test]
    fn rejects_a_malformed_expected_checksum() {
        assert!(normalize_expected_sha(None).unwrap().is_none());
        assert!(normalize_expected_sha(Some("not-a-hash".into())).is_err());
        assert_eq!(
            normalize_expected_sha(Some(
                "0123456789ABCDEF0123456789abcdef0123456789abcdef0123456789ABCDEF".into()
            ))
            .unwrap()
            .as_deref(),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        );
    }

    const INSTALLER_BYTES: &[u8] = b"MZ Kite installer download test";

    fn serve_installer() -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/Kite.exe", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                INSTALLER_BYTES.len()
            )
            .unwrap();
            stream.write_all(INSTALLER_BYTES).unwrap();
        });
        (url, server)
    }

    fn test_agent() -> ureq::Agent {
        ureq::Agent::config_builder()
            .proxy(None)
            .timeout_global(Some(Duration::from_secs(5)))
            .build()
            .into()
    }

    #[test]
    fn streams_a_download_and_accepts_a_matching_sha256() {
        let expected = format!("{:x}", Sha256::digest(INSTALLER_BYTES));
        let (url, server) = serve_installer();
        let result = download_installer(
            &test_agent(),
            &url,
            Some(&expected),
            &AtomicBool::new(false),
            |_| {},
        )
        .unwrap();
        server.join().unwrap();

        let DownloadResult::Ready {
            installer_path,
            verified,
        } = result
        else {
            panic!("download was unexpectedly cancelled");
        };
        assert!(verified);
        assert_eq!(std::fs::read(&installer_path).unwrap(), INSTALLER_BYTES);
        std::fs::remove_file(installer_path).unwrap();
    }

    #[test]
    fn rejects_a_download_with_the_wrong_sha256() {
        let (url, server) = serve_installer();
        let result = download_installer(
            &test_agent(),
            &url,
            Some(&"0".repeat(64)),
            &AtomicBool::new(false),
            |_| {},
        );
        server.join().unwrap();
        assert!(result.err().is_some_and(|error| error.contains("校验失败")));
    }
}
