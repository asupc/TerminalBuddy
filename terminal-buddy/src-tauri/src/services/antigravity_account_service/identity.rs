use super::*;

/// 尝试将 agy 落盘的原始文本解析为 JSON Map（兼容纯 JSON 或 base64 包装的 JSON）。
pub(super) fn parse_raw_payload_to_map(raw: &str) -> Option<Map<String, Value>> {
    let trimmed = raw.trim();
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
        return Some(map);
    }
    if let Ok(decoded) = STANDARD
        .decode(trimmed)
        .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
        .or_else(|_| URL_SAFE.decode(trimmed))
    {
        if let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(&decoded) {
            return Some(map);
        }
    }
    None
}

pub(super) fn find_string_recursive(value: &Value, keys: &[&str]) -> Option<String> {
    match value {
        Value::Object(map) => {
            for key in keys {
                if let Some(s) = map.get(*key).and_then(Value::as_str).map(str::trim) {
                    if !s.is_empty() {
                        return Some(s.to_string());
                    }
                }
            }
            for child in map.values() {
                if let Some(found) = find_string_recursive(child, keys) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(items) => items
            .iter()
            .find_map(|item| find_string_recursive(item, keys)),
        _ => None,
    }
}

pub(super) fn extract_embedded_jwt(raw: &str) -> Option<String> {
    for part in raw.split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '{' | '}' | ',' | ':')) {
        if part.starts_with("eyJ") && looks_like_jwt(part) {
            return Some(part.to_string());
        }
    }
    None
}

pub(super) fn normalize_token_input(
    raw: &str,
    client_id: Option<&str>,
    client_secret: Option<&str>,
) -> Result<Map<String, Value>> {
    let trimmed = raw.trim();
    let mut obj = if trimmed.starts_with('{') {
        let value: Value = serde_json::from_str(trimmed)
            .map_err(|_| "授权 Token JSON 格式无效，请检查是否完整复制".to_string())?;
        let map = value
            .as_object()
            .ok_or_else(|| "授权 Token JSON 必须是对象格式".to_string())?;
        let mut normalized = map.clone();
        for (camel, snake) in [
            ("accessToken", "access_token"),
            ("refreshToken", "refresh_token"),
            ("idToken", "id_token"),
            ("tokenType", "token_type"),
            ("clientId", "client_id"),
            ("clientSecret", "client_secret"),
        ] {
            if !normalized.contains_key(snake) {
                if let Some(v) = normalized.get(camel).cloned() {
                    normalized.insert(snake.into(), v);
                }
            }
        }
        normalized
    } else if looks_like_jwt(trimmed) {
        let mut map = Map::new();
        map.insert("id_token".into(), Value::String(trimmed.to_string()));
        map
    } else if trimmed.starts_with("1//") {
        let mut map = Map::new();
        map.insert("refresh_token".into(), Value::String(trimmed.to_string()));
        map.insert("token_type".into(), Value::String("Bearer".into()));
        map
    } else {
        let mut map = Map::new();
        map.insert("access_token".into(), Value::String(trimmed.to_string()));
        map.insert("token_type".into(), Value::String("Bearer".into()));
        map
    };

    if let Some(cid) = client_id.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("client_id".into(), Value::String(cid.to_string()));
    }
    if let Some(csec) = client_secret.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("client_secret".into(), Value::String(csec.to_string()));
    }
    if !obj.contains_key("token_type") {
        obj.insert("token_type".into(), Value::String("Bearer".into()));
    }

    let root_val = Value::Object(obj.clone());
    let has_any = find_string_recursive(
        &root_val,
        &[
            "access_token",
            "accessToken",
            "refresh_token",
            "refreshToken",
            "id_token",
            "idToken",
        ],
    )
    .is_some();
    if !has_any {
        return Err("Token 内容中未包含 access_token、refresh_token 或 id_token".into());
    }
    Ok(obj)
}

pub(super) fn looks_like_jwt(s: &str) -> bool {
    let mut parts = s.split('.');
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some(a), Some(b), Some(c), None) if !a.is_empty() && !b.is_empty() && !c.is_empty()
    )
}

