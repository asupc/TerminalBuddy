use serde::Serialize;
use std::fs;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    last_modified: u64,
    size: u64,
    is_dir: bool,
}

fn should_exclude(name: &str, patterns: Option<&Vec<String>>) -> bool {
    if let Some(pats) = patterns {
        for pattern in pats {
            if pattern.starts_with("**/*.") {
                // **/*.ext -> match files ending with .ext
                let suffix = &pattern[3..]; // "*.ext"
                if name.ends_with(&suffix[1..]) {
                    // ".ext"
                    return true;
                }
            } else if pattern.starts_with('*') {
                // *.ext -> match files ending with .ext
                let suffix = &pattern[1..]; // ".ext"
                if name.ends_with(suffix) {
                    return true;
                }
            } else {
                // Exact name match
                if name == pattern {
                    return true;
                }
            }
        }
    }
    false
}

#[derive(Serialize)]
pub struct FileNode {
    name: String,
    path: String,
    is_directory: bool,
    size: u64,
    last_modified: u64,
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn list_directory(
    path: String,
    exclusions: Option<Vec<String>>,
) -> Result<Vec<FileNode>, String> {
    let entries = fs::read_dir(&path).map_err(|e| format!("Failed to read directory: {}", e))?;

    let mut nodes: Vec<FileNode> = entries
        .filter_map(|entry| {
            entry.ok().map(|e| {
                let file_path = e.path();
                let name = e.file_name().to_string_lossy().to_string();
                if should_exclude(&name, exclusions.as_ref()) {
                    return None;
                }
                let meta = e.metadata().ok();
                let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                let last_modified = meta
                    .as_ref()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                Some(FileNode {
                    name,
                    path: file_path.to_string_lossy().to_string(),
                    // 复用界面所需的元数据，避免 Path::is_dir 再次查询文件系统。
                    is_directory: meta.as_ref().map(|m| m.is_dir()).unwrap_or(false),
                    size,
                    last_modified,
                })
            })
        })
        .flatten()
        .collect();

    // Sort: directories first, then files, both alphabetically
    nodes.sort_by_cached_key(|node| (!node.is_directory, node.name.to_lowercase()));

    Ok(nodes)
}

#[cfg_attr(feature = "desktop", tauri::command)]
#[cfg(all(feature = "desktop", windows))]
pub fn open_path(path: String) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show_cmd: i32,
        ) -> *mut std::ffi::c_void;
    }

    let operation: Vec<u16> = std::ffi::OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let file: Vec<u16> = std::ffi::OsStr::new(&path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let lower = path.trim().to_ascii_lowercase();
    let is_url = lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:");
    let directory: Vec<u16> = if is_url {
        Vec::new()
    } else {
        std::path::Path::new(&path)
            .parent()
            .map(|p| {
                std::ffi::OsStr::new(p)
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect()
            })
            .unwrap_or_default()
    };

    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            ptr::null(),
            if directory.is_empty() {
                ptr::null()
            } else {
                directory.as_ptr()
            },
            1, // SW_SHOWNORMAL
        )
    };

    // ShellExecuteW returns a value > 32 on success
    if result as isize <= 32 {
        return Err(format!("Failed to open: {}", path));
    }

    Ok(())
}

