use super::*;

// ==================== Unix（Docker / Linux / macOS）：官方 install.sh ====================

#[cfg(unix)]
pub(super) fn run_install_unix(tool: CliTool, target: Option<&str>) -> Result<String, String> {
    let installer_url = match tool {
        CliTool::Claude => "https://claude.ai/install.sh",
        CliTool::Codex => "https://chatgpt.com/codex/install.sh",
        CliTool::Antigravity => return Err("Antigravity CLI 请通过 Google 官方发布清单安装".into()),
    };
    let home = home()?;
    fs::create_dir_all(home.join(".local/bin")).map_err(|error| format!("安装目录不可写：{error}"))?;
    let dir = InstallDirectory::create(tool.binary())?;
    let script = dir.0.join("install.sh");
    let log = dir.0.join("install.log");
    run_logged(tool.name(), Command::new("curl").args([
        "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
        "--connect-timeout", "15", "--max-time", "90", "--retry", "2", "--output",
    ]).arg(&script).arg(installer_url), &log, Duration::from_secs(120))?;
    let mut installer = match tool {
        CliTool::Claude => {
            let mut command = Command::new("bash");
            command.arg(&script).arg(target.unwrap_or("stable"));
            command
        }
        CliTool::Codex => {
            let mut command = Command::new("sh");
            command.arg(&script)
                .env("CODEX_NON_INTERACTIVE", "1")
                .env("CODEX_INSTALL_DIR", home.join(".local/bin"));
            if let Some(version) = target { command.arg("--release").arg(version); }
            command
        }
        CliTool::Antigravity => unreachable!(),
    };
    run_logged(tool.name(), &mut installer, &log, Duration::from_secs(600))?;
    // 只核验安装目录中的入口，避免从 PATH 中读到另一份旧安装而误报成功。
    let version = detect_candidates(tool, vec![home.join(".local/bin").join(tool.binary())]);
    validate_installed_version(tool, version, target)
}

// ==================== Windows：install.ps1（Claude）+ npm（Codex） ====================

#[cfg(windows)]
pub(super) fn run_install_windows(tool: CliTool, target: Option<&str>) -> Result<String, String> {
    let home = home()?;
    let npm_dir = std::env::var("APPDATA").map(|appdata| PathBuf::from(appdata).join("npm")).unwrap_or_else(|_| home.join("AppData/Roaming/npm"));
    match tool {
        CliTool::Claude => run_claude_install_windows(target, &home, &npm_dir),
        CliTool::Codex => run_install_npm(tool, target, AgentDownloadSource::Official),
        CliTool::Antigravity => Err("Antigravity CLI 请通过 Google 官方发布清单安装".into()),
    }
}

#[cfg(windows)]
pub(super) fn run_claude_install_windows(target: Option<&str>, home: &Path, npm_dir: &Path) -> Result<String, String> {
    let dir = InstallDirectory::create("claude")?;
    let script = dir.0.join("install.ps1");
    let log = dir.0.join("install.log");
    let url = "https://claude.ai/install.ps1";
    // Win10 1803+ 自带 curl.exe；缺失时退回 PowerShell 下载。
    let mut download = Command::new("curl.exe");
    download.args(["--fail", "--silent", "--show-error", "--location", "--output"]).arg(&script).arg(url);
    if run_logged("Claude", &mut download, &log, Duration::from_secs(120)).is_err() {
        let mut fallback = Command::new("powershell.exe");
        fallback.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"])
            .arg(format!("Invoke-WebRequest -Uri '{url}' -OutFile '{}' -UseBasicParsing", script.display()));
        run_logged("Claude", &mut fallback, &log, Duration::from_secs(120))?;
    }
    let mut installer = Command::new("powershell.exe");
    installer.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]).arg(write_installer_wrapper(&dir.0, &script)?);
    if let Some(target) = target { installer.arg(target); }
    run_logged("Claude", &mut installer, &log, Duration::from_secs(600))?;
    // 原生安装器写入 %USERPROFILE%\.local\bin；个别环境会经 npm shim 安装，两者都核验。
    let mut candidates = vec![home.join(".local/bin/claude.exe"), home.join(".local/bin/claude.cmd")];
    candidates.extend(executable_names(CliTool::Claude.binary(), true).into_iter().map(|name| npm_dir.join(name)));
    let version = detect_candidates(CliTool::Claude, candidates);
    validate_installed_version(CliTool::Claude, version, target)
}