/// 解析账号信息（严格只用本地 JWT/缓存与 Google OAuth/UserInfo，绝不调用任何 LLM 接口）。
/// `strict`: 手动 Token 录入时为 `true`（必须能解析出身份或有效 Token）；
/// `agy acp --login` 原生换票成功时为 `false`（即便 UserInfo 受限也允许按别名完成保存）。
pub(super) async fn resolve_identity_from_payload(
    raw_payload: &str,
    token_obj: Option<&mut Map<String, Value>>,
    auth_state_raw: Option<&str>,
    strict: bool,
) -> Result<AccountIdentity> {
    let mut identity = AccountIdentity::default();

    // 1. 优先从 agy 自身写入的 acp-auth-state.json 中读取身份信息（零网络请求）
    if let Some(state_str) = auth_state_raw {
        if let Ok(state_val) = serde_json::from_str::<Value>(state_str) {
            merge_identity(
                &mut identity,
                AccountIdentity {
                    email: find_string_recursive(&state_val, &["email", "accountEmail", "userEmail"])
                        .unwrap_or_default(),
                    name: find_string_recursive(&state_val, &["name", "displayName", "userName"])
                        .unwrap_or_default(),
                    picture: find_string_recursive(&state_val, &["picture", "avatarUrl"])
                        .unwrap_or_default(),
                    subject: find_string_recursive(&state_val, &["sub", "subject", "accountId"])
                        .unwrap_or_default(),
                },
            );
        }
    }

    // 2. 从 JSON 字段与内嵌 JWT `id_token` 本地解码（零网络请求）
    let mut access_token: Option<String> = None;
    if let Some(obj) = token_obj.as_deref() {
        let val = Value::Object(obj.clone());
        merge_identity(
            &mut identity,
            AccountIdentity {
                email: find_string_recursive(&val, &["email", "accountEmail", "userEmail"])
                    .unwrap_or_default(),
                name: find_string_recursive(&val, &["name", "displayName"]).unwrap_or_default(),
                picture: find_string_recursive(&val, &["picture", "avatarUrl"]).unwrap_or_default(),
                subject: find_string_recursive(&val, &["sub", "subject"]).unwrap_or_default(),
            },
        );
        if let Some(id_tok) = find_string_recursive(&val, &["id_token", "idToken"]) {
            if let Some(decoded) = decode_jwt_identity(&id_tok) {
                merge_identity(&mut identity, decoded);
            }
        }
        access_token = find_string_recursive(&val, &["access_token", "accessToken"]);
    }
    if identity.email.is_empty() {
        if let Some(jwt) = extract_embedded_jwt(raw_payload) {
            if let Some(decoded) = decode_jwt_identity(&jwt) {
                merge_identity(&mut identity, decoded);
            }
        }
    }

    // 3. 若仍缺少邮箱或头像且有 access_token，调用标准 Google UserInfo（不触发任何 LLM 调用）
    if (identity.email.is_empty() || identity.name.is_empty()) && access_token.is_some() {
        let at = access_token.unwrap();
        match fetch_google_userinfo(&at).await {
            Ok(remote) => merge_identity(&mut identity, remote),
            Err(err) => {
                if let Some(obj) = token_obj {
                    if let Ok(Some(refreshed)) = try_refresh_google_token(obj).await {
                        if let Some(id_tok) = refreshed.get("id_token").and_then(Value::as_str) {
                            if let Some(decoded) = decode_jwt_identity(id_tok) {
                                merge_identity(&mut identity, decoded);
                            }
                        }
                        if let Some(new_at) = refreshed.get("access_token").and_then(Value::as_str) {
                            if let Ok(remote) = fetch_google_userinfo(new_at).await {
                                merge_identity(&mut identity, remote);
                            }
                        }
                    } else if strict && identity.email.is_empty() {
                        return Err(format!("无法通过授权 Token 获取 Google 账号信息：{err}"));
                    }
                } else if strict && identity.email.is_empty() {
                    return Err(format!("无法通过授权 Token 获取 Google 账号信息：{err}"));
                }
            }
        }
    } else if identity.email.is_empty() {
        if let Some(obj) = token_obj {
            if let Ok(Some(refreshed)) = try_refresh_google_token(obj).await {
                if let Some(id_tok) = refreshed.get("id_token").and_then(Value::as_str) {
                    if let Some(decoded) = decode_jwt_identity(id_tok) {
                        merge_identity(&mut identity, decoded);
                    }
                }
                if let Some(new_at) = refreshed.get("access_token").and_then(Value::as_str) {
                    if let Ok(remote) = fetch_google_userinfo(new_at).await {
                        merge_identity(&mut identity, remote);
                    }
                }
            } else if strict {
                return Err(
                    "仅提供 refresh_token 且缺少 OAuth client_id 时无法单独拉取账号信息；请粘贴完整的 antigravity-oauth-token JSON，或直接使用「浏览器 OAuth 登录」"
                        .into(),
                );
            }
        }
    }

    if strict && identity.email.is_empty() && identity.name.is_empty() {
        return Err("未能从授权 Token 中解析出账号邮箱或名称，请检查 Token 是否有效".into());
    }
    Ok(identity)
}