#[cfg_attr(feature = "desktop", tauri::command)]
#[cfg(all(feature = "desktop", windows))]
pub fn open_in_explorer(path: String) -> Result<(), String> {
    // Launch explorer.exe directly via ShellExecuteW. We deliberately do NOT use
    // std::process::Command here: Rust's Command applies CRT argument escaping,
    // which corrupts Windows paths (trailing backslashes, the "/select,\"...\""
    // form) and makes Explorer open the wrong folder. ShellExecuteW's lpParameters
    // is passed verbatim to the target program, so explorer.exe receives the path
    // exactly as built below.
    //
    // We always launch explorer.exe (rather than relying on the "explore" shell
    // verb) because that verb is not guaranteed to be registered on every system,
    // and a missing verb makes ShellExecuteW fail silently.
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show_cmd: i32,
        ) -> *mut std::ffi::c_void;
    }

    let path = path.replace('/', "\\");

    // Build the parameter string explorer.exe expects:
    //   - directory          -> just the path
    //   - existing file      -> /select,"<path>"  (highlights the file in its folder)
    //   - missing path       -> the parent directory (best-effort)
    let params: String = {
        if fs::metadata(&path).map_or(false, |m| m.is_dir()) {
            path
        } else if fs::metadata(&path).is_ok() {
            format!("/select,\"{}\"", path)
        } else {
            // 路径不存在时逐级向上查找最近的存在的父目录，
            // 避免传入不存在的路径让 Explorer 打开到无关的默认位置（如文档目录）。
            let mut current = std::path::Path::new(&path).parent();
            let mut found = None;
            while let Some(candidate) = current {
                if candidate.as_os_str().is_empty() {
                    break;
                }
                if fs::metadata(candidate).map_or(false, |m| m.is_dir()) {
                    found = Some(candidate.to_string_lossy().into_owned());
                    break;
                }
                current = candidate.parent();
            }
            match found {
                Some(dir) => dir,
                None => return Err(format!("Path not found: {}", path)),
            }
        }
    };

    let file_wide: Vec<u16> = std::ffi::OsStr::new("explorer.exe")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let params_wide: Vec<u16> = std::ffi::OsStr::new(&params)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            ptr::null(), // default verb ("open")
            file_wide.as_ptr(),
            params_wide.as_ptr(),
            ptr::null(),
            1, // SW_SHOWNORMAL
        )
    };

    // ShellExecuteW returns a value > 32 on success
    if result as isize <= 32 {
        return Err(format!(
            "Failed to open explorer (code {}): {}",
            result as isize, params
        ));
    }

    Ok(())
}

// ── 非 Windows 桌面端：用 xdg-open 打开文件/目录 ─────────────────────────────

#[cfg_attr(feature = "desktop", tauri::command)]
#[cfg(all(feature = "desktop", not(windows)))]
pub fn open_path(path: String) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to open: {}", e))
}

#[cfg_attr(feature = "desktop", tauri::command)]
#[cfg(all(feature = "desktop", not(windows)))]
pub fn open_in_explorer(path: String) -> Result<(), String> {
    // 非 Windows 没有 Explorer 的 /select 语义，退化为打开目标所在目录。
    let target = std::path::Path::new(&path)
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(std::path::Path::new(&path));
    std::process::Command::new("xdg-open")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to open directory: {}", e))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn delete_path(path: String) -> Result<(), String> {
    let meta = fs::symlink_metadata(&path).map_err(|e| format!("Failed to access: {}", e))?;
    if meta.file_type().is_symlink() {
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileTypeExt;
            if meta.file_type().is_symlink_dir() {
                fs::remove_dir(&path).map_err(|e| format!("Failed to delete symlink: {}", e))?;
                return Ok(());
            }
        }
        fs::remove_file(&path).map_err(|e| format!("Failed to delete symlink: {}", e))?;
        return Ok(());
    }
    if meta.is_dir() {
        fs::remove_dir_all(&path).map_err(|e| format!("Failed to delete directory: {}", e))?;
    } else {
        fs::remove_file(&path).map_err(|e| format!("Failed to delete file: {}", e))?;
    }
    Ok(())
}

