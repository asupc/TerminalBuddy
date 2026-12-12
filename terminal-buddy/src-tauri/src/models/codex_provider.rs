//! Codex 通用 API 供应商；密钥在应用数据中加密保存，前端只接收脱敏视图。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::llm_provider::validate_base_url;
use super::profile_validation::reject_control_chars;

pub const CODEX_REASONING_EFFORTS: &[&str] = &[
    "", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

pub const DEFAULT_CODEX_REASONING_EFFORT: &str = "max";

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexModelVariant {
    pub id: String,
    pub effort: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProvider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    /// 可快速启动的模型，按用户配置顺序保存；旧配置自动包含原默认模型。
    #[serde(default)]
    pub models: Vec<String>,
    /// 最近更新的完整模型列表，与快速启动模型分开保存。
    #[serde(default)]
    pub available_models: Vec<String>,
    /// 仅用于读取旧的供应商统一等级，新配置按模型保存。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub model_reasoning_efforts: BTreeMap<String, String>,
    /// 快速启动项按配置顺序保存，同一模型可以有多个推理档位。
    #[serde(default)]
    pub model_variants: Vec<CodexModelVariant>,
    /// 0 表示使用 Codex / 模型默认值。
    #[serde(default)]
    pub context_window: u32,
    #[serde(default)]
    pub auto_compact_token_limit: u32,
    /// 仅保留用于兼容已保存的 codex_providers.json 与旧版远程客户端，不再写入 config.toml 或命令行参数。
    #[serde(default = "default_true")]
    pub disable_response_storage: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProviderFile {
    #[serde(default)]
    pub providers: Vec<CodexProvider>,
    #[serde(default)]
    pub current_provider_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProviderInput {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// 编辑时留空沿用已保存密钥。
    #[serde(default)]
    pub api_key: Option<String>,
    pub model: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub available_models: Option<Vec<String>>,
    /// 兼容旧客户端输入；未配置的模型默认使用 MAX。
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub model_reasoning_efforts: BTreeMap<String, String>,
    #[serde(default)]
    pub model_variants: Option<Vec<CodexModelVariant>>,
    #[serde(default)]
    pub default_model_effort: Option<String>,
    #[serde(default)]
    pub context_window: u32,
    #[serde(default)]
    pub auto_compact_token_limit: u32,
    /// 仅保留用于兼容旧版远程客户端，不再写入 config.toml 或命令行参数。
    #[serde(default = "default_true")]
    pub disable_response_storage: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProviderView {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub key_set: bool,
    pub key_tail: String,
    pub model: String,
    pub models: Vec<String>,
    pub available_models: Vec<String>,
    pub model_reasoning_efforts: BTreeMap<String, String>,
    pub model_variants: Vec<CodexModelVariant>,
    pub context_window: u32,
    pub auto_compact_token_limit: u32,
    /// 仅保留用于兼容旧版前端字段，不再写入 config.toml 或命令行参数。
    pub disable_response_storage: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexProviderState {
    pub providers: Vec<CodexProviderView>,
    pub active_provider_id: Option<String>,
    pub config_dir: String,
    pub config_error: Option<String>,
}

fn normalize_model_id(id: &str) -> Result<String, String> {
    let id = id.trim();
    if id.is_empty() || id.len() > 256 || id.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("模型 ID 不能为空、不能超过 256 字节，且不能包含空白或控制字符".to_string());
    }
    Ok(id.to_string())
}

fn normalize_effort(effort: &str) -> Result<String, String> {
    let effort = effort.trim();
    if !CODEX_REASONING_EFFORTS.contains(&effort) {
        return Err("Codex 推理等级无效".to_string());
    }
    Ok(effort.to_string())
}

pub fn normalize_available_models(ids: Vec<String>) -> Result<Vec<String>, String> {
    if ids.len() > 10000 {
        return Err("模型列表不能超过 10000 个模型".to_string());
    }
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    for id in ids {
        let id = normalize_model_id(&id)?;
        if seen.insert(id.clone()) { models.push(id); }
    }
    Ok(models)
}

impl CodexProviderInput {
    pub fn validate(self, previous_key: Option<&str>) -> Result<(CodexProvider, String), String> {
        let name = self.name.trim().to_string();
        if name.is_empty() || name.chars().count() > 80 {
            return Err("供应商名称不能为空，且不能超过 80 个字符".to_string());
        }
        reject_control_chars("供应商名称", &name)?;
        let base_url = validate_base_url(&self.base_url)?;
        let model = normalize_model_id(&self.model)?;
        let variant_count = self.model_variants.as_ref().map_or(self.models.len(), Vec::len);
        if variant_count > 200 {
            return Err("每个供应商最多配置 200 个启动项".to_string());
        }
        let variants = self.model_variants.unwrap_or_else(|| {
            let mut ids = self.models;
            // 旧客户端未带上默认模型时补到首位。
            if !ids.iter().any(|id| id.trim() == model) {
                ids.insert(0, model.clone());
            }
            ids.into_iter().map(|id| {
                let effort = self.model_reasoning_efforts.get(id.trim())
                    .map(String::as_str)
                    .or(self.reasoning_effort.as_deref())
                    .unwrap_or(DEFAULT_CODEX_REASONING_EFFORT);
                CodexModelVariant { id, effort: effort.to_string() }
            }).collect()
        });
        let mut model_variants = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut models = Vec::new();
        let mut model_reasoning_efforts = BTreeMap::new();
        for variant in variants {
            let variant = CodexModelVariant {
                id: normalize_model_id(&variant.id)?,
                effort: normalize_effort(&variant.effort)?,
            };
            if !model_reasoning_efforts.contains_key(&variant.id) {
                models.push(variant.id.clone());
                model_reasoning_efforts.insert(variant.id.clone(), variant.effort.clone());
            }
            if seen.insert(variant.clone()) {
                model_variants.push(variant);
            }
        }
        if !model_reasoning_efforts.contains_key(&model) {
            return Err("请从已配置的启动项中选择默认模型".to_string());
        }
        if let Some(default_effort) = self.default_model_effort {
            let effort = normalize_effort(&default_effort)?;
            if !model_variants.iter().any(|item| item.id == model && item.effort == effort) {
                return Err("请从已配置的启动项中选择默认推理档位".to_string());
            }
            model_reasoning_efforts.insert(model.clone(), effort);
        }
        if self.context_window > 0 && self.auto_compact_token_limit > self.context_window {
            return Err("自动压缩阈值不能大于上下文窗口".to_string());
        }
        let key = self
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .or(previous_key)
            .filter(|key| !key.is_empty())
            .ok_or_else(|| "请输入 API 密钥；编辑时可留空沿用已保存的密钥".to_string())?
            .to_string();
        if key.len() > 8192 || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err("API 密钥不能超过 8192 字节，且不能包含空白或控制字符".to_string());
        }
        Ok((
            CodexProvider {
                id: self.id.trim().to_string(),
                name,
                base_url,
                api_key: String::new(),
                model,
                models,
                available_models: normalize_available_models(self.available_models.unwrap_or_default())?,
                reasoning_effort: None,
                model_reasoning_efforts,
                model_variants,
                context_window: self.context_window,
                auto_compact_token_limit: self.auto_compact_token_limit,
                disable_response_storage: self.disable_response_storage,
                created_at: String::new(),
                updated_at: String::new(),
            },
            key,
        ))
    }
}

impl CodexProvider {
    /// 按配置顺序返回模型；旧数据缺默认模型时补到首位。
    pub fn model_ids(&self) -> Vec<String> {
        let mut ids = self.models.clone();
        if !ids.iter().any(|id| id == &self.model) {
            ids.insert(0, self.model.clone());
        }
        ids
    }

    pub fn model_reasoning_effort(&self, model_id: &str) -> &str {
        self.model_reasoning_efforts.get(model_id)
            .map(String::as_str)
            .or(self.reasoning_effort.as_deref())
            .unwrap_or(DEFAULT_CODEX_REASONING_EFFORT)
    }

    /// 旧启动引用省略档位，继续使用该模型原有的默认档位。
    pub fn launch_effort<'a>(&'a self, model_id: &str, requested: Option<&'a str>) -> Result<&'a str, String> {
        if self.model != model_id && !self.models.iter().any(|id| id == model_id) {
            return Err("Codex 模型已从供应商配置中移除，请重新选择模型启动".to_string());
        }
        let default = self.model_reasoning_effort(model_id);
        let effort = requested.unwrap_or(default);
        if !CODEX_REASONING_EFFORTS.contains(&effort) {
            return Err("Codex 推理等级无效，请重新保存供应商配置".to_string());
        }
        if effort != default && !self.model_variants.iter().any(|variant| variant.id == model_id && variant.effort == effort) {
            return Err("Codex 推理档位已从供应商配置中移除，请重新选择模型启动".to_string());
        }
        Ok(effort)
    }

    pub fn to_view(&self, key: &str) -> CodexProviderView {
        // 短密钥不展示，避免末四位等于完整密钥。
        let key_tail = if key.chars().count() > 4 {
            key.chars()
                .rev()
                .take(4)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect()
        } else {
            String::new()
        };
        let models = self.model_ids();
        let model_reasoning_efforts: BTreeMap<_, _> = models.iter()
            .map(|id| (id.clone(), self.model_reasoning_effort(id).to_string()))
            .collect();
        let model_variants = if self.model_variants.is_empty() {
            models.iter().map(|id| CodexModelVariant {
                id: id.clone(),
                effort: self.model_reasoning_effort(id).to_string(),
            }).collect()
        } else {
            self.model_variants.clone()
        };
        CodexProviderView {
            id: self.id.clone(),
            name: self.name.clone(),
            base_url: self.base_url.clone(),
            key_set: !key.is_empty(),
            key_tail,
            model: self.model.clone(),
            models,
            available_models: self.available_models.clone(),
            model_reasoning_efforts,
            model_variants,
            context_window: self.context_window,
            auto_compact_token_limit: self.auto_compact_token_limit,
            disable_response_storage: self.disable_response_storage,
        }
    }
}
