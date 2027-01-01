use super::*;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

pub(crate) struct OrchCell {
    pub data: Mutex<Orchestration>,
    pub persist_lock: Mutex<u64>,
    pub path: PathBuf,
}

static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<OrchCell>>>> = OnceLock::new();

pub(crate) fn registry() -> &'static Mutex<HashMap<String, Arc<OrchCell>>> {
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn directory() -> Result<PathBuf> {
    let path = PathService::require_data_dir()?.join("Orchestrations");
    fs::create_dir_all(&path).map_err(|e| format!("创建编排目录失败：{e}"))?;
    Ok(path)
}

pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 96 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn serialize(o: &Orchestration) -> Result<Vec<u8>> {
    serde_json::to_vec(o).map_err(|e| format!("序列化编排失败：{e}"))
}

#[cfg(test)]
thread_local! {
    static TEST_PERSIST_PLAN: std::cell::Cell<(usize, usize)> = std::cell::Cell::new((0, 0));
}

/// 测试故障注入：先跳过 `skip` 次落盘，再让随后 `fail` 次落盘失败（仅当前线程）。
#[cfg(test)]
pub(crate) fn test_fail_persists_after(skip: usize, fail: usize) {
    TEST_PERSIST_PLAN.with(|plan| plan.set((skip, fail)));
}

#[cfg(test)]
pub(crate) fn test_reset_persist_faults() {
    TEST_PERSIST_PLAN.with(|plan| plan.set((0, 0)));
}

fn persist_cell(cell: &OrchCell, data: &Orchestration) -> Result<()> {
    #[cfg(test)]
    {
        let inject = TEST_PERSIST_PLAN.with(|plan| {
            let (skip, fail) = plan.get();
            if fail == 0 { return false; }
            if skip > 0 {
                plan.set((skip - 1, fail));
                false
            } else {
                plan.set((0, fail - 1));
                true
            }
        });
        if inject {
            return Err("模拟编排落盘失败".to_string());
        }
    }
    let bytes = serialize(data)?;
    let mut last = cell.persist_lock.lock().map_err(|_| "编排持久化锁不可用")?;
    if *last > 0 && data.revision < *last {
        return Ok(());
    }
    crate::services::atomic_file::atomic_write_private(&cell.path, &bytes)
        .map_err(|e| format!("保存编排失败：{e}"))?;
    *last = data.revision;
    Ok(())
}

pub(crate) fn load_cell(id: &str, owner: &str) -> Result<Arc<OrchCell>> {
    if !valid_id(id) {
        return Err("编排不存在".into());
    }
    let path = directory()?.join(format!("{id}.json"));
    if let Some(cell) = registry().lock().map_err(|_| "编排状态不可用")?.get(id).cloned() {
        let data = cell.data.lock().map_err(|_| "编排状态不可用")?;
        if data.owner != owner {
            return Err("编排不存在".into());
        }
        drop(data);
        return Ok(cell);
    }
    let bytes = fs::read(&path).map_err(|_| "编排不存在".to_string())?;
    let data: Orchestration = serde_json::from_slice(&bytes).map_err(|_| "编排文件损坏".to_string())?;
    if data.schema_version != ORCHESTRATION_SCHEMA_VERSION {
        return Err(format!("编排 schemaVersion {} 不受支持，拒绝读取", data.schema_version));
    }
    if data.owner != owner {
        return Err("编排不存在".into());
    }
    index_orchestration(&data);
    let cell = Arc::new(OrchCell {
        data: Mutex::new(data),
        persist_lock: Mutex::new(0),
        path,
    });
    let mut reg = registry().lock().map_err(|_| "编排状态不可用")?;
    Ok(Arc::clone(reg.entry(id.to_string()).or_insert(cell)))
}

pub(crate) fn save_new(mut o: Orchestration) -> Result<Arc<OrchCell>> {
    if o.id.is_empty() || !valid_id(&o.id) {
        return Err("编排 ID 无效".into());
    }
    let now = now_ms();
    if o.created_at == 0 {
        o.created_at = now;
    }
    o.updated_at = now;
    o.revision = o.revision.max(1);
    let path = directory()?.join(format!("{}.json", o.id));
    let cell = Arc::new(OrchCell {
        data: Mutex::new(o.clone()),
        persist_lock: Mutex::new(0),
        path,
    });
    persist_cell(&cell, &o)?;
    registry().lock().map_err(|_| "编排状态不可用")?.insert(o.id.clone(), Arc::clone(&cell));
    index_orchestration(&o);
    super::attempts::mark_reconciled(&o.id);
    Ok(cell)
}

pub(crate) fn touch(o: &mut Orchestration) {
    let now = now_ms();
    o.updated_at = now;
    o.revision = o.revision.saturating_add(1).max(now.max(0) as u64);
}

/// 在编排锁内执行纯内存转移并落盘；失败时回滚内存快照，绝不留下半提交状态。
pub(crate) fn mutate<T>(
    owner: &str,
    id: &str,
    f: impl FnOnce(&mut Orchestration) -> OrchResult<(T, bool)>,
) -> OrchResult<(T, Arc<OrchCell>)> {
    let cell = load_cell(id, owner).map_err(|e| OrchError::new("orchestration_unavailable", e))?;
    let mut data = cell.data.lock().map_err(|_| OrchError::new("orchestration_unavailable", "编排状态不可用"))?;
    let before = data.clone();
    let (value, changed) = match f(&mut data) {
        Ok(outcome) => outcome,
        Err(error) => {
            // 闭包在内存修改后返回业务错误时必须完整回滚，不能留下“内存已改、磁盘未写”的半提交。
            *data = before;
            return Err(error);
        }
    };
    if changed {
        touch(&mut data);
        if let Err(error) = persist_cell(&cell, &data) {
            *data = before;
            return Err(OrchError::new("persist_failed", error));
        }
    }
    drop(data);
    Ok((value, cell))
}

pub(crate) fn snapshot(owner: &str, id: &str) -> OrchResult<Orchestration> {
    let cell = load_cell(id, owner).map_err(|e| OrchError::new("orchestration_unavailable", e))?;
    let data = cell.data.lock().map_err(|_| OrchError::new("orchestration_unavailable", "编排状态不可用"))?;
    Ok(data.clone())
}

/// 列出账号下全部编排（热会话取内存快照，冷文件读盘并登记索引）。
pub(crate) fn list_owner_orchestrations(owner: &str) -> Result<Vec<Orchestration>> {
    let dir = directory()?;
    let mut result = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|s| s.to_str()) else { continue };
        if !valid_id(id) {
            continue;
        }
        seen.insert(id.to_string());
        if let Ok(cell) = load_cell(id, owner) {
            if let Ok(data) = cell.data.lock() {
                result.push(data.clone());
            }
            continue;
        }
    }
    // 还没落盘/仅内存的条目（正常不会出现，防御性补齐）。
    if let Ok(reg) = registry().lock() {
        for (id, cell) in reg.iter() {
            if !seen.contains(id) {
                if let Ok(data) = cell.data.lock() {
                    if data.owner == owner {
                        result.push(data.clone());
                    }
                }
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
pub(crate) fn forget_for_tests() {
    if let Ok(mut reg) = registry().lock() {
        reg.clear();
    }
    if let Ok(mut map) = attempt_index().lock() {
        map.clear();
    }
    super::attempts::forget_reconciled_for_tests();
    test_reset_persist_faults();
}