/// Windows 保留设备名：即使带扩展名也会被系统当成设备解析，不能用作文件名。
const WINDOWS_RESERVED_NAMES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// 校验重命名目标：只接受同目录下的单个文件名。
///
/// `rename_path` 不承担移动文件的职责，因此任何路径分隔符、父目录组件、
/// 盘符 / UNC 前缀都必须被拒绝；如果将来需要移动，应新增独立 command 并单独
/// 设计权限与覆盖策略。纯函数，便于单元测试。
fn validate_new_file_name(new_name: &str) -> Result<&str, String> {
    if new_name.is_empty() {
        return Err("新名称不能为空。".to_string());
    }
    if new_name.contains('/') || new_name.contains('\\') {
        return Err(
            "新名称不能包含路径分隔符 / 或 \\：重命名只修改当前条目的名称，不能移动到其他目录。"
                .to_string(),
        );
    }
    // 必须恰好解析出一个普通组件，从而排除绝对路径、盘符 / UNC 前缀、`.` 和 `..`。
    let mut components = std::path::Path::new(new_name).components();
    let name = match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(name)), None) => name
            .to_str()
            .ok_or_else(|| "新名称包含无法识别的字符。".to_string())?,
        _ => {
            return Err(
                "新名称必须是单个文件名，不能是绝对路径、盘符、UNC 路径、「.」或「..」。"
                    .to_string(),
            )
        }
    };
    if let Some(invalid) = name
        .chars()
        .find(|c| c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return Err(format!(
            "新名称不能包含字符 {:?}，请去掉后重试。",
            invalid
        ));
    }
    if name.ends_with(' ') || name.ends_with('.') {
        return Err("Windows 不允许文件名以空格或点结尾，请去掉结尾的空格或点。".to_string());
    }
    let stem = name.split('.').next().unwrap_or(name);
    if WINDOWS_RESERVED_NAMES
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
    {
        return Err(format!(
            "「{}」是 Windows 保留设备名，不能用作文件名，请换一个名称。",
            stem
        ));
    }
    Ok(name)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn rename_path(path: String, new_name: String) -> Result<(), String> {
    let source = std::path::Path::new(&path);
    let name = validate_new_file_name(&new_name)?;
    // 保持源路径的 parent 不变：目标只能落在同一目录下。
    let parent = source
        .parent()
        .ok_or("无法定位所在目录，请确认选中的是具体文件或文件夹。")?;
    let new_path = parent.join(name);
    // 仅改大小写属于合法重命名，不能被「已存在」挡下；但必须确认目标与源
    // 是同一个文件。用 canonicalize 判断可同时覆盖 Windows 的大小写不敏感
    // 与 Linux 上「a / A 是两个文件」的差异（旧实现用 ASCII 折叠，既漏掉
    // Unicode 大小写，又会在 Linux 上误放行覆盖）。
    let same_file = new_path.exists()
        && matches!(
            (std::fs::canonicalize(source), std::fs::canonicalize(&new_path)),
            (Ok(a), Ok(b)) if a == b
        );
    if !same_file && new_path.exists() {
        return Err(format!("目标名称「{}」已存在，请换一个名称。", name));
    }
    fs::rename(source, &new_path).map_err(|e| format!("重命名失败：{}", e))?;
    Ok(())
}

const MAX_READ_FILE_SIZE: u64 = 10 * 1024 * 1024; // 10MB

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn read_file_content(path: String) -> Result<String, String> {
    let metadata =
        fs::metadata(&path).map_err(|e| format!("Failed to read file metadata: {}", e))?;
    if metadata.len() > MAX_READ_FILE_SIZE {
        return Err(format!(
            "文件过大 ({}MB)，最大支持 10MB",
            metadata.len() / 1024 / 1024
        ));
    }
    fs::read_to_string(&path).map_err(|e| format!("Failed to read file: {}", e))
}

