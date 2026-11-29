pub fn is_allowed_external_url(raw: &str) -> bool {
    let url = raw.trim();
    if url.is_empty() || url.len() > 32_768 {
        return false;
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return false;
    }
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let hostname = if host_port.starts_with('[') {
        host_port
            .split(']')
            .next()
            .unwrap_or("")
            .trim_start_matches('[')
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    if hostname.is_empty() || hostname.starts_with('.') {
        return false;
    }
    if hostname == "tauri.localhost"
        || hostname.ends_with(".tauri.localhost")
        || hostname == "appassets.androidplatform.net"
    {
        return false;
    }
    true
}

pub fn sanitize_download_filename(raw: &str) -> String {
    let base = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let mut cleaned: String = base
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
        .collect();
    while cleaned.ends_with('.') || cleaned.ends_with(' ') {
        cleaned.pop();
    }
    while cleaned.starts_with('.') || cleaned.starts_with(' ') {
        cleaned.remove(0);
    }
    if cleaned.is_empty() {
        "download.bin".to_string()
    } else {
        cleaned
    }
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let payload = match input.find(";base64,") {
        Some(idx) => &input[idx + 8..],
        None => input,
    };
    let mut out = Vec::with_capacity(payload.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in payload.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return Err("Invalid base64 character".to_string()),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

pub fn pick_unique_file_path(dir: &std::path::Path, filename: &str) -> std::path::PathBuf {
    let safe_name = sanitize_download_filename(filename);
    let first = dir.join(&safe_name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match safe_name.rfind('.') {
        Some(dot) if dot > 0 => (&safe_name[..dot], &safe_name[dot..]),
        _ => (safe_name.as_str(), ""),
    };
    for idx in 1..=9999 {
        let candidate = dir.join(format!("{stem} ({idx}){ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    first
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_external_urls_strictly() {
        assert!(is_allowed_external_url(
            "https://swaroopg92.github.io/penpa-edit/#m=edit&p=abc123"
        ));
        assert!(is_allowed_external_url("http://tinyurl.com/app"));
        assert!(!is_allowed_external_url("file:///C:/Windows/System32/calc.exe"));
        assert!(!is_allowed_external_url("javascript:alert(1)"));
        assert!(!is_allowed_external_url("https://example.com/\ncalc"));
        assert!(!is_allowed_external_url("https://"));
        assert!(!is_allowed_external_url(""));
        assert!(!is_allowed_external_url("https://tauri.localhost/index.html"));
        assert!(!is_allowed_external_url("http://sub.tauri.localhost/path"));
        assert!(!is_allowed_external_url("https://evil.com@tauri.localhost/"));
        assert!(!is_allowed_external_url("https://appassets.androidplatform.net/assets/www/index.html"));
        assert!(!is_allowed_external_url("https://.leadingdot.com/"));
    }

    #[test]
    fn sanitizes_filenames_and_deduplicates() {
        assert_eq!(sanitize_download_filename("../../evil:name?.png"), "evilname.png");
        assert_eq!(sanitize_download_filename("  ...  "), "download.bin");
        assert_eq!(sanitize_download_filename("puzzle.txt"), "puzzle.txt");

        let tmp = std::env::temp_dir().join(format!(
            "penpaanywhere-dl-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let p0 = pick_unique_file_path(&tmp, "puzzle.png");
        assert_eq!(p0.file_name().unwrap(), "puzzle.png");
        std::fs::write(&p0, b"1").unwrap();
        let p1 = pick_unique_file_path(&tmp, "puzzle.png");
        assert_eq!(p1.file_name().unwrap(), "puzzle (1).png");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn decodes_base64_and_data_uri() {
        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(
            decode_base64("data:text/plain;base64,UGVucGEr\n").unwrap(),
            b"Penpa+"
        );
        assert!(decode_base64("not!valid@base64").is_err());
    }
}
