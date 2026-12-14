fn decode_antigravity_generation(data: &[u8]) -> Option<DecodedGeneration> {
    let chat = pb_bytes(data, 1)?;
    let usage = pb_bytes(chat, 4)?;
    let fresh = pb_num(usage, 2);
    let thinking = pb_num(usage, 9);
    let response_out = pb_num(usage, 10);
    let raw_output = pb_num(usage, 3);
    let output = if raw_output > 0 {
        raw_output
    } else {
        thinking.saturating_add(response_out)
    };
    let cache_write = pb_num(usage, 4);
    let cache_read = pb_num(usage, 5);
    if fresh == 0 && output == 0 && cache_write == 0 && cache_read == 0 {
        return None;
    }

    let total_input = fresh.saturating_add(cache_read).saturating_add(cache_write);
    let request_id = pb_kv_lookup(chat, 20, "request_id");
    let dedup_id = request_id
        .clone()
        .or_else(|| pb_str(usage, 11))
        .or_else(|| pb_str(data, 4));
    let model_enum = pb_num(chat, 3);
    let model_name = pb_str(chat, 21)
        .or_else(|| pb_str(chat, 19))
        .or_else(|| known_antigravity_model_name(model_enum).map(str::to_string));

    let (context_used_meta, context_max_meta) = pb_bytes(chat, 9)
        .and_then(|start| pb_bytes(start, 10))
        .map(|ctx| {
            let max_t = pb_num(ctx, 4);
            let used_t = pb_num(ctx, 1);
            (
                (used_t > 0).then_some(used_t),
                (max_t > 0).then_some(max_t),
            )
        })
        .unwrap_or((None, None));

    let ttft_ms = pb_duration_ms(chat, 11);
    let streaming_ms = pb_duration_ms(chat, 12);
    let step_indices = pb_step_indices(data, 2);

    let tokens = AiTokenUsage {
        input_tokens: Some(total_input),
        output_tokens: Some(output),
        cache_read_input_tokens: Some(cache_read),
        cache_creation_input_tokens: (cache_write > 0).then_some(cache_write),
        reasoning_output_tokens: (thinking > 0).then_some(thinking),
    };

    Some(DecodedGeneration {
        dedup_id,
        request_id,
        step_indices,
        model_name,
        fresh_input: fresh,
        cache_read,
        cache_write,
        output,
        tokens,
        context_used_meta,
        context_max_meta,
        ttft_ms,
        streaming_ms,
    })
}

#[cfg(test)]
fn parse_antigravity_gen_metadata_blob(data: &[u8]) -> Option<(Option<String>, AiTokenUsage)> {
    let gen = decode_antigravity_generation(data)?;
    Some((gen.dedup_id, gen.tokens))
}

/// 识别流式解码速度，排除 TTFT 与缓冲尾部突发（buffered tail flush）导致的虚假极速。
fn resolve_request_speed(output_tokens: u64, ttft_ms: Option<f64>, streaming_ms: Option<f64>) -> Option<(f64, f64)> {
    if output_tokens == 0 {
        return None;
    }
    let full_duration_ms = match (ttft_ms, streaming_ms) {
        (Some(t), Some(s)) if t + s > 0.0 => Some(t + s),
        (None, Some(s)) if s > 0.0 => Some(s),
        _ => None,
    };
    let is_buffered_tail = match (streaming_ms, full_duration_ms) {
        (Some(s), Some(d)) if d > 0.0 => s < 1500.0 && (s / d) < 0.06 && output_tokens >= 500,
        _ => false,
    };
    let is_streamed = streaming_ms.map_or(false, |s| s >= 500.0) && output_tokens >= 20 && !is_buffered_tail;
    let tps_duration_ms = if is_streamed { streaming_ms } else { full_duration_ms }?;
    if tps_duration_ms < 100.0 {
        return None;
    }
    let tps = (output_tokens as f64) * 1000.0 / tps_duration_ms;
    if !(tps > 0.0 && tps < 1500.0) {
        return None;
    }
    Some((tps, tps_duration_ms))
}

struct ModelRate {
    input_per_m: f64,
    cache_read_per_m: f64,
    cache_write_per_m: f64,
    output_per_m: f64,
}