const MAX_READ_BASE64_FILE_SIZE: u64 = 15 * 1024 * 1024; // 15MB

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn read_file_base64(path: String) -> Result<String, String> {
    use base64::Engine as _;
    let metadata =
        fs::metadata(&path).map_err(|e| format!("Failed to read file metadata: {}", e))?;
    if metadata.len() > MAX_READ_BASE64_FILE_SIZE {
        return Err(format!(
            "文件过大 ({}MB)，最大支持 15MB",
            metadata.len() / 1024 / 1024
        ));
    }
    let bytes = fs::read(&path).map_err(|e| format!("Failed to read file: {}", e))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn write_file_content(path: String, content: String) -> Result<bool, String> {
    // 原子写：临时文件 + flush + sync + 替换。直接 fs::write 会在崩溃或磁盘满时
    // 把用户编辑的文件截断成半截内容。
    crate::services::atomic_write(std::path::Path::new(&path), content.as_bytes())
        .map_err(|e| format!("写入文件失败: {}", e))?;
    Ok(true)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn write_file_bytes(path: String, base64_data: String) -> Result<bool, String> {
    use base64::Engine as _;
    const MAX_BYTES: usize = 50 * 1024 * 1024;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.as_bytes())
        .map_err(|e| format!("文件数据解码失败: {}", e))?;
    if bytes.len() > MAX_BYTES {
        return Err("单个文件不能超过 50MB".to_string());
    }
    crate::services::atomic_write(std::path::Path::new(&path), &bytes)
        .map_err(|e| format!("写入文件失败: {}", e))?;
    Ok(true)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_file_size(path: String) -> Result<u64, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("Failed to get file size: {}", e))?;
    Ok(meta.len())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_file_meta(path: String) -> Result<FileMeta, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("Failed to get file meta: {}", e))?;
    let last_modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(FileMeta {
        last_modified,
        size: meta.len(),
        is_dir: meta.is_dir(),
    })
}

#[cfg(test)]
mod tests {
    use super::{get_file_meta, validate_new_file_name};

    #[test]
    fn file_meta_reports_is_dir() {
        let dir = std::env::temp_dir().join(format!("tb-filemeta-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.txt");
        std::fs::write(&file, b"hello").unwrap();

        let dir_meta = get_file_meta(dir.to_string_lossy().to_string()).unwrap();
        assert!(dir_meta.is_dir);
        let file_meta = get_file_meta(file.to_string_lossy().to_string()).unwrap();
        assert!(!file_meta.is_dir);
        assert_eq!(file_meta.size, 5);

        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_dir(&dir);
    }

    /// 普通中英文名称、多重扩展名、点开头的隐藏文件都应通过，并原样返回。
    #[test]
    fn accepts_plain_file_names() {
        for name in [
            "notes.txt",
            "项目说明.md",
            "archive.tar.gz",
            ".gitignore",
            "a",
            "带 空格 的名字.log",
        ] {
            assert_eq!(
                validate_new_file_name(name),
                Ok(name),
                "「{}」应当被接受",
                name
            );
        }
    }

    /// 任何形式的路径都必须被拒绝：rename 只改名，不移动。
    #[test]
    fn rejects_paths_and_traversal() {
        for name in [
            "../x",
            "..\\x",
            "C:\\x",
            "\\\\server\\share\\x",
            "a/b",
            "a\\b",
            "/x",
            "./x",
            "..",
            ".",
        ] {
            assert!(
                validate_new_file_name(name).is_err(),
                "「{}」应当被拒绝",
                name
            );
        }
    }

    #[test]
    fn rejects_empty_name() {
        assert!(validate_new_file_name("").is_err());
    }

    /// Windows 非法字符与控制字符；`a:b` 同时挡掉 NTFS 备用数据流写法。
    #[test]
    fn rejects_invalid_characters() {
        for name in [
            "a<b", "a>b", "a:b", "a\"b", "a|b", "a?b", "a*b", "a\tb", "a\nb", "a\0b",
        ] {
            assert!(
                validate_new_file_name(name).is_err(),
                "「{}」应当被拒绝",
                name.escape_debug()
            );
        }
    }

    /// Windows 会静默去掉结尾的空格和点，导致重命名结果与用户输入不一致。
    #[test]
    fn rejects_trailing_space_or_dot() {
        for name in ["notes.txt ", "notes.", "folder "] {
            assert!(
                validate_new_file_name(name).is_err(),
                "「{}」应当被拒绝",
                name
            );
        }
    }

    /// 保留设备名不区分大小写，且带扩展名时同样被系统当成设备。
    #[test]
    fn rejects_windows_reserved_device_names() {
        for name in ["CON", "con", "NUL.txt", "com1", "LPT9.log", "aux"] {
            assert!(
                validate_new_file_name(name).is_err(),
                "「{}」应当被拒绝",
                name
            );
        }
        // 仅前缀相同的名字不是保留名，必须放行。
        for name in ["console.txt", "com10", "nulls.md"] {
            assert_eq!(validate_new_file_name(name), Ok(name));
        }
    }

    /// 错误信息必须是可执行的中文提示，而不是英文调试串。
    #[test]
    fn errors_are_actionable_chinese_text() {
        let err = validate_new_file_name("../x").unwrap_err();
        assert!(err.contains("路径分隔符"), "实际错误：{}", err);
        let err = validate_new_file_name("CON").unwrap_err();
        assert!(err.contains("保留设备名"), "实际错误：{}", err);
        let err = validate_new_file_name("notes.").unwrap_err();
        assert!(err.contains("空格或点结尾"), "实际错误：{}", err);
    }
}


#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileMatch {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
}

