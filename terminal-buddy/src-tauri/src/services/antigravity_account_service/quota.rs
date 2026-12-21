use super::*;

pub(super) struct CachedQuota {
    summary: AntigravityQuotaSummary,
    fetched_at: Instant,
}

pub(super) fn quota_cache() -> &'static Mutex<HashMap<String, CachedQuota>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedQuota>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) const QUOTA_CACHE_TTL: Duration = Duration::from_secs(180);

pub(super) fn quota_inflight_lock(cache_key: &str) -> std::sync::Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, std::sync::Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(cache_key.to_string())
        .or_insert_with(|| std::sync::Arc::new(Mutex::new(())))
        .clone()
}

/// 通过官方 `agy -p /usage --output-format json` 查询指定账号的 Gemini 模型额度。
/// 不使用 OAuth Token 直接请求任何 LLM 接口。
pub fn get_account_quota(
    account_id: Option<&str>,
    force_refresh: bool,
) -> Result<AntigravityQuotaSummary> {
    let normalized_id = account_id
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "default:antigravity")
        .map(|s| s.strip_prefix("antigravity:").unwrap_or(s).to_string());
    let cache_key = normalized_id
        .clone()
        .unwrap_or_else(|| "__default__".to_string());

    if !force_refresh {
        if let Ok(cache) = quota_cache().lock() {
            if let Some(entry) = cache.get(&cache_key) {
                if entry.fetched_at.elapsed() < QUOTA_CACHE_TTL {
                    return Ok(entry.summary.clone());
                }
            }
        }
    }

    // 同一账号的并发额度查询串行合并（例如状态栏与设置页同时触发）：
    // 后到者拿到锁后先复查缓存，直接复用首请求结果，不重复拉起 `agy -p /usage`。
    let key_lock = quota_inflight_lock(&cache_key);
    let _inflight_guard = key_lock.lock().unwrap_or_else(|e| e.into_inner());
    if !force_refresh {
        if let Ok(cache) = quota_cache().lock() {
            if let Some(entry) = cache.get(&cache_key) {
                if entry.fetched_at.elapsed() < QUOTA_CACHE_TTL {
                    return Ok(entry.summary.clone());
                }
            }
        }
    }

    let env_vars = if let Some(ref id) = normalized_id {
        let (_dir, env) = prepare_isolated_env(id)?;
        env
    } else {
        Vec::new()
    };

    let binary = resolve_agy_binary();
    let mut cmd = Command::new(&binary);
    cmd.args(["-p", "/usage", "--output-format", "json"]);
    cmd.env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
    for (k, v) in env_vars {
        cmd.env(k, v);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    #[cfg(all(feature = "desktop", windows))]
    let mut _handoff_guard = super::super::handoff_server::HandoffSuppressGuard::enter();
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 agy 查询用量失败：{e}"))?;
    #[cfg(all(feature = "desktop", windows))]
    _handoff_guard.track_pid(child.id());
    let mut tree = crate::services::process_tree::ProcessTree::attach(&child);
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_handle = thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let deadline = Instant::now() + Duration::from_secs(25);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(80));
            }
            Ok(None) => {
                tree.terminate(&mut child);
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err("查询 Antigravity 额度超时".into());
            }
            Err(e) => {
                tree.terminate(&mut child);
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(format!("等待 agy 用量查询失败：{e}"));
            }
        }
    }

    let _ = child.wait();
    let stdout_bytes = stdout_handle.join().unwrap_or_default();
    let stderr_bytes = stderr_handle.join().unwrap_or_default();
    let stdout = String::from_utf8_lossy(&stdout_bytes).to_string();
    let stderr = String::from_utf8_lossy(&stderr_bytes).to_string();

    let mut summary = if !stdout.trim().is_empty() {
        parse_gemini_quota_output(normalized_id.clone(), &stdout)
    } else {
        parse_gemini_quota_output(normalized_id.clone(), &stderr)
    };
    if summary.gemini_windows.is_empty() && !stdout.trim().is_empty() && !stderr.trim().is_empty() {
        let from_stderr = parse_gemini_quota_output(normalized_id, &stderr);
        if !from_stderr.gemini_windows.is_empty() || summary.raw_summary.is_none() {
            summary = from_stderr;
        }
    }

    if let (Some(ref id), Some(ref tier)) = (&summary.account_id, &summary.plan_tier) {
        update_account_plan_tier_if_detected(id, tier);
    }
    if !summary.gemini_windows.is_empty() {
        if let Ok(mut cache) = quota_cache().lock() {
            cache.insert(
                cache_key,
                CachedQuota {
                    summary: summary.clone(),
                    fetched_at: Instant::now(),
                },
            );
        }
    }
    Ok(summary)
}