pub(super) fn merge_identity(target: &mut AccountIdentity, incoming: AccountIdentity) {
    if !incoming.email.is_empty() {
        target.email = incoming.email;
    }
    if !incoming.name.is_empty() {
        target.name = incoming.name;
    }
    if !incoming.picture.is_empty() {
        target.picture = incoming.picture;
    }
    if !incoming.subject.is_empty() {
        target.subject = incoming.subject;
    }
}

pub(super) fn decode_jwt_identity(jwt: &str) -> Option<AccountIdentity> {
    let payload_b64 = jwt.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .or_else(|_| URL_SAFE.decode(payload_b64))
        .ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let email = value["email"].as_str().unwrap_or("").trim().to_string();
    let name = value["name"].as_str().unwrap_or("").trim().to_string();
    let picture = value["picture"].as_str().unwrap_or("").trim().to_string();
    let subject = value["sub"].as_str().unwrap_or("").trim().to_string();
    if email.is_empty() && name.is_empty() && subject.is_empty() {
        return None;
    }
    Some(AccountIdentity {
        email,
        name,
        picture,
        subject,
    })
}

pub(super) async fn fetch_google_userinfo(access_token: &str) -> Result<AccountIdentity> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败：{e}"))?;

    let mut last_err = String::new();
    for url in GOOGLE_USERINFO_URLS {
        match client.get(*url).bearer_auth(access_token).send().await {
            Ok(resp) if resp.status().is_success() => {
                let body: Value = resp
                    .json()
                    .await
                    .map_err(|e| format!("解析 Google UserInfo 响应失败：{e}"))?;
                return Ok(AccountIdentity {
                    email: body["email"].as_str().unwrap_or("").trim().to_string(),
                    name: body["name"].as_str().unwrap_or("").trim().to_string(),
                    picture: body["picture"].as_str().unwrap_or("").trim().to_string(),
                    subject: body["sub"]
                        .as_str()
                        .or_else(|| body["id"].as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                });
            }
            Ok(resp) => {
                last_err = format!("Google UserInfo 返回状态码 {}", resp.status());
            }
            Err(e) => {
                last_err = format!("请求 Google UserInfo 失败：{e}");
            }
        }
    }
    Err(last_err)
}

pub(super) async fn try_refresh_google_token(token_obj: &mut Map<String, Value>) -> Result<Option<Value>> {
    let val = Value::Object(token_obj.clone());
    let Some(refresh_token) = find_string_recursive(&val, &["refresh_token", "refreshToken"])
    else {
        return Ok(None);
    };
    let Some(client_id) = find_string_recursive(&val, &["client_id", "clientId"]) else {
        return Ok(None);
    };
    let mut form = vec![
        ("grant_type".to_string(), "refresh_token".to_string()),
        ("refresh_token".to_string(), refresh_token),
        ("client_id".to_string(), client_id),
    ];
    if let Some(secret) = find_string_recursive(&val, &["client_secret", "clientSecret"]) {
        form.push(("client_secret".to_string(), secret));
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败：{e}"))?;
    let resp = client
        .post(GOOGLE_TOKEN_URL)
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("刷新 Google OAuth Token 失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Google OAuth Token 刷新失败（HTTP {}）", resp.status()));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 Google OAuth Token 响应失败：{e}"))?;
    if let Some(at) = body["access_token"].as_str() {
        token_obj.insert("access_token".into(), Value::String(at.to_string()));
    }
    if let Some(id_tok) = body["id_token"].as_str() {
        token_obj.insert("id_token".into(), Value::String(id_tok.to_string()));
    }
    if let Some(exp_in) = body["expires_in"].as_i64() {
        let expiry = (Utc::now() + chrono::Duration::seconds(exp_in)).to_rfc3339();
        token_obj.insert("expiry".into(), Value::String(expiry));
    }
    Ok(Some(body))
}