/// Windows PowerShell 5.1 默认可能用 TLS 1.0 访问下载服务，并按系统代码页输出日志
/// （中文系统为 GBK，读回来就是乱码）。这里包一层脚本：强制 TLS 1.2、日志用 UTF-8，
/// 并把官方 install.ps1 的退出码原样带回。包装脚本保持纯 ASCII，避免无 BOM 时被
/// 按 ANSI 代码页解析。
#[cfg(windows)]
pub(super) fn write_installer_wrapper(dir: &Path, script: &Path) -> Result<PathBuf, String> {
    let wrapper = dir.join("run-installer.ps1");
    let quoted = script.display().to_string().replace('\'', "''");
    let content = format!(
        "try {{ [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 }} catch {{ }}\n\
         try {{ [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false }} catch {{ }}\n\
         try {{\n    & '{quoted}' @args\n    if ($null -ne $LASTEXITCODE) {{ exit $LASTEXITCODE }}\n    exit 0\n}} catch {{\n    Write-Error $_\n    exit 1\n}}\n"
    );
    fs::write(&wrapper, content).map_err(|error| format!("无法写入安装脚本：{error}"))?;
    Ok(wrapper)
}

#[cfg(windows)]
pub(super) fn npm_command() -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path).map(|dir| dir.join("npm.cmd")));
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        candidates.push(PathBuf::from(appdata).join("npm/npm.cmd"));
    }
    candidates.into_iter().find(|path| path.is_file())
        .ok_or_else(|| "未检测到 npm，请先安装 Node.js（https://nodejs.org）后重试".to_string())
}

#[cfg(not(windows))]
pub(super) fn npm_command() -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path).map(|dir| dir.join("npm")));
    }
    candidates.into_iter().find(|path| path.is_file())
        .ok_or_else(|| "未检测到 npm，请先安装 Node.js（https://nodejs.org）后重试".to_string())
}

pub(super) fn npm_package(tool: CliTool, target: Option<&str>) -> Result<String, String> {
    let package = tool.package().ok_or_else(|| format!("{} 不支持 npm 安装包", tool.name()))?;
    Ok(match target {
        Some(version) => format!("{package}@{version}"),
        None => package.to_string(),
    })
}

// ==================== Antigravity CLI（agy）：Google 官方发布清单 + SHA-512 ====================

pub(super) fn default_antigravity_target_path() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or(home()?.join("AppData/Local"));
        Ok(local.join("agy/bin/agy.exe"))
    }
    #[cfg(not(windows))]
    {
        Ok(home()?.join(".local/bin/agy"))
    }
}

pub(super) fn resolve_antigravity_target_path(is_update: bool) -> Result<PathBuf, String> {
    if is_update {
        if let Some(existing) = find_executable(CliTool::Antigravity) {
            #[cfg(windows)]
            {
                let is_exe = existing
                    .extension()
                    .and_then(|value| value.to_str())
                    .is_some_and(|value| value.eq_ignore_ascii_case("exe"));
                if is_exe {
                    return Ok(existing);
                }
            }
            #[cfg(not(windows))]
            return Ok(existing);
        }
    }
    default_antigravity_target_path()
}

#[cfg(unix)]
pub(super) fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(binary))
        .find(|candidate| candidate.is_file())
}

pub(super) fn download_antigravity_payload(url: &str, dest: &Path, log: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut download = Command::new("curl.exe");
        download
            .args([
                "--fail", "--silent", "--show-error", "--location",
                "--connect-timeout", "15", "--max-time", "600", "--retry", "2", "--output",
            ])
            .arg(dest)
            .arg(url);
        if run_logged("Antigravity CLI", &mut download, log, Duration::from_secs(600)).is_ok() {
            return Ok(());
        }
        let quoted_url = url.replace('\'', "''");
        let quoted_dest = dest.display().to_string().replace('\'', "''");
        let script = format!(
            "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; \
             $ProgressPreference = 'SilentlyContinue'; \
             Invoke-WebRequest -Uri '{quoted_url}' -OutFile '{quoted_dest}' -UseBasicParsing"
        );
        let mut fallback = Command::new("powershell.exe");
        fallback.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"]).arg(script);
        run_logged("Antigravity CLI", &mut fallback, log, Duration::from_secs(600))
    }
    #[cfg(not(windows))]
    {
        if let Some(curl) = find_in_path("curl") {
            let mut download = Command::new(curl);
            download
                .args([
                    "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
                    "--connect-timeout", "15", "--max-time", "600", "--retry", "2", "--output",
                ])
                .arg(dest)
                .arg(url);
            return run_logged("Antigravity CLI", &mut download, log, Duration::from_secs(600));
        }
        if let Some(wget) = find_in_path("wget") {
            let mut download = Command::new(wget);
            download.args(["-q", "--timeout=30", "-O"]).arg(dest).arg(url);
            return run_logged("Antigravity CLI", &mut download, log, Duration::from_secs(600));
        }
        Err("Antigravity CLI 安装失败（未检测到 curl 或 wget，无法下载安装包）".into())
    }
}