/// 官方标准 API 参考单价（USD / 百万 token，与 agy-powertools pricing.mjs 对齐）。
fn antigravity_model_rate(model_name: Option<&str>) -> Option<ModelRate> {
    let lower = model_name?.trim().to_ascii_lowercase();
    if lower.contains("gemini-4-carbon") || lower.contains("gemini 4 carbon") {
        return Some(ModelRate { input_per_m: 4.0, cache_read_per_m: 0.2, cache_write_per_m: 4.0, output_per_m: 20.0 });
    }
    if lower.contains("gemini-4-argon") || lower.contains("gemini 4 argon") {
        return Some(ModelRate { input_per_m: 4.0, cache_read_per_m: 0.2, cache_write_per_m: 4.0, output_per_m: 20.0 });
    }
    if lower.contains("gemini-4-neon") || lower.contains("gemini 4 neon") || lower.contains("orchestrator (neon)") {
        return Some(ModelRate { input_per_m: 3.0, cache_read_per_m: 0.15, cache_write_per_m: 3.0, output_per_m: 15.0 });
    }
    if lower.contains("gemini-4-hydrogen") || lower.contains("gemini 4 hydrogen") {
        return Some(ModelRate { input_per_m: 1.5, cache_read_per_m: 0.075, cache_write_per_m: 1.5, output_per_m: 7.5 });
    }
    if lower.contains("gemini-3.1-pro") || lower.contains("gemini 3.1 pro") {
        return Some(ModelRate { input_per_m: 2.0, cache_read_per_m: 0.2, cache_write_per_m: 2.0, output_per_m: 12.0 });
    }
    if lower.contains("claude-opus-5-5") || lower.contains("claude opus 5.5") {
        return Some(ModelRate { input_per_m: 4.0, cache_read_per_m: 0.2, cache_write_per_m: 5.0, output_per_m: 20.0 });
    }
    if lower.contains("claude-sonnet-5-5") || lower.contains("claude sonnet 5.5") {
        return Some(ModelRate { input_per_m: 2.0, cache_read_per_m: 0.1, cache_write_per_m: 2.5, output_per_m: 10.0 });
    }
    None
}

fn estimate_turn_cost_usd(
    model_name: Option<&str>,
    fresh_input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
) -> Option<(f64, f64)> {
    let rate = antigravity_model_rate(model_name)?;
    let cost = ((fresh_input as f64) * rate.input_per_m
        + (cache_read as f64) * rate.cache_read_per_m
        + (cache_write as f64) * rate.cache_write_per_m
        + (output as f64) * rate.output_per_m)
        / 1_000_000.0;
    let saved = ((cache_read as f64) * (rate.input_per_m - rate.cache_read_per_m).max(0.0)) / 1_000_000.0;
    if cost.is_finite() && saved.is_finite() {
        Some((cost, saved))
    } else {
        None
    }
}

fn is_compaction_checkpoint(payload: Option<&[u8]>, status: Option<i64>, has_status: bool, has_payload: bool) -> bool {
    if !has_payload {
        return !has_status || matches!(status, Some(3 | 5));
    }
    if let Some(bytes) = payload.filter(|b| !b.is_empty()) {
        if let Some(cp) = pb_bytes(bytes, 30) {
            return pb_str(cp, 5).is_some();
        }
        return has_status && status == Some(5);
    }
    has_status && status == Some(5)
}