pub(super) fn strip_ansi_codes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek() {
                Some('[') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '\x07' {
                            break;
                        }
                        if ch == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

pub(super) fn parse_gemini_quota_output(account_id: Option<String>, raw: &str) -> AntigravityQuotaSummary {
    let now = Utc::now().timestamp_millis();
    let cleaned = strip_ansi_codes(raw);
    let mut primary_windows = Vec::new();
    let mut fallback_windows = Vec::new();
    let mut json_error: Option<String> = None;

    if let Some(json_val) = extract_json_value(&cleaned) {
        collect_gemini_windows_from_json(&json_val, &mut primary_windows, &mut fallback_windows);
        if primary_windows.is_empty() && fallback_windows.is_empty() {
            json_error = extract_json_error_message(&json_val);
        }
    }

    let mut windows = if !primary_windows.is_empty() {
        primary_windows
    } else {
        fallback_windows
    };
    if windows.is_empty() {
        collect_gemini_windows_from_text(&cleaned, &mut windows);
    }
    windows = normalize_quota_windows(windows);

    let gemini_percent = windows
        .iter()
        .filter_map(|w| w.remaining_percent)
        .min();

    let raw_summary = if windows.is_empty() {
        json_error.or_else(|| {
            cleaned
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty() && !l.starts_with('{') && !l.starts_with('}'))
                .map(|l| l.chars().take(120).collect::<String>())
        })
    } else {
        None
    };

    let plan_tier = extract_json_value(&cleaned)
        .as_ref()
        .and_then(extract_plan_tier_from_json)
        .or_else(|| extract_plan_tier_from_text(&cleaned));

    AntigravityQuotaSummary {
        account_id,
        gemini_percent,
        gemini_windows: windows,
        plan_tier,
        raw_summary,
        fetched_at: now,
    }
}