pub(super) fn run_capture_output(mut command: Command, timeout: Duration) -> Result<Output, String> {
    prepare_command(&mut command);
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| format!("无法启动进程：{error}"))?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let mut tree = ProcessTree::attach(&child);
    let waited = wait_for_child(&mut child, &mut tree, timeout);
    let status = child.wait().map_err(|error| format!("等待进程结束失败：{error}"))?;
    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    waited?;
    Ok(Output { status, stdout, stderr })
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn parse_sha512_from_certutil(text: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let compact: String = line.chars().filter(|ch| !ch.is_whitespace()).collect();
        is_valid_sha512(&compact).then(|| compact.to_ascii_lowercase())
    })
}

#[cfg_attr(all(windows, not(test)), allow(dead_code))]
pub(super) fn parse_sha512_from_unix_output(text: &str) -> Option<String> {
    let token = text.split_whitespace().next()?;
    is_valid_sha512(token).then(|| token.to_ascii_lowercase())
}

pub(super) fn compute_file_sha512(path: &Path) -> Result<String, String> {
    #[cfg(windows)]
    {
        let mut certutil = Command::new("certutil.exe");
        certutil.arg("-hashfile").arg(path).arg("SHA512");
        if let Ok(output) = run_capture_output(certutil, Duration::from_secs(60)) {
            if output.status.success() {
                if let Some(hash) = parse_sha512_from_certutil(&decode_log(&output.stdout)) {
                    return Ok(hash);
                }
            }
        }
        let quoted_path = path.display().to_string().replace('\'', "''");
        let mut ps = Command::new("powershell.exe");
        ps.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"]).arg(format!(
            "(Get-FileHash -LiteralPath '{quoted_path}' -Algorithm SHA512).Hash.ToLowerInvariant()"
        ));
        let output = run_capture_output(ps, Duration::from_secs(60))
            .map_err(|error| format!("计算 SHA-512 校验和失败：{error}"))?;
        if !output.status.success() {
            return Err("计算安装包 SHA-512 校验和失败".into());
        }
        parse_sha512_from_certutil(&decode_log(&output.stdout))
            .ok_or_else(|| "无法解析安装包 SHA-512 校验和".to_string())
    }
    #[cfg(not(windows))]
    {
        let mut command = if cfg!(target_os = "macos") {
            let mut cmd = Command::new("shasum");
            cmd.args(["-a", "512"]).arg(path);
            cmd
        } else {
            let mut cmd = Command::new("sha512sum");
            cmd.arg(path);
            cmd
        };
        let output = run_capture_output(command, Duration::from_secs(60))
            .map_err(|error| format!("计算 SHA-512 校验和失败：{error}"))?;
        if !output.status.success() {
            return Err("计算安装包 SHA-512 校验和失败".into());
        }
        parse_sha512_from_unix_output(&decode_log(&output.stdout))
            .ok_or_else(|| "无法解析安装包 SHA-512 校验和".to_string())
    }
}

#[cfg(windows)]
pub(super) fn cleanup_stale_agy_backups(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return; };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else { continue; };
        if name.starts_with(".agy-old-") && name.ends_with(".exe.bak") && path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
}

