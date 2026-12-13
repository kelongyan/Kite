//! Update check: query Gitee and GitHub Releases, then compare the newest
//! release tag against the running version. Runs in Rust because the webview
//! CSP deliberately blocks outbound network access.

use semver::Version;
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

fn choose_newest(hits: &[ReleaseHit]) -> Option<&ReleaseHit> {
    // max_by keeps the last equal item. Gitee comes first in the input.
    hits.iter()
        .rev()
        .filter(|hit| hit.tag.starts_with(['v', 'V']))
        .filter_map(|hit| Some((hit, parse_version(&hit.tag)?)))
        .max_by(|(_, a), (_, b)| a.cmp_precedence(b))
        .map(|(hit, _)| hit)
}

fn select_update(
    gitee: Result<Vec<ReleaseHit>, String>,
    github: Result<Vec<ReleaseHit>, String>,
    local: &str,
) -> Result<UpdateCheck, String> {
    let mut hits = Vec::new();
    let mut errors = Vec::new();
    for source in [gitee, github] {
        match source {
            Ok(mut releases) => hits.append(&mut releases),
            Err(error) => errors.push(error),
        }
    }
    let Some(best) = choose_newest(&hits) else {
        return Err(if errors.is_empty() {
            "No release sources returned a version tag".to_string()
        } else {
            errors.join("; ")
        });
    };
    Ok(UpdateCheck {
        latest: is_newer_version(&best.tag, local).then(|| best.tag.clone()),
        releases_page: best.page,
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

        select_update(
            fetch_gitee_releases(&agent),
            fetch_github_release(&agent),
            env!("CARGO_PKG_VERSION"),
        )
    })
    .await
    .map_err(|error| format!("join error: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::{is_newer_version, select_update, ReleaseHit};

    fn hit(tag: &str, page: &'static str) -> ReleaseHit {
        ReleaseHit {
            tag: tag.into(),
            page,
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
    }

    #[test]
    fn ignores_build_metadata_for_update_and_source_priority() {
        assert!(!is_newer_version("2.1.0", "2.1.0+local.1"));
        let result = select_update(
            Ok(vec![hit("v2.1.0+mirror.1", "gitee")]),
            Ok(vec![hit("v2.1.0", "github")]),
            "2.1.0",
        )
        .unwrap();
        assert_eq!(result.releases_page, "gitee");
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
            let invalid = || Ok(vec![hit(tag, "gitee")]);
            let result =
                select_update(invalid(), Ok(vec![hit("v2.1.0", "github")]), "2.0.0").unwrap();
            assert_eq!(result.releases_page, "github", "{tag}");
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
            Ok(vec![hit("v2.1.0", "github")]),
            "2.0.0",
        )
        .unwrap();
        assert_eq!(github.latest.as_deref(), Some("v2.1.0"));
        assert_eq!(github.releases_page, "github");

        let gitee = select_update(
            Ok(vec![
                hit("v2.1.0", "gitee"),
                hit("v2.2.0", "gitee"),
                hit("v2.0.0", "gitee"),
            ]),
            Err("GitHub unavailable".into()),
            "2.0.0",
        )
        .unwrap();
        assert_eq!(gitee.latest.as_deref(), Some("v2.2.0"));
        assert_eq!(gitee.releases_page, "gitee");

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
    fn chooses_newest_release_and_keeps_gitee_on_tie() {
        let best = select_update(
            Ok(vec![hit("v2.0.0", "gitee")]),
            Ok(vec![hit("v2.1.0", "github")]),
            "2.0.0",
        )
        .unwrap();
        assert_eq!(best.latest.as_deref(), Some("v2.1.0"));
        assert_eq!(best.releases_page, "github");

        let tie = select_update(
            Ok(vec![hit("v2.1.0", "gitee")]),
            Ok(vec![hit("v2.1.0", "github")]),
            "2.0.0",
        )
        .unwrap();
        assert_eq!(tie.releases_page, "gitee");
    }
}
