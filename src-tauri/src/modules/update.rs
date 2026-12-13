//! Update check: query Gitee and GitHub Releases, then compare the newest
//! release tag against the running version. Runs in Rust because the webview
//! CSP deliberately blocks outbound network access.

use serde::Serialize;
use serde_json::Value;

const GITEE_RELEASES_API: &str =
    "https://gitee.com/api/v5/repos/yankelong/Kite/releases?per_page=20";
const GITEE_RELEASES_PAGE: &str = "https://gitee.com/yankelong/Kite/releases/latest";
const GITHUB_RELEASES_API: &str = "https://api.github.com/repos/kelongyan/Kite/releases/latest";
const GITHUB_RELEASES_PAGE: &str = "https://github.com/kelongyan/Kite/releases/latest";
const TIMEOUT_SECS: u64 = 10;

#[derive(Serialize)]
pub struct UpdateCheck {
    /// Latest release tag (for example "v2.1.0"), null when up to date.
    pub latest: Option<String>,
    pub releases_page: &'static str,
}

#[derive(Debug)]
struct ReleaseHit {
    tag: String,
    page: &'static str,
}

/// Compare dot-separated numeric versions. A pre-release suffix ("0-beta.1")
/// sorts below the same bare number. Returns true when `remote` is newer.
fn is_newer_version(remote: &str, local: &str) -> bool {
    fn parse(value: &str) -> Vec<(u64, Option<String>)> {
        value
            .trim()
            .trim_start_matches(['v', 'V'])
            .split('.')
            .map(|part| {
                let digits_len = part.chars().take_while(|c| c.is_ascii_digit()).count();
                let numeric = part[..digits_len].parse::<u64>().unwrap_or(0);
                let suffix = &part[digits_len..];
                let pre = (!suffix.is_empty()).then(|| suffix.to_string());
                (numeric, pre)
            })
            .collect()
    }

    let (remote_parts, local_parts) = (parse(remote), parse(local));
    for index in 0..remote_parts.len().max(local_parts.len()) {
        let (remote_number, remote_suffix) = remote_parts.get(index).cloned().unwrap_or((0, None));
        let (local_number, local_suffix) = local_parts.get(index).cloned().unwrap_or((0, None));
        if remote_number != local_number {
            return remote_number > local_number;
        }
        match (&remote_suffix, &local_suffix) {
            (None, Some(_)) => return true,
            (Some(_), None) => return false,
            _ => {}
        }
    }
    false
}

fn choose_newest(hits: Vec<ReleaseHit>) -> Option<ReleaseHit> {
    hits.into_iter().reduce(|best, candidate| {
        if is_newer_version(&candidate.tag, &best.tag) {
            candidate
        } else {
            best
        }
    })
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
        .header("User-Agent", "Kite-Terminal-Update-Check")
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
        .read_to_string()
        .map_err(|error| format!("{source_name} read error: {error}"))?;
    serde_json::from_str(&body).map_err(|error| format!("{source_name} JSON error: {error}"))
}

fn fetch_gitee_releases(agent: &ureq::Agent) -> Result<Vec<ReleaseHit>, String> {
    let value = request_json(agent, GITEE_RELEASES_API, "application/json", "Gitee")?;
    let releases = value
        .as_array()
        .ok_or_else(|| "Gitee release response was not a list".to_string())?;
    Ok(releases
        .iter()
        .filter(|release| release.get("prerelease").and_then(Value::as_bool) != Some(true))
        .filter_map(|release| release.get("tag_name").and_then(Value::as_str))
        .filter(|tag| tag.starts_with('v') || tag.starts_with('V'))
        .map(|tag| ReleaseHit {
            tag: tag.to_string(),
            page: GITEE_RELEASES_PAGE,
        })
        .collect())
}

fn fetch_github_release(agent: &ureq::Agent) -> Result<Vec<ReleaseHit>, String> {
    let value = request_json(
        agent,
        GITHUB_RELEASES_API,
        "application/vnd.github+json",
        "GitHub",
    )?;
    let tag = value
        .get("tag_name")
        .and_then(Value::as_str)
        .ok_or_else(|| "GitHub release response without tag_name".to_string())?;
    if !tag.starts_with('v') && !tag.starts_with('V') {
        return Ok(Vec::new());
    }
    Ok(vec![ReleaseHit {
        tag: tag.to_string(),
        page: GITHUB_RELEASES_PAGE,
    }])
}

#[tauri::command]
pub async fn check_for_update() -> Result<UpdateCheck, String> {
    tauri::async_runtime::spawn_blocking(|| {
        // Honor HTTP(S)_PROXY/ALL_PROXY when set. Direct access to either
        // release host can be blocked depending on the user's network.
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(std::time::Duration::from_secs(TIMEOUT_SECS)))
            .proxy(ureq::Proxy::try_from_env())
            .build()
            .into();

        let mut hits = Vec::new();
        let mut errors = Vec::new();
        match fetch_gitee_releases(&agent) {
            Ok(mut releases) => hits.append(&mut releases),
            Err(error) => errors.push(error),
        }
        match fetch_github_release(&agent) {
            Ok(mut releases) => hits.append(&mut releases),
            Err(error) => errors.push(error),
        }

        let Some(best) = choose_newest(hits) else {
            return Err(if errors.is_empty() {
                "No release sources returned a version tag".to_string()
            } else {
                errors.join("; ")
            });
        };

        let local = env!("CARGO_PKG_VERSION");
        Ok(UpdateCheck {
            latest: if is_newer_version(&best.tag, local) {
                Some(best.tag)
            } else {
                None
            },
            releases_page: best.page,
        })
    })
    .await
    .map_err(|error| format!("join error: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::{choose_newest, is_newer_version, ReleaseHit};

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
    fn chooses_newest_release_and_keeps_gitee_on_tie() {
        let best = choose_newest(vec![
            ReleaseHit {
                tag: "v2.0.0".to_string(),
                page: "gitee",
            },
            ReleaseHit {
                tag: "v2.1.0".to_string(),
                page: "github",
            },
            ReleaseHit {
                tag: "v2.0.0".to_string(),
                page: "gitee-tie",
            },
        ])
        .unwrap();
        assert_eq!(best.tag, "v2.1.0");
        assert_eq!(best.page, "github");

        let tie = choose_newest(vec![
            ReleaseHit {
                tag: "v2.1.0".to_string(),
                page: "gitee",
            },
            ReleaseHit {
                tag: "v2.1.0".to_string(),
                page: "github",
            },
        ])
        .unwrap();
        assert_eq!(tie.page, "gitee");
    }
}