pub(super) fn replace_antigravity_binary(extracted: &Path, target_path: &Path) -> Result<(), String> {
    let target_dir = target_path.parent().ok_or("无效的 Antigravity CLI 安装路径")?;
    fs::create_dir_all(target_dir).map_err(|error| format!("无法创建安装目录 {}：{error}", target_dir.display()))?;
    #[cfg(windows)]
    let staged = target_dir.join(format!(".agy-staged-{}.exe", uuid::Uuid::new_v4()));
    #[cfg(not(windows))]
    let staged = target_dir.join(format!(".agy-staged-{}", uuid::Uuid::new_v4()));

    if let Err(error) = fs::copy(extracted, &staged) {
        let _ = fs::remove_file(&staged);
        return Err(format!("无法写入安装包到 {}：{error}", target_dir.display()));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = fs::set_permissions(&staged, fs::Permissions::from_mode(0o755)) {
            let _ = fs::remove_file(&staged);
            return Err(format!("无法设置可执行权限：{error}"));
        }
        if let Err(error) = fs::rename(&staged, target_path) {
            let _ = fs::remove_file(&staged);
            return Err(format!("无法替换启动入口 {}：{error}", target_path.display()));
        }
        #[cfg(target_os = "macos")]
        {
            let mut xattr = Command::new("xattr");
            xattr.args(["-d", "com.apple.quarantine"]).arg(target_path);
            prepare_command(&mut xattr);
            let _ = xattr.stdout(Stdio::null()).stderr(Stdio::null()).status();
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        cleanup_stale_agy_backups(target_dir);
        if target_path.exists() {
            let backup = target_dir.join(format!(".agy-old-{}.exe.bak", uuid::Uuid::new_v4()));
            if let Err(error) = fs::rename(target_path, &backup) {
                let _ = fs::remove_file(&staged);
                return Err(format!(
                    "新版已下载，但无法替换旧版入口 {}（请检查目录权限或文件占用）：{error}",
                    target_path.display()
                ));
            }
            if let Err(error) = fs::rename(&staged, target_path) {
                let _ = fs::rename(&backup, target_path);
                let _ = fs::remove_file(&staged);
                return Err(format!("无法写入新版入口 {}：{error}", target_path.display()));
            }
            let _ = fs::remove_file(&backup);
        } else if let Err(error) = fs::rename(&staged, target_path) {
            let _ = fs::remove_file(&staged);
            return Err(format!("无法写入新版入口 {}：{error}", target_path.display()));
        }
        Ok(())
    }
}

pub(super) fn run_antigravity_post_install(target_path: &Path, target_dir: &Path) {
    let mut setup = Command::new(target_path);
    setup.arg("install").arg("--dir").arg(target_dir);
    prepare_command(&mut setup);
    let Ok(mut child) = setup.stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return; };
    let mut tree = ProcessTree::attach(&child);
    let _ = wait_for_child(&mut child, &mut tree, Duration::from_secs(15));
    let _ = child.wait();
}

pub(crate) fn run_antigravity_install(manifest: &AntigravityManifest, target: Option<&str>) -> Result<String, String> {
    if target.is_none() {
        if let Some(version) = detect_cli(CliTool::Antigravity) {
            return Ok(version);
        }
    }
    let target_path = resolve_antigravity_target_path(target.is_some())?;
    let dir = InstallDirectory::create("agy")?;
    let log = dir.0.join("install.log");
    let is_tar_gz = manifest.url.contains(".tar.gz");
    let staging_payload = dir.0.join(if is_tar_gz {
        "agy.tar.gz"
    } else if cfg!(windows) {
        "agy.exe"
    } else {
        "agy"
    });

    download_antigravity_payload(&manifest.url, &staging_payload, &log)?;

    let actual_sha512 = compute_file_sha512(&staging_payload)?;
    if !actual_sha512.eq_ignore_ascii_case(&manifest.sha512) {
        return Err("Antigravity CLI 安装失败（安装包 SHA-512 校验未通过，请重试）".into());
    }

    let extracted = if is_tar_gz {
        let mut tar = Command::new("tar");
        tar.args(["-xzf"]).arg(&staging_payload).arg("-C").arg(&dir.0).arg("antigravity");
        run_logged("Antigravity CLI", &mut tar, &log, Duration::from_secs(120))?;
        let binary = dir.0.join("antigravity");
        if !binary.is_file() {
            return Err("Antigravity CLI 安装失败（解压安装包后未找到可执行文件）".into());
        }
        binary
    } else {
        staging_payload
    };

    replace_antigravity_binary(&extracted, &target_path)?;
    if target.is_none() {
        if let Some(target_dir) = target_path.parent() {
            run_antigravity_post_install(&target_path, target_dir);
        }
    }

    let version = detect_candidates(CliTool::Antigravity, vec![target_path]);
    validate_installed_version(CliTool::Antigravity, version, target)
}