pub(super) fn token_hint(raw_payload: &str, token_obj: Option<&Map<String, Value>>) -> String {
    let source = token_obj
        .and_then(|m| {
            let val = Value::Object(m.clone());
            find_string_recursive(
                &val,
                &[
                    "refresh_token",
                    "refreshToken",
                    "access_token",
                    "accessToken",
                    "id_token",
                    "idToken",
                ],
            )
        })
        .unwrap_or_else(|| raw_payload.trim().to_string());
    let chars: Vec<char> = source.chars().collect();
    if chars.len() <= 8 {
        return "••••".into();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

pub(super) fn upsert_account_record(
    explicit_id: Option<&str>,
    alias_input: Option<&str>,
    identity: &AccountIdentity,
    token_raw: &str,
    token_obj: Option<&Map<String, Value>>,
    auth_state_raw: Option<&str>,
    auth_source: &str,
) -> Result<AntigravityAccountState> {
    let encrypted = encrypt_secret_field(token_raw)?;
    let has_refresh = token_obj
        .map(|m| {
            let val = Value::Object(m.clone());
            find_string_recursive(&val, &["refresh_token", "refreshToken"]).is_some()
        })
        .unwrap_or(auth_source == "oauth");
    let hint = token_hint(token_raw, token_obj);
    let now = Utc::now().to_rfc3339();

    let _guard = store_lock().lock().map_err(|_| "账号存储锁不可用")?;
    let path = store_path()?;
    let mut store = load_store_from(&path)?;

    let existing_idx = explicit_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|id| store.accounts.iter().position(|a| a.id == id))
        .or_else(|| {
            if !identity.subject.is_empty() {
                store.accounts.iter().position(|a| a.subject == identity.subject)
            } else {
                None
            }
        })
        .or_else(|| {
            if !identity.email.is_empty() {
                store
                    .accounts
                    .iter()
                    .position(|a| a.email.eq_ignore_ascii_case(&identity.email))
            } else {
                None
            }
        });

    let default_alias = if !identity.name.is_empty() {
        identity.name.clone()
    } else if !identity.email.is_empty() {
        identity.email.clone()
    } else {
        format!("Antigravity 账号 {}", store.accounts.len() + 1)
    };

    let account_id = if let Some(idx) = existing_idx {
        let rec = &mut store.accounts[idx];
        if let Some(a) = alias_input.map(str::trim).filter(|s| !s.is_empty()) {
            rec.alias = a.to_string();
        } else if rec.alias.trim().is_empty() {
            rec.alias = default_alias;
        }
        if !identity.email.is_empty() {
            rec.email = identity.email.clone();
        }
        if !identity.name.is_empty() {
            rec.name = identity.name.clone();
        }
        if !identity.picture.is_empty() {
            rec.picture = identity.picture.clone();
        }
        if !identity.subject.is_empty() {
            rec.subject = identity.subject.clone();
        }
        rec.auth_source = auth_source.to_string();
        rec.encrypted_token_json = encrypted;
        rec.has_refresh_token = has_refresh;
        rec.token_hint = hint;
        rec.updated_at = now;
        rec.id.clone()
    } else {
        let id = Uuid::new_v4().to_string();
        let alias = alias_input
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(default_alias);
        store.accounts.push(AntigravityAccountRecord {
            id: id.clone(),
            alias,
            email: identity.email.clone(),
            name: identity.name.clone(),
            picture: identity.picture.clone(),
            subject: identity.subject.clone(),
            auth_source: auth_source.to_string(),
            encrypted_token_json: encrypted,
            has_refresh_token: has_refresh,
            token_hint: hint,
            updated_at: now,
            plan_tier: None,
        });
        id
    };

    save_store_to(&path, &store)?;
    if let Ok(root) = profiles_root() {
        let profile_dir = root.join(sanitize_account_dir_name(&account_id));
        let _ = materialize_profile_dir(&profile_dir, token_raw, auth_state_raw);
    }
    Ok(to_state(&store))
}