fn decode_checkpoint_step_usage(metadata: &[u8]) -> Option<(Option<String>, u64, u64, u64, u64, u64, AiTokenUsage)> {
    let usage9 = pb_bytes(metadata, 9).filter(|u| pb_num(u, 2) > 0 || pb_num(u, 3) > 0 || pb_num(u, 5) > 0);
    let usage = usage9.or_else(|| pb_bytes(metadata, 28).and_then(|m| pb_bytes(m, 2)))?;
    let model_enum = pb_num(usage, 1);
    let fresh = pb_num(usage, 2);
    let thinking = pb_num(usage, 9);
    let response_out = pb_num(usage, 10);
    let raw_output = pb_num(usage, 3);
    let output = if raw_output > 0 { raw_output } else { thinking.saturating_add(response_out) };
    let cache_write = pb_num(usage, 4);
    let cache_read = pb_num(usage, 5);
    if fresh == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    let request_id = pb_str(usage, 7)
        .or_else(|| pb_str(usage, 11))
        .or_else(|| pb_str(metadata, 35));
    let total_input = fresh.saturating_add(cache_read).saturating_add(cache_write);
    let tokens = AiTokenUsage {
        input_tokens: Some(total_input),
        output_tokens: Some(output),
        cache_read_input_tokens: Some(cache_read),
        cache_creation_input_tokens: (cache_write > 0).then_some(cache_write),
        reasoning_output_tokens: (thinking > 0).then_some(thinking),
    };
    Some((request_id, model_enum, fresh, cache_read, cache_write, output, tokens))
}

fn is_uuid_like(value: &str) -> bool {
    value.len() == 36 && value.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// 从 `<root>/brain/<conversation_id>/.system_generated/logs/transcript[_full].jsonl`
/// 推导同账号隔离目录下的 `<root>/conversations/<conversation_id>.db`。
fn derive_antigravity_conversation_db(transcript_path: &Path) -> Option<PathBuf> {
    let mut current = transcript_path.parent()?;
    while let Some(parent) = current.parent() {
        if parent.file_name().and_then(|n| n.to_str()) == Some("brain") {
            let conv_id = current.file_name().and_then(|n| n.to_str())?;
            if is_uuid_like(conv_id) {
                let root = parent.parent()?;
                return Some(root.join("conversations").join(format!("{conv_id}.db")));
            }
            return None;
        }
        current = parent;
    }
    None
}

fn is_wal_database(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut hdr = [0u8; 20];
    file.read_exact(&mut hdr).is_ok() && (hdr[18] == 2 || hdr[19] == 2)
}

fn sqlite_immutable_uri(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 24);
    if raw.starts_with('/') {
        encoded.push_str("file://");
    } else {
        encoded.push_str("file:///");
    }
    for ch in raw.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            '?' => encoded.push_str("%3F"),
            '#' => encoded.push_str("%23"),
            _ => encoded.push(ch),
        }
    }
    encoded.push_str("?immutable=1");
    encoded
}

fn open_readonly_sqlite(path: &Path) -> Option<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(path, flags) {
        Ok(conn) => Some(conn),
        Err(_) => {
            if !is_wal_database(path) {
                return None;
            }
            let wal_path = PathBuf::from(format!("{}-wal", path.display()));
            if fs::metadata(&wal_path).is_ok_and(|meta| meta.len() > 0) {
                return None;
            }
            let uri = sqlite_immutable_uri(path);
            Connection::open_with_flags(uri, flags | OpenFlags::SQLITE_OPEN_URI).ok()
        }
    }?;
    let _ = conn.busy_timeout(Duration::from_millis(50));
    Some(conn)
}