const WORKSPACE_SEARCH_SKIP_DIRS: &[&str] = &[
    ".git", "node_modules", "target", "dist", "build", ".next", ".nuxt",
    "__pycache__", ".venv", "venv", ".gradle", ".idea", ".vscode", "out", "coverage",
];

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut chars = needle.chars();
    let Some(mut target) = chars.next() else { return true; };
    for ch in haystack.chars() {
        if ch == target {
            match chars.next() {
                Some(next) => target = next,
                None => return true,
            }
        }
    }
    false
}

/// 递归检索项目工作区内的文件与目录（供原生会话 `@` 文件引用补全使用）。
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn search_workspace_files(
    project_path: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<WorkspaceFileMatch>, String> {
    let root = std::path::PathBuf::from(project_path.trim());
    if !root.is_dir() {
        return Err("项目目录不存在".into());
    }
    let needle = query.trim().replace('\\', "/").to_lowercase();
    let max_results = limit.unwrap_or(25).clamp(1, 100);
    let mut queue = std::collections::VecDeque::new();
    queue.push_back((root.clone(), String::new(), 0usize));
    let mut visited = 0usize;
    let mut scored: Vec<(u8, usize, WorkspaceFileMatch)> = Vec::new();

    while let Some((dir, rel_prefix, depth)) = queue.pop_front() {
        if visited >= 4000 || depth > 8 {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else { continue; };
        for entry in entries.flatten() {
            visited += 1;
            if visited >= 4000 { break; }
            let name = entry.file_name().to_string_lossy().to_string();
            let Ok(file_type) = entry.file_type() else { continue; };
            let is_dir = file_type.is_dir();
            if is_dir && WORKSPACE_SEARCH_SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            let rel_path = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };
            if is_dir && depth < 8 {
                queue.push_back((entry.path(), rel_path.clone(), depth + 1));
            }
            let name_lower = name.to_lowercase();
            let path_lower = rel_path.to_lowercase();
            let rank = if needle.is_empty() {
                Some(if is_dir { 2 } else { 1 })
            } else if name_lower.starts_with(&needle) {
                Some(0)
            } else if name_lower.contains(&needle) {
                Some(1)
            } else if path_lower.contains(&needle) {
                Some(2)
            } else if is_subsequence(&needle, &path_lower) {
                Some(3)
            } else {
                None
            };
            if let Some(score) = rank {
                scored.push((score, rel_path.len(), WorkspaceFileMatch {
                    path: rel_path,
                    name,
                    is_dir,
                }));
            }
        }
    }

    scored.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.path.cmp(&b.2.path)));
    Ok(scored.into_iter().take(max_results).map(|(_, _, item)| item).collect())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn ensure_dir(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path).map_err(|e| format!("Failed to create dir: {}", e))
}