pub(super) fn extract_plan_tier_from_json(val: &Value) -> Option<String> {
    const TIER_KEYS: &[&str] = &[
        "planTier",
        "plan_tier",
        "userTier",
        "user_tier",
        "currentTier",
        "current_tier",
        "paidTier",
        "paid_tier",
        "subscriptionTier",
        "subscription_tier",
        "planName",
        "plan_name",
        "tierName",
        "tier_name",
        "tier",
        "plan",
        "subscription",
        "license",
        "entitlement",
    ];
    match val {
        Value::Object(map) => {
            for key in TIER_KEYS {
                if let Some(v) = map.get(*key) {
                    if let Some(s) = v.as_str().and_then(normalize_plan_tier) {
                        return Some(s);
                    }
                    if let Value::Object(inner) = v {
                        for sub in ["name", "displayName", "display_name", "id", "tier", "plan"] {
                            if let Some(s) = inner.get(sub).and_then(Value::as_str).and_then(normalize_plan_tier) {
                                return Some(s);
                            }
                        }
                    }
                }
            }
            for child in map.values() {
                if matches!(child, Value::Object(_) | Value::Array(_)) {
                    if let Some(found) = extract_plan_tier_from_json(child) {
                        return Some(found);
                    }
                }
            }
            None
        }
        Value::Array(items) => {
            for item in items {
                if let Some(found) = extract_plan_tier_from_json(item) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

pub(super) fn extract_plan_tier_from_text(text: &str) -> Option<String> {
    for line in text.lines() {
        let lower = line.to_ascii_lowercase();
        let has_plan_context = lower.contains("google ai")
            || lower.contains("plan")
            || lower.contains("tier")
            || lower.contains("subscription")
            || lower.contains("g1-")
            || lower.contains("会员")
            || lower.contains("套餐");
        if !has_plan_context {
            continue;
        }
        if lower.contains("ultra") {
            return Some("Ultra".to_string());
        }
        if lower.contains("pro") && !lower.contains("gemini") {
            return Some("Pro".to_string());
        }
        if lower.contains("plus") {
            return Some("Plus".to_string());
        }
        if lower.contains("google ai pro") || lower.contains("ai pro") || lower.contains("g1-pro") {
            return Some("Pro".to_string());
        }
    }
    None
}

pub(super) fn extract_json_error_message(val: &Value) -> Option<String> {
    find_string_recursive(val, &["error_message", "errorMessage", "error", "message"])
        .map(|s| s.chars().take(120).collect())
}

pub(super) fn extract_json_value(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return Some(val);
    }
    if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if start < end {
            if let Ok(val) = serde_json::from_str::<Value>(&trimmed[start..=end]) {
                return Some(val);
            }
        }
    }
    for line in trimmed.lines().rev() {
        let l = line.trim();
        if l.starts_with('{') || l.starts_with('[') {
            if let Ok(val) = serde_json::from_str::<Value>(l) {
                return Some(val);
            }
        }
    }
    None
}

pub(super) fn fraction_or_percent_to_u8(val: &Value) -> Option<u8> {
    let n = val.as_f64()?;
    if !n.is_finite() || n < 0.0 {
        return None;
    }
    let pct = if n <= 1.0 { n * 100.0 } else { n };
    Some(pct.round().clamp(0.0, 100.0) as u8)
}

pub(super) fn extract_remaining_percent(val: &Value) -> Option<u8> {
    let map = val.as_object()?;
    for key in [
        "remaining_fraction",
        "remainingFraction",
        "remaining_percent",
        "remainingPercent",
        "remaining",
    ] {
        if let Some(field) = map.get(key) {
            if let Some(pct) = fraction_or_percent_to_u8(field) {
                return Some(pct);
            }
            if let Some(nested) = field.as_object() {
                for sub in [
                    "remaining_fraction",
                    "remainingFraction",
                    "remaining_percent",
                    "remainingPercent",
                    "fraction",
                    "percent",
                    "value",
                ] {
                    if let Some(pct) = nested.get(sub).and_then(fraction_or_percent_to_u8) {
                        return Some(pct);
                    }
                }
            }
        }
    }
    for nested_key in ["quota_info", "quotaInfo"] {
        if let Some(nested) = map.get(nested_key) {
            if let Some(pct) = extract_remaining_percent(nested) {
                return Some(pct);
            }
        }
    }
    for used_key in ["used_fraction", "usedFraction", "used_percent", "usedPercent"] {
        if let Some(used_pct) = map.get(used_key).and_then(fraction_or_percent_to_u8) {
            return Some(100u8.saturating_sub(used_pct));
        }
    }
    None
}

pub(super) fn extract_bucket_window_hints(bucket: &Map<String, Value>) -> String {
    let mut parts = Vec::new();
    for key in [
        "window",
        "cadence",
        "window_type",
        "windowType",
        "id",
        "bucket_id",
        "bucketId",
        "display_name",
        "displayName",
        "label",
        "name",
    ] {
        if let Some(s) = bucket.get(key).and_then(Value::as_str).map(str::trim) {
            if !s.is_empty() {
                parts.push(s);
            }
        }
    }
    parts.join(" ")
}

pub(super) fn extract_group_name(map: &Map<String, Value>) -> &str {
    for key in [
        "display_name",
        "displayName",
        "name",
        "group",
        "family",
        "title",
        "id",
        "model",
    ] {
        if let Some(s) = map.get(key).and_then(Value::as_str).map(str::trim) {
            if !s.is_empty() {
                return s;
            }
        }
    }
    ""
}

fn is_non_gemini_model_hint(lower: &str) -> bool {
    const NON_GEMINI_TOKENS: &[&str] = &[
        "claude",
        "opus",
        "sonnet",
        "haiku",
        "anthropic",
        "openai",
        "gpt",
        "3p",
    ];
    NON_GEMINI_TOKENS.iter().any(|token| lower.contains(token))
}

pub(super) fn collect_gemini_windows_from_json(
    value: &Value,
    primary_out: &mut Vec<AntigravityQuotaWindow>,
    fallback_out: &mut Vec<AntigravityQuotaWindow>,
) {
    match value {
        Value::Object(map) => {
            let name = extract_group_name(map);
            let lower_name = name.to_ascii_lowercase();
            let group_has_non_gemini = is_non_gemini_model_hint(&lower_name);
            let is_gemini = lower_name.contains("gemini") && !group_has_non_gemini;
            let is_argon = lower_name.contains("argon");
            if is_gemini {
                let target = if is_argon {
                    &mut *fallback_out
                } else {
                    &mut *primary_out
                };
                if let Some(buckets) = map
                    .get("buckets")
                    .or_else(|| map.get("windows"))
                    .and_then(Value::as_array)
                {
                    let before = target.len();
                    for bucket in buckets {
                        let bmap = match bucket.as_object() {
                            Some(m) => m,
                            None => continue,
                        };
                        let hints = extract_bucket_window_hints(bmap);
                        if is_non_gemini_model_hint(&hints.to_ascii_lowercase()) {
                            continue;
                        }
                        let (kind, label) = classify_quota_window(&hints);
                        let pct = extract_remaining_percent(bucket);
                        let reset_text = extract_reset_field(bucket);
                        if pct.is_some() || reset_text.is_some() {
                            target.push(AntigravityQuotaWindow {
                                kind,
                                label,
                                remaining_percent: pct,
                                reset_text,
                            });
                        }
                    }
                    if target.len() > before {
                        return;
                    }
                }
                let direct_pct = extract_remaining_percent(value);
                let reset_text = extract_reset_field(value);
                if direct_pct.is_some() || reset_text.is_some() {
                    let hints = extract_bucket_window_hints(map);
                    if !is_non_gemini_model_hint(&hints.to_ascii_lowercase()) {
                        let (kind, label) = classify_quota_window(if hints.is_empty() { name } else { &hints });
                        target.push(AntigravityQuotaWindow {
                            kind,
                            label,
                            remaining_percent: direct_pct,
                            reset_text,
                        });
                        return;
                    }
                }
            }
            for child in map.values() {
                collect_gemini_windows_from_json(child, primary_out, fallback_out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_gemini_windows_from_json(item, primary_out, fallback_out);
            }
        }
        _ => {}
    }
}

pub(super) fn normalize_quota_windows(windows: Vec<AntigravityQuotaWindow>) -> Vec<AntigravityQuotaWindow> {
    let mut best_5h: Option<AntigravityQuotaWindow> = None;
    let mut best_weekly: Option<AntigravityQuotaWindow> = None;
    let mut others: Vec<AntigravityQuotaWindow> = Vec::new();

    let merge_window = |slot: &mut Option<AntigravityQuotaWindow>, incoming: AntigravityQuotaWindow| {
        match slot {
            None => *slot = Some(incoming),
            Some(existing) => {
                let take_incoming_pct = match (existing.remaining_percent, incoming.remaining_percent) {
                    (None, Some(_)) => true,
                    (Some(a), Some(b)) => b < a,
                    _ => false,
                };
                if take_incoming_pct {
                    existing.remaining_percent = incoming.remaining_percent;
                    if incoming.reset_text.is_some() {
                        existing.reset_text = incoming.reset_text;
                    }
                } else if existing.reset_text.is_none() && incoming.reset_text.is_some() {
                    existing.reset_text = incoming.reset_text;
                }
            }
        }
    };

    for w in windows {
        match w.kind.as_str() {
            "session_5h" => merge_window(&mut best_5h, w),
            "weekly" => merge_window(&mut best_weekly, w),
            _ => others.push(w),
        }
    }

    let mut result = Vec::new();
    if let Some(w) = best_5h {
        result.push(w);
    }
    if let Some(w) = best_weekly {
        result.push(w);
    }
    result.extend(others);
    result
}

pub(super) fn classify_quota_window(raw_label: &str) -> (String, String) {
    let lower = raw_label.to_ascii_lowercase();
    if lower.contains("5h")
        || lower.contains("5-h")
        || lower.contains("5_h")
        || lower.contains("5 hour")
        || lower.contains("five_hour")
        || lower.contains("five-hour")
        || lower.contains("five hour")
        || lower.contains("session")
        || raw_label.contains("5小时")
        || raw_label.contains("5 小时")
    {
        ("session_5h".into(), "5小时额度".into())
    } else if lower.contains("week")
        || lower.contains("7d")
        || lower.contains("7-d")
        || lower.contains("7_d")
        || raw_label.contains("周")
    {
        ("weekly".into(), "周额度".into())
    } else {
        let label = if raw_label.is_empty() { "Gemini".into() } else { raw_label.to_string() };
        ("other".into(), label)
    }
}

pub(super) fn extract_reset_field(val: &Value) -> Option<String> {
    let map = val.as_object()?;
    for key in [
        "reset_time",
        "resetTime",
        "resets_at",
        "resetsAt",
        "reset_at",
        "resetAt",
        "reset_description",
        "resetDescription",
        "reset_in",
        "resetIn",
        "reset_text",
        "resetText",
        "description",
    ] {
        if let Some(v) = map.get(key) {
            if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                return Some(s.to_string());
            }
            if let Some(ts) = v.as_i64().filter(|&n| n > 1_000_000_000) {
                return Some(ts.to_string());
            }
        }
    }
    for nested_key in ["remaining", "quota_info", "quotaInfo"] {
        if let Some(nested) = map.get(nested_key) {
            if let Some(found) = extract_reset_field(nested) {
                return Some(found);
            }
        }
    }
    None
}

pub(super) fn extract_reset_from_line(line: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    for marker in ["resets in ", "reset in ", "resets at ", "reset at ", "resets: ", "reset: ", "重置于 ", "刷新于 ", "重置 ", "刷新 "] {
        if let Some(idx) = lower.find(marker).or_else(|| line.find(marker)) {
            let tail = line[idx + marker.len()..].trim();
            let cleaned = tail
                .trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';'))
                .trim();
            if !cleaned.is_empty() {
                return Some(cleaned.to_string());
            }
        }
    }
    None
}

pub(super) fn collect_gemini_windows_from_text(raw: &str, out: &mut Vec<AntigravityQuotaWindow>) {
    for line in raw.lines() {
        let lower = line.to_ascii_lowercase();
        if !lower.contains("gemini") || is_non_gemini_model_hint(&lower) {
            continue;
        }
        if let Some(pct_pos) = line.find('%') {
            let prefix = &line[..pct_pos];
            let num_str: String = prefix
                .chars()
                .rev()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            if let Ok(val) = num_str.parse::<f64>() {
                let (kind, label) = classify_quota_window(line);
                let reset_text = extract_reset_from_line(line);
                out.push(AntigravityQuotaWindow {
                    kind,
                    label,
                    remaining_percent: Some(val.round().clamp(0.0, 100.0) as u8),
                    reset_text,
                });
            }
        }
    }
}