fn parse_antigravity_conversation_db(db_path: &Path) -> Option<ParsedUsage> {
    if !db_path.is_file() {
        return None;
    }
    let db_stamp = file_stamp(db_path)?;
    let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
    let wal_stamp = file_stamp(&wal_path);

    if let Ok(map) = gen_db_cache().lock() {
        if let Some(cached) = map.get(db_path) {
            if cached.db_stamp == db_stamp && cached.wal_stamp == wal_stamp {
                return Some(cached.parsed.clone());
            }
        }
    }

    let conn = open_readonly_sqlite(db_path)?;
    let mut stmt = conn
        .prepare("SELECT data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC")
        .ok()?;
    let rows = stmt
        .query_map([], |row| row.get::<_, Vec<u8>>(0))
        .ok()?;

    let mut by_id: HashMap<String, AiTokenUsage> = HashMap::new();
    let mut covered_steps: HashSet<u64> = HashSet::new();
    let mut covered_request_ids: HashSet<String> = HashSet::new();
    let mut latest_model: Option<String> = None;
    let mut latest_context_used: Option<u64> = None;
    let mut latest_context_max: Option<u64> = None;
    let mut latest_gen_max_step: Option<u64> = None;
    let mut prev_landed_used: Option<u64> = None;
    let mut detected_compactions: u64 = 0;

    let mut latest_tps: Option<f64> = None;
    let mut speed_out_sum: f64 = 0.0;
    let mut speed_dur_sum_ms: f64 = 0.0;
    let mut ttft_sum_ms: f64 = 0.0;
    let mut ttft_count: u64 = 0;
    let mut cost_sum_usd: f64 = 0.0;
    let mut saved_sum_usd: f64 = 0.0;
    let mut has_cost = false;
    let mut row_idx: usize = 0;

    for row in rows {
        let Ok(blob) = row else {
            continue;
        };
        if let Some(gen) = decode_antigravity_generation(&blob) {
            let key = gen.dedup_id.clone().unwrap_or_else(|| format!("row-{row_idx}"));
            let is_new = !by_id.contains_key(&key);
            merge_max(by_id.entry(key).or_default(), &gen.tokens);

            for &step_idx in &gen.step_indices {
                covered_steps.insert(step_idx);
            }
            if let Some(req_id) = &gen.request_id {
                covered_request_ids.insert(req_id.clone());
            }

            let provider_in = gen.fresh_input.saturating_add(gen.cache_read).saturating_add(gen.cache_write);
            let is_landed = provider_in > 0 || (gen.context_max_meta.is_some() && !gen.step_indices.is_empty());
            if is_landed {
                if let Some(name) = &gen.model_name {
                    latest_model = Some(name.clone());
                }
                let used = if provider_in > 0 { Some(provider_in) } else { gen.context_used_meta };
                if let Some(u) = used {
                    if let Some(prev) = prev_landed_used {
                        if prev > 0 && (u as f64) < (prev as f64) * 0.72 && prev.saturating_sub(u) > 30_000 {
                            detected_compactions += 1;
                        }
                    }
                    prev_landed_used = Some(u);
                    latest_context_used = Some(u);
                }
                if let Some(max_t) = gen.context_max_meta {
                    if latest_context_used.map_or(true, |u| u <= max_t) {
                        latest_context_max = Some(max_t);
                    }
                }
                if let Some(&max_step) = gen.step_indices.iter().max() {
                    latest_gen_max_step = Some(latest_gen_max_step.map_or(max_step, |old| old.max(max_step)));
                }
            }

            if is_new {
                if let Some((tps, tps_dur_ms)) = resolve_request_speed(gen.output, gen.ttft_ms, gen.streaming_ms) {
                    latest_tps = Some((tps * 10.0).round() / 10.0);
                    speed_out_sum += gen.output as f64;
                    speed_dur_sum_ms += tps_dur_ms;
                }
                if let Some(ttft) = gen.ttft_ms {
                    if gen.output > 0 && ttft < 300_000.0 {
                        ttft_sum_ms += ttft;
                        ttft_count += 1;
                    }
                }
                let rate_model = gen.model_name.as_deref().or(latest_model.as_deref());
                if let Some((cost, saved)) = estimate_turn_cost_usd(
                    rate_model,
                    gen.fresh_input,
                    gen.cache_read,
                    gen.cache_write,
                    gen.output,
                ) {
                    cost_sum_usd += cost;
                    saved_sum_usd += saved;
                    has_cost = true;
                }
            }
        }
        row_idx += 1;
    }

    // 补充扫描 `steps` 表中 `step_type = 23`（CHECKPOINT），补齐压缩次数与压缩 LLM Token 消耗。
    let mut checkpoint_compactions: u64 = 0;
    let mut latest_checkpoint_step: Option<u64> = None;
    let mut checkpoint_request_count: u64 = 0;
    let mut checkpoint_total = AiTokenUsage::default();

    if let Ok(mut col_stmt) = conn.prepare("PRAGMA table_info(steps)") {
        let cols: Vec<String> = col_stmt
            .query_map([], |row| row.get::<_, String>(1))
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .collect();
        let has_step_type = cols.iter().any(|c| c == "step_type");
        let has_status = cols.iter().any(|c| c == "status");
        let has_payload = cols.iter().any(|c| c == "step_payload");
        if has_step_type {
            let query = format!(
                "SELECT idx, {}, metadata, {} FROM steps WHERE step_type = 23 ORDER BY idx ASC",
                if has_status { "status" } else { "NULL" },
                if has_payload { "step_payload" } else { "NULL" }
            );
            if let Ok(mut cp_stmt) = conn.prepare(&query) {
                if let Ok(cp_rows) = cp_stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, Option<Vec<u8>>>(2)?,
                        row.get::<_, Option<Vec<u8>>>(3)?,
                    ))
                }) {
                    for cp in cp_rows.flatten() {
                        let (idx_i64, status, metadata, payload) = cp;
                        if idx_i64 < 0 {
                            continue;
                        }
                        let step_idx = idx_i64 as u64;
                        let is_compaction = is_compaction_checkpoint(
                            payload.as_deref(),
                            status,
                            has_status,
                            has_payload,
                        );
                        if is_compaction {
                            checkpoint_compactions += 1;
                            if !has_status || status == Some(3) {
                                latest_checkpoint_step = Some(step_idx);
                            }
                        }
                        if covered_steps.contains(&step_idx) {
                            continue;
                        }
                        if let Some(meta_bytes) = metadata.as_deref() {
                            if let Some((req_id, model_enum, fresh, cache_read, cache_write, output, tokens)) =
                                decode_checkpoint_step_usage(meta_bytes)
                            {
                                if let Some(ref rid) = req_id {
                                    if covered_request_ids.contains(rid) {
                                        continue;
                                    }
                                    covered_request_ids.insert(rid.clone());
                                }
                                checkpoint_request_count += 1;
                                checkpoint_total = plus(&checkpoint_total, &tokens);
                                let cp_model = known_antigravity_model_name(model_enum)
                                    .or(latest_model.as_deref());
                                if let Some((cost, saved)) = estimate_turn_cost_usd(
                                    cp_model,
                                    fresh,
                                    cache_read,
                                    cache_write,
                                    output,
                                ) {
                                    cost_sum_usd += cost;
                                    saved_sum_usd += saved;
                                    has_cost = true;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if by_id.is_empty() && checkpoint_request_count == 0 {
        return None;
    }

    let mut total = checkpoint_total;
    for tokens in by_id.values() {
        total = plus(&total, tokens);
    }

    let avg_tps = if speed_dur_sum_ms >= 100.0 && speed_out_sum > 0.0 {
        let v = speed_out_sum * 1000.0 / speed_dur_sum_ms;
        (v > 0.0 && v < 1500.0).then_some((v * 10.0).round() / 10.0)
    } else {
        None
    };
    let avg_ttft_ms = (ttft_count > 0).then_some((ttft_sum_ms / (ttft_count as f64)).round() as u64);
    let compaction_count = checkpoint_compactions.max(detected_compactions);
    let compacted_pending = match (latest_checkpoint_step, latest_gen_max_step) {
        (Some(cp_step), Some(gen_step)) if cp_step > gen_step => Some(true),
        _ => None,
    };

    let telemetry = AgentTelemetry {
        latest_tps,
        avg_tps,
        avg_ttft_ms,
        request_count: (by_id.len() as u64).saturating_add(checkpoint_request_count),
        compaction_count,
        estimated_cost_usd: has_cost.then_some((cost_sum_usd * 10_000.0).round() / 10_000.0),
        cache_saved_usd: (has_cost && saved_sum_usd > 0.0)
            .then_some((saved_sum_usd * 10_000.0).round() / 10_000.0),
        compacted_pending,
    };

    let parsed = ParsedUsage {
        model: latest_model,
        context_used: latest_context_used,
        context_window: latest_context_max,
        total,
        telemetry: Some(telemetry),
    };

    if let Ok(mut map) = gen_db_cache().lock() {
        if map.len() > 32 {
            map.clear();
        }
        map.insert(
            db_path.to_path_buf(),
            CachedGenDb {
                db_stamp,
                wal_stamp,
                parsed: parsed.clone(),
            },
        );
    }

    Some(parsed)
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// settings 里的上下文窗口与思考强度；env 优先于文件里的 effortLevel。
fn settings_values(value: &Value) -> (Option<u64>, Option<String>) {
    let env = value.get("env");
    let window = env
        .and_then(|env| env.get("CLAUDE_CODE_MAX_CONTEXT_TOKENS"))
        .and_then(|raw| raw.as_u64().or_else(|| raw.as_str()?.trim().parse().ok()))
        .filter(|window| *window > 0);
    let effort = env
        .and_then(|env| env.get("CLAUDE_CODE_EFFORT_LEVEL"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            value
                .get("effortLevel")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
        })
        .map(str::to_string);
    (window, effort)
}

/// Claude 配置优先级：项目本地 → 项目共享 → 用户级，先命中的值生效。
fn claude_settings(cwd: Option<&str>) -> (Option<u64>, Option<String>) {
    let mut paths = Vec::new();
    if let Some(cwd) = cwd.filter(|cwd| !cwd.trim().is_empty()) {
        paths.push(Path::new(cwd).join(".claude").join("settings.local.json"));
        paths.push(Path::new(cwd).join(".claude").join("settings.json"));
    }
    if let Ok(dir) = claude_hook_settings::resolve_claude_config_dir(None) {
        paths.push(dir.join("settings.json"));
    }
    let mut window = None;
    let mut effort = None;
    for path in paths {
        let Some(value) = read_json(&path) else { continue };
        let (found_window, found_effort) = settings_values(&value);
        window = window.or(found_window);
        effort = effort.or(found_effort);
    }
    (window, effort)
}

/// 供应商目录里的思考强度：终端启动时无法从命令反查供应商，按模型匹配兜底。
fn catalog_effort(provider: &str, model: Option<&str>) -> Option<String> {
    let model = model?;
    let catalog = ai_catalog_service::catalog().ok()?;
    catalog
        .providers
        .iter()
        .filter(|provider_option| provider_option.agent == provider)
        .flat_map(|provider_option| provider_option.models.iter())
        .find(|option| option.id == model && !option.effort.trim().is_empty())
        .map(|option| option.effort.trim().to_string())
}

/// 没有显式配置时，只对能确定的 Claude 模型给出常见窗口；未知模型不猜，
/// 避免把错误的分母显示成占用率。
fn default_claude_window(model: Option<&str>) -> Option<u64> {
    let model = model?.to_ascii_lowercase();
    if model.contains("[1m]") || model.contains("-1m") {
        return Some(1_000_000);
    }
    if ["claude", "opus", "sonnet", "haiku", "fable", "mythos"]
        .iter()
        .any(|key| model.contains(key))
    {
        return Some(200_000);
    }
    None
}

fn antigravity_model_effort_suffix(model: Option<&str>) -> Option<String> {
    let lower = model?.trim().to_ascii_lowercase();
    for (suffix, level) in [
        ("-xhigh", "xhigh"),
        ("-medium", "medium"),
        ("-high", "high"),
        ("-low", "low"),
        ("-max", "max"),
    ] {
        if lower.ends_with(suffix) {
            return Some(level.to_string());
        }
    }
    None
}

fn resolve_antigravity_effort(launch_effort: Option<&str>, model: Option<&str>) -> Option<String> {
    launch_effort
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_ascii_lowercase())
        .or_else(|| antigravity_model_effort_suffix(model))
}

fn default_antigravity_window(model: Option<&str>, context_used: Option<u64>) -> Option<u64> {
    let lower = model?.to_ascii_lowercase();
    if lower.contains("gemini") {
        return Some(1_000_000);
    }
    if ["claude", "opus", "sonnet", "haiku", "fable", "mythos"]
        .iter()
        .any(|key| lower.contains(key))
    {
        if lower.contains("[1m]")
            || lower.contains("-1m")
            || context_used.is_some_and(|used| used > 200_000)
        {
            return Some(1_000_000);
        }
        return Some(200_000);
    }
    None
}

/// 当前选中终端背后的 Agent 用量；终端尚未绑定 Agent 时返回 None。
pub fn usage(terminal_id: &str) -> Result<Option<TerminalAgentUsage>, String> {
    let launch = llm_provider_service::terminal_launch_config(terminal_id);
    let task_hints = terminal_task_service::launch_hints(terminal_id);
    let Some(location) = terminal_task_service::locate_transcript(terminal_id) else {
        // 绑定已经建立、但 transcript 还没落盘（Claude 首轮对话之前 / Codex 或 agy 刚启动）
        // 或暂时找不到文件时，先用启动配置给状态栏一个快照，避免整条 Agent 信息
        // 在会话最初几秒里消失；用量留空，下一轮轮询会补齐。
        let Some(provider) = terminal_task_service::current_binding(terminal_id)
            .map(|(provider, _)| provider)
            .or_else(|| {
                task_hints
                    .as_ref()
                    .and_then(|hints| hints.provider.clone())
                    .filter(|provider| provider == "antigravity")
            })
        else {
            return Ok(None);
        };
        if provider == "antigravity" {
            let model = task_hints.as_ref().and_then(|hints| hints.model.clone());
            let effort = resolve_antigravity_effort(
                task_hints.as_ref().and_then(|hints| hints.effort.as_deref()),
                model.as_deref(),
            );
            let context_window_tokens = default_antigravity_window(model.as_deref(), None);
            return Ok(Some(TerminalAgentUsage {
                provider,
                model,
                effort,
                context_window_tokens,
                updated_at: chrono::Utc::now().timestamp_millis(),
                ..Default::default()
            }));
        }
        return Ok(Some(TerminalAgentUsage {
            provider,
            model: launch.as_ref().and_then(|config| config.model.clone()),
            effort: launch.as_ref().and_then(|config| config.effort.clone()),
            context_window_tokens: launch.as_ref().and_then(|config| config.context_window),
            updated_at: chrono::Utc::now().timestamp_millis(),
            ..Default::default()
        }));
    };
    let mut parsed = parse_file(&location.path, &location.provider)?;
    let is_antigravity = location.provider == "antigravity";
    if is_antigravity {
        // 对话库 `gen_metadata` + `steps(CHECKPOINT)` 包含完整 Token、真实上下文上限、解码速度与 TTFT。
        if let Some(db_path) = derive_antigravity_conversation_db(&location.path) {
            if let Some(db_usage) = parse_antigravity_conversation_db(&db_path) {
                parsed.total = db_usage.total;
                parsed.telemetry = db_usage.telemetry;
                if db_usage.context_window.is_some() {
                    parsed.context_window = db_usage.context_window;
                }
                if parsed.context_used.is_none() {
                    parsed.context_used = db_usage.context_used;
                }
                if parsed.model.is_none() {
                    parsed.model = db_usage.model;
                }
            }
        }
    }
    let is_claude = location.provider == "claude";
    let model = parsed.model.clone().or_else(|| {
        if is_antigravity {
            task_hints.as_ref().and_then(|hints| hints.model.clone())
        } else {
            launch.as_ref().and_then(|config| config.model.clone())
        }
    });
    let (settings_window, settings_effort) = if is_claude {
        claude_settings(terminal_task_service::current_cwd(terminal_id).as_deref())
    } else {
        (None, None)
    };
    let effort = if is_antigravity {
        resolve_antigravity_effort(
            task_hints.as_ref().and_then(|hints| hints.effort.as_deref()),
            model.as_deref(),
        )
    } else {
        launch
            .as_ref()
            .and_then(|config| config.effort.clone())
            .or(settings_effort)
            .or_else(|| catalog_effort(&location.provider, model.as_deref()))
    };
    let context_window = if is_antigravity {
        parsed
            .context_window
            .or_else(|| default_antigravity_window(model.as_deref(), parsed.context_used))
    } else {
        parsed
            .context_window
            .or_else(|| launch.as_ref().and_then(|config| config.context_window))
            .or(settings_window)
            .or_else(|| if is_claude { default_claude_window(model.as_deref()) } else { None })
    };
    Ok(Some(TerminalAgentUsage {
        provider: location.provider,
        model,
        effort,
        context_used_tokens: parsed.context_used,
        context_window_tokens: context_window,
        total: parsed.total,
        telemetry: parsed.telemetry,
        updated_at: chrono::Utc::now().timestamp_millis(),
    }))
}

