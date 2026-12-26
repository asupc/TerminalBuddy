#!/usr/bin/env python3
"""多 Agent 派发（Phase 1/2/3）端到端测试。

真实启动 terminal-buddy-server（server feature），用可控 Mock CLI（Claude stream-json
与 Antigravity ACP）替代真实模型进程以隔离模型配额消耗，但保留真实的：
- 子进程 spawn / stdin / stdout / ACP JSON-RPC 协议与参数注入（--mcp-config / mcpServers）
- Loopback Streamable HTTP MCP 服务（Bearer 鉴权、JSON-RPC 2.0、tb_* 工具执行）
- 父子委托生命周期、自动唤醒、Worktree 隔离与 Git 合并（真实 git 命令）
- 完整网页前端（TERMINAL_BUDDY_WEB_DIST）与 Playwright Chromium 交互

运行：python scripts/e2e-multi-agent-dispatch.py
退出码：0 全部通过；1 存在失败用例。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.request
import uuid
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVER_BIN = REPO_ROOT / "terminal-buddy" / "src-tauri" / "target" / "debug" / "terminal-buddy-server.exe"
WEB_DIST = REPO_ROOT / "terminal-buddy" / "dist"
PASSWORD = "E2ePass12345"
USERNAME = "admin"

MOCK_CLAUDE_MJS = r"""
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const traceDir = process.env.TB_E2E_TRACE_DIR || process.cwd();
function argVal(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const resumeId = argVal('--resume') || null;
const model = argVal('--model') || 'mock-claude-model';
let mcpUrl = null;
let token = null;
const mcpCfgPath = argVal('--mcp-config');
if (mcpCfgPath) {
  try {
    const cfg = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
    const srv = cfg.mcpServers && cfg.mcpServers['tb-orchestrator'];
    if (srv) {
      mcpUrl = srv.url || null;
      token = String((srv.headers && srv.headers.Authorization) || '').replace(/^Bearer\s+/i, '');
    }
  } catch (e) {}
}
const appendPrompt = argVal('--append-system-prompt') || '';
const threadId = resumeId || ('claude-thread-' + process.pid);
const pid = process.pid;
const spawnFile = path.join(traceDir, `spawn-claude-${pid}.json`);
const traceFile = path.join(traceDir, `claude-${pid}.jsonl`);

function writeSpawn(extra = {}) {
  fs.writeFileSync(spawnFile, JSON.stringify({
    kind: 'claude', pid, threadId, resume: resumeId, mcpUrl, token,
    model, appendPrompt, cwd: process.cwd(), argv: process.argv.slice(2),
    mcpConfigPath: mcpCfgPath || null, updatedAt: Date.now(), ...extra,
  }, null, 2), 'utf8');
}
function trace(obj) {
  try { fs.appendFileSync(traceFile, JSON.stringify({ ts: Date.now(), ...obj }) + '\n', 'utf8'); } catch (e) {}
}
writeSpawn();
trace({ kind: 'spawn', argv: process.argv.slice(2) });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
function uuid() {
  return 'mock-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
function emitAssistantAndResult(text, extraResult = {}) {
  send({
    type: 'assistant',
    uuid: uuid(),
    session_id: threadId,
    message: { id: 'msg_' + uuid(), role: 'assistant', model, content: [{ type: 'text', text }] },
  });
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    uuid: uuid(),
    session_id: threadId,
    result: text,
    ...extraResult,
  });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function mcpCall(name, args) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json();
  const text = body?.result?.content?.[0]?.text || '{}';
  let payload = {};
  try { payload = JSON.parse(text); } catch (e) { payload = { raw: text }; }
  return { httpStatus: res.status, isError: Boolean(body?.result?.isError), payload };
}

async function handleUser(text) {
  trace({ kind: 'user', text });
  if (text.includes('<delegation_result')) {
    const reply = '父会话已收到唤醒结果并完成汇总 [E2E_WAKE_ACK] ' + text.slice(0, 160);
    emitAssistantAndResult(reply);
    return;
  }
  if (text.includes('[[DELEGATE_AGY]]')) {
    const out = await mcpCall('tb_delegate_task', {
      task: 'E2E 模型自派发子任务：请报告 E2E_AUTO_CHILD_OK',
      target: { agent: 'antigravity' },
      title: 'E2E自派发子会话',
      role: 'research',
      mode: 'async',
      clientRequestId: 'self-' + Date.now(),
    });
    trace({ kind: 'self_delegate', out });
    const tid = out.payload && out.payload.taskId ? out.payload.taskId : 'FAILED';
    emitAssistantAndResult(`已通过 MCP 派发子任务 ${tid} [E2E_SELF_DELEGATE]`);
    return;
  }
  if (text.includes('[[SLOW_4S]]')) {
    send({
      type: 'assistant',
      uuid: uuid(),
      session_id: threadId,
      message: { id: 'msg_' + uuid(), role: 'assistant', model, content: [{ type: 'text', text: '正在处理慢任务，请稍候…' }] },
    });
    await sleep(4000);
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      uuid: uuid(),
      session_id: threadId,
      result: '慢任务执行完毕回复 [SLOW_DONE]',
    });
    return;
  }
  const reply = `Claude回复[${resumeId ? 'R' : 'N'}:${threadId}]：${text.replace(/\s+/g, ' ').slice(0, 120)}`;
  emitAssistantAndResult(reply);
}

send({
  type: 'system',
  subtype: 'init',
  session_id: threadId,
  model,
  tools: [],
  mcp_servers: mcpUrl ? [{ name: 'tb-orchestrator', status: 'connected' }] : [],
});

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) { trace({ kind: 'bad_line', line }); return; }
  if (msg && msg.type === 'user' && msg.message) {
    const c = msg.message.content;
    const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.filter(b => b && b.type === 'text').map(b => b.text).join('\n') : '');
    queue = queue.then(() => handleUser(text)).catch(err => trace({ kind: 'handler_error', error: String(err) }));
  }
});
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
"""

MOCK_AGY_MJS = r"""
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execSync } from 'node:child_process';

const traceDir = process.env.TB_E2E_TRACE_DIR || process.cwd();
const pid = process.pid;
let sid = 'agy-sess-' + pid;
const spawnFile = path.join(traceDir, `spawn-agy-${pid}.json`);
const traceFile = path.join(traceDir, `agy-${pid}.jsonl`);
let mcpUrl = null;
let token = null;
let mcpServerNames = [];

function writeSpawn(extra = {}) {
  fs.writeFileSync(spawnFile, JSON.stringify({
    kind: 'antigravity', pid, argv: process.argv.slice(2), cwd: process.cwd(),
    mcpUrl, token, sessionId: sid, mcpServerNames, updatedAt: Date.now(), ...extra,
  }, null, 2), 'utf8');
}
function trace(obj) {
  try { fs.appendFileSync(traceFile, JSON.stringify({ ts: Date.now(), ...obj }) + '\n', 'utf8'); } catch (e) {}
}
writeSpawn();
trace({ kind: 'spawn', argv: process.argv.slice(2) });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
function respond(id, result) {
  send({ jsonrpc: '2.0', id, result });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function unwrapUserRequest(text) {
  const m = text.match(/<user_request>\n([\s\S]*?)\n<\/user_request>/);
  return m ? m[1] : text;
}

async function handlePrompt(reqId, rawText) {
  const clean = unwrapUserRequest(rawText);
  trace({ kind: 'prompt', text: rawText, clean, hasEnvelope: rawText.includes('<tb_orchestration_instructions>') });
  let reply;
  if (clean.includes('[[E2E_SLOW_CHILD]]')) {
    await sleep(3500);
    reply = '慢子任务完成 [E2E_SLOW_CHILD_DONE]';
  } else if (clean.includes('E2E_WT_TASK') || clean.includes('E2E_WT_UI_TASK')) {
    fs.writeFileSync(path.join(process.cwd(), 'e2e-worktree.txt'), `hello from worktree child ${pid}\n`, 'utf8');
    const readme = path.join(process.cwd(), 'README.md');
    if (fs.existsSync(readme)) fs.appendFileSync(readme, `\ne2e-worktree-change-${pid}\n`, 'utf8');
    if (clean.includes('E2E_WT_UI_TASK')) {
      execSync('git add .', { cwd: process.cwd(), stdio: 'ignore' });
      execSync('git -c user.name=E2E -c user.email=e2e@example.com commit -m "child work in isolated worktree"', { cwd: process.cwd(), stdio: 'ignore' });
      reply = 'Worktree 子任务已提交隔离分支 E2E_WT_COMMIT_DONE';
    } else {
      reply = 'Worktree 子任务已完成但未提交，等待主控检查 E2E_WT_UNCOMMITTED_DONE';
    }
  } else if (clean.includes('插话测试')) {
    reply = `已收到子会话插话引导 STEER_ACK：${clean.slice(0, 80)}`;
  } else {
    reply = `Antigravity回复：${clean.replace(/\s+/g, ' ').slice(0, 140)} E2E_AGY_OK`;
  }
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
    },
  });
  respond(reqId, { stopReason: 'end_turn' });
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) { trace({ kind: 'bad_line', line }); return; }
  if (!msg || !msg.method) return;
  const method = msg.method;
  if (msg.id === undefined || msg.id === null) {
    trace({ kind: 'notify', method });
    return;
  }
  if (method === 'initialize') {
    respond(msg.id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      authMethods: [],
    });
  } else if (method === 'session/new' || method === 'session/resume') {
    const servers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    mcpServerNames = servers.map(s => s && s.name).filter(Boolean);
    const srv = servers.find(s => s && s.name === 'tb-orchestrator');
    if (srv) {
      mcpUrl = srv.url || null;
      const auth = Array.isArray(srv.headers) ? srv.headers.find(h => h && String(h.name).toLowerCase() === 'authorization') : null;
      token = auth ? String(auth.value).replace(/^Bearer\s+/i, '') : null;
    }
    if (method === 'session/resume' && msg.params?.sessionId) sid = msg.params.sessionId;
    writeSpawn();
    trace({ kind: 'acp_session_init', method, reqSessionId: msg.params?.sessionId || null, cwd: msg.params?.cwd || null, mcpServerNames, hasTbToken: Boolean(token) });
    respond(msg.id, { sessionId: sid, configOptions: [] });
  } else if (method === 'session/load') {
    respond(msg.id, { configOptions: [] });
  } else if (method === 'session/set_config_option') {
    respond(msg.id, { configOptions: [] });
  } else if (method === 'session/set_mode') {
    respond(msg.id, {});
  } else if (method === 'session/close') {
    respond(msg.id, {});
  } else if (method === 'session/prompt') {
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const text = blocks.filter(b => b && b.type === 'text').map(b => b.text || '').join('\n');
    queue = queue.then(() => handlePrompt(msg.id, text)).catch(err => trace({ kind: 'handler_error', error: String(err) }));
  } else if (method === 'session/cancel') {
    respond(msg.id, { stopReason: 'cancelled' });
  } else {
    respond(msg.id, {});
  }
});
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
"""


def http_json(method: str, url: str, body=None, token: str | None = None, timeout: float = 60.0):
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            ctype = resp.headers.get("content-type", "")
            parsed = json.loads(raw.decode("utf-8")) if raw and "json" in ctype else raw.decode("utf-8", "replace")
            return resp.status, parsed
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception:
            parsed = raw.decode("utf-8", "replace")
        return e.code, parsed


def wait_until(fn, timeout: float = 20.0, interval: float = 0.25, desc: str = "条件"):
    deadline = time.time() + timeout
    last_err = None
    while time.time() < deadline:
        try:
            val = fn()
            if val:
                return val
        except Exception as e:
            last_err = e
        time.sleep(interval)
    raise AssertionError(f"超时（{timeout}s）等待条件：{desc}" + (f"，最后异常：{last_err}" if last_err else ""))


class E2ERunner:
    def __init__(self):
        self.root = Path(tempfile.mkdtemp(prefix="tb-e2e-"))
        self.data_dir = self.root / "data"
        self.ws = self.root / "workspace"
        self.trace_dir = self.root / "trace"
        self.shots = self.root / "screenshots"
        for d in (self.data_dir, self.ws, self.trace_dir, self.shots):
            d.mkdir(parents=True, exist_ok=True)
        self.mocks_dir = self.root / "mocks"
        self.mocks_dir.mkdir()
        self.proc = None
        self.port = None
        self.mcp_url = None
        self.token = None
        self.results = []
        self.case_results = []

    def setup_workspace_and_mocks(self):
        def git(*args, cwd=self.ws):
            subprocess.run(["git", *args], cwd=str(cwd), check=True, capture_output=True, text=True)
        git("init", "-b", "master")
        git("config", "user.email", "e2e@example.com")
        git("config", "user.name", "E2E")
        (self.ws / "README.md").write_text("# E2E workspace\ninitial line\n", encoding="utf-8")
        git("add", "README.md")
        git("commit", "-m", "initial commit")

        for name, content in (("mock-claude.mjs", MOCK_CLAUDE_MJS), ("mock-agy.mjs", MOCK_AGY_MJS)):
            (self.mocks_dir / name).write_text(content, encoding="utf-8")
        (self.mocks_dir / "mock-claude.cmd").write_text(
            f'@echo off\r\nnode "{self.mocks_dir / "mock-claude.mjs"}" %*\r\n', encoding="utf-8")
        (self.mocks_dir / "mock-agy.cmd").write_text(
            f'@echo off\r\nnode "{self.mocks_dir / "mock-agy.mjs"}" %*\r\n', encoding="utf-8")

    def start_server(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        env = os.environ.copy()
        env.update({
            "TERMINAL_BUDDY_DATA_DIR": str(self.data_dir),
            "TERMINAL_BUDDY_PASSWORD": PASSWORD,
            "TERMINAL_BUDDY_USERNAME": USERNAME,
            "TERMINAL_BUDDY_PORT": str(self.port),
            "TERMINAL_BUDDY_WORKSPACE_DIR": str(self.ws),
            "TERMINAL_BUDDY_WEB_DIST": str(WEB_DIST),
            "TERMINAL_BUDDY_CLAUDE_BIN": str(self.mocks_dir / "mock-claude.cmd"),
            "TERMINAL_BUDDY_ANTIGRAVITY_BIN": str(self.mocks_dir / "mock-agy.cmd"),
            "TERMINAL_BUDDY_MCP_PORT": "0",
            "TERMINAL_BUDDY_CLAUDE_HOOK_PORT": "0",
            "TERMINAL_BUDDY_DELEGATE_MAX_CONCURRENCY": "1",
            "TB_E2E_TRACE_DIR": str(self.trace_dir),
        })
        self.out_log = open(self.root / "server.out.log", "w", encoding="utf-8")
        self.err_log = open(self.root / "server.err.log", "w", encoding="utf-8")
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0
        self.proc = subprocess.Popen([str(SERVER_BIN)], cwd=str(REPO_ROOT / "terminal-buddy"),
                                     env=env, stdout=self.out_log, stderr=self.err_log, creationflags=flags)
        base = f"http://127.0.0.1:{self.port}"

        def healthy():
            status, _ = http_json("GET", base + "/api/health", timeout=3)
            return status == 200
        wait_until(healthy, timeout=40, desc="服务端 /api/health 就绪")
        st, body = http_json("POST", base + "/api/auth/login",
                             {"username": USERNAME, "password": PASSWORD})
        assert st == 200, f"登录失败：{st} {body}"
        self.token = body["token"]

        # 校验服务端确认的工作区项目路径（canonical 后的真实路径）。
        st, projects = http_json("GET", base + "/api/projects", token=self.token)
        assert st == 200 and projects, f"项目列表为空：{st} {projects}"
        raw_ws = projects[0]["path"]
        if len(raw_ws) > 4 and raw_ws[:2] == chr(92) * 2 and raw_ws[2] == "?":
            raw_ws = raw_ws[4:]
        self.ws = Path(raw_ws)

    def base(self):
        return f"http://127.0.0.1:{self.port}"

    def api(self, method, path, body=None, token=None, timeout=60.0):
        return http_json(method, self.base() + path, body, token or self.token, timeout)

    def mcp_rpc(self, url, token, method, params=None, req_id=1):
        body = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            body["params"] = params
        return http_json("POST", url, body, token, timeout=60.0)

    def mcp_tool(self, url, token, name, arguments):
        st, resp = self.mcp_rpc(url, token, "tools/call", {"name": name, "arguments": arguments})
        assert st == 200, f"MCP HTTP {st}: {resp}"
        result = resp.get("result", {})
        text = result.get("content", [{}])[0].get("text", "{}")
        try:
            payload = json.loads(text)
        except Exception:
            payload = {"raw": text}
        return result.get("isError", False), payload, resp

    def get_session(self, sid):
        st, body = self.api("GET", f"/api/ai/sessions/{sid}")
        assert st == 200 and body is not None, f"读取会话 {sid} 失败：{st} {body}"
        return body

    def send_msg(self, sid, text, target_handoff=None, expect_status=200):
        body = {"text": text, "requestId": str(uuid.uuid4()), "steer": False, "images": []}
        if target_handoff is not None:
            body["targetHandoff"] = target_handoff
        st, resp = self.api("POST", f"/api/ai/sessions/{sid}/messages", body)
        if expect_status is not None:
            assert st == expect_status, f"发送消息期望 {expect_status} 实际 {st}：{resp}"
        return st, resp

    def trace_files_for_prompt(self, marker):
        matches = []
        for f in self.trace_dir.iterdir():
            m = re.match(r"^(claude|agy)-(\d+)\.jsonl$", f.name)
            if not m:
                continue
            try:
                content = f.read_text(encoding="utf-8")
            except Exception:
                continue
            if marker in content:
                kind, pid = m.group(1), int(m.group(2))
                spawn_file = self.trace_dir / f"spawn-{kind}-{pid}.json"
                if spawn_file.exists():
                    matches.append((f.stat().st_mtime, json.loads(spawn_file.read_text(encoding="utf-8")), content))
        matches.sort(key=lambda x: x[0])
        return matches

    def read_trace_events(self, kind, pid):
        p = self.trace_dir / f"{kind}-{pid}.jsonl"
        events = []
        if p.exists():
            for line in p.read_text(encoding="utf-8").splitlines():
                try:
                    events.append(json.loads(line))
                except Exception:
                    pass
        return events

    def find_session_token(self, sid):
        """在 trace 中查找属于指定会话的有效 MCP Bearer token（经 tools/list + tb_session_read 双重确认）。"""
        candidates = []
        for f in self.trace_dir.glob("spawn-*.json"):
            try:
                info = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                continue
            if info.get("token") and info.get("mcpUrl"):
                candidates.append((info.get("updatedAt", 0), info))
        candidates.sort(key=lambda x: x[0], reverse=True)
        for _, info in candidates:
            try:
                is_err, payload, _ = self.mcp_tool(info["mcpUrl"], info["token"], "tb_session_read", {"sessionId": sid, "limit": 1})
            except AssertionError:
                continue
            if not is_err and isinstance(payload, dict) and not payload.get("error"):
                return info["mcpUrl"], info["token"], info
        raise AssertionError(f"未找到会话 {sid} 的有效 MCP token（候选 {len(candidates)} 个）")

    def record(self, group, name, ok, detail=""):
        self.case_results.append({"group": group, "name": name, "ok": ok, "detail": detail})
        mark = "PASS" if ok else "FAIL"
        print(f"[{mark}] {group} / {name}" + (f" — {detail}" if detail and not ok else ""), flush=True)

    def run_case(self, group, name, fn):
        try:
            detail = fn() or ""
            self.record(group, name, True, detail)
        except Exception as e:
            traceback.print_exc()
            page = getattr(self, "_page", None)
            if page is not None:
                try:
                    safe = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in name)[:40]
                    page.screenshot(path=str(self.shots / f"fail-{safe}.png"))
                except Exception:
                    pass
            self.record(group, name, False, str(e))

    def run_ui_case(self, group, name, fn):
        page = getattr(self, "_page", None)
        if page is not None:
            try:
                drawer = page.locator(".agent-drawer")
                if drawer.count() > 0 and drawer.first.is_visible():
                    page.keyboard.press("Escape")
                    try:
                        page.locator(".agent-drawer-close").first.click(timeout=2000)
                    except Exception:
                        pass
                    drawer.first.wait_for(state="hidden", timeout=3000)
            except Exception:
                pass
        self.run_case(group, name, fn)

    # ---------------- Phase 1 ----------------
    def run_phase1(self):
        G = "Phase1"
        state = {}

        def t_create_and_turn1():
            st, s1 = self.api("POST", "/api/ai/sessions", {
                "provider": "claude", "projectPath": str(self.ws), "permissionMode": "default",
                "planMode": False, "useWorktree": False,
            })
            assert st == 200, f"创建会话失败 {st}: {s1}"
            state["sid"] = s1["id"]
            self.send_msg(s1["id"], "你好，请记住代号 BLUE-42")
            s = wait_until(lambda: (
                (lambda x: x if x["status"] == "idle" and any(
                    m.get("role") == "assistant" and "Claude回复" in m.get("text", "") for m in x.get("messages", [])) else None
                )(self.get_session(state["sid"]))
            ), timeout=25, desc="Claude 首回合空闲并回复")
            state["s1_thread1"] = s["threadId"]
            assert state["s1_thread1"], "首轮后未保存 threadId"
            matches = self.trace_files_for_prompt("BLUE-42")
            assert matches, "未在 Mock Claude trace 中找到 BLUE-42 输入"
            info = matches[-1][1]
            assert info.get("mcpUrl"), "Claude 启动未注入 --mcp-config"
            assert info.get("token") and len(info["token"]) == 64, f"注入 token 异常：{str(info.get('token'))[:8]}"
            append_bytes = info.get("appendPrompt", "").encode("utf-8")
            assert 0 < len(append_bytes) < 1800, f"append-system-prompt 字节数异常：{len(append_bytes)}"
            state["claude_spawn1"] = info
            return f"sessionId={s1['id']}, threadId={state['s1_thread1']}, 注入 prompt {len(append_bytes)}B"
        self.run_case(G, "P1-1 创建 Claude 会话、首轮 NDJSON 流式回合与编排 MCP/指令注入", t_create_and_turn1)

        def t_tools_auth():
            url, token = state["claude_spawn1"]["mcpUrl"], state["claude_spawn1"]["token"]
            st, body = http_json("POST", url, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
            assert st == 401, f"无 Bearer 应返回 401，实际 {st} {body}"
            st, body = http_json("POST", url, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, token="badtoken")
            assert st == 401, f"错误 Bearer 应返回 401，实际 {st} {body}"
            st, resp = self.mcp_rpc(url, token, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "e2e", "version": "1"}})
            assert st == 200 and resp.get("result", {}).get("serverInfo", {}).get("name") == "terminal-buddy-orchestrator", f"initialize 异常：{st} {resp}"
            st, resp = self.mcp_rpc(url, token, "tools/list")
            assert st == 200
            tools = resp["result"]["tools"]
            names = sorted(t["name"] for t in tools)
            assert names == sorted(["tb_capabilities", "tb_delegate_task", "tb_task_status", "tb_task_cancel", "tb_session_read", "tb_session_send"]), names
            size = len(json.dumps(resp["result"], ensure_ascii=False).encode("utf-8"))
            assert size < 5000, f"tools/list 体积超过 5000B：{size}"
            err, cap, _ = self.mcp_tool(url, token, "tb_capabilities", {})
            assert not err and len(json.dumps(cap, ensure_ascii=False)) > 10, f"tb_capabilities 异常：{cap}"
            return f"6 个工具，tools/list {size}B < 5000B；401 鉴权拦截通过"
        self.run_case(G, "P1-2 Loopback MCP Bearer 401、initialize 与 tools/list 精简度", t_tools_auth)

        def t_handoff_agy():
            sid = state["sid"]
            self.send_msg(sid, "请接手代号 BLUE-42 继续处理", target_handoff={"agent": "antigravity"})
            s = wait_until(lambda: (
                (lambda x: x if x["provider"] == "antigravity" and x["status"] == "idle" and any(
                    m.get("role") == "assistant" and "E2E_AGY_OK" in m.get("text", "") for m in x.get("messages", [])) else None
                )(self.get_session(sid))
            ), timeout=25, desc="接力切换到 Antigravity 并空闲回复")
            assert s.get("threadId") and s["threadId"].startswith("agy-sess-"), f"ACP threadId 异常：{s['threadId']}"
            state["agy_tid1"] = s["threadId"]
            matches = self.trace_files_for_prompt("BLUE-42")
            agy_matches = [m for m in matches if m[1]["kind"] == "antigravity"]
            assert agy_matches, "未找到携带历史交接上下文（BLUE-42）的 Antigravity 子进程"
            spawn = agy_matches[-1][1]
            events = self.read_trace_events("agy", spawn["pid"])
            prompts = [e for e in events if e.get("kind") == "prompt"]
            inits = [e for e in events if e.get("kind") == "acp_session_init"]
            assert inits and "tb-orchestrator" in inits[0]["mcpServerNames"], f"ACP mcpServers 未注入 tb-orchestrator：{inits}"
            assert prompts and prompts[0].get("hasEnvelope"), "ACP 首条 prompt 未包裹编排信封"
            sys_switches = [m for m in s["messages"] if m.get("modelSwitch")]
            assert sys_switches, "缺少跨引擎交接 modelSwitch 消息"
            assert any(m.get("agentProvider") == "antigravity" for m in s["messages"] if m.get("role") == "assistant"), \
                "Antigravity 助手消息未标记 agentProvider"
        self.run_case(G, "P1-3 targetHandoff 原子切换至 Antigravity：线程留存、交接上下文、ACP mcpServers 与首信封", t_handoff_agy)

        def t_handoff_back_delta():
            sid = state["sid"]
            self.send_msg(sid, "回到 Claude，请继续 BLUE-42", target_handoff={"agent": "claude"})
            s = wait_until(lambda: (
                (lambda x: x if x["provider"] == "claude" and x["status"] == "idle" and x.get("threadId") == state["s1_thread1"]
                 and sum(1 for m in x.get("messages", []) if m.get("role") == "assistant" and "Claude回复" in m.get("text", "")) >= 2 else None
                )(self.get_session(sid))
            ), timeout=25, desc="切回 Claude 恢复原生线程并增量回复")
            matches = self.trace_files_for_prompt("回到 Claude")
            c_matches = [m for m in matches if m[1]["kind"] == "claude" and m[1]["pid"] != state["claude_spawn1"]["pid"]]
            assert c_matches, "未找到切回 Claude 的新进程"
            _, spawn, _ = c_matches[-1]
            assert spawn.get("resume") == state["s1_thread1"], f"新 Claude 进程未使用 --resume 恢复原线程：{spawn.get('resume')}"
            events = self.read_trace_events("claude", spawn["pid"])
            user_texts = [e["text"] for e in events if e.get("kind") == "user"]
            assert user_texts and "增量交接上下文" in user_texts[0], \
                f"未投递增量交接上下文：{user_texts[:1]}"
            return f"--resume={spawn['resume']}，增量交接字符数 {len(user_texts[0])}"
        self.run_case(G, "P1-4 切回原 Claude 引擎：--resume 恢复原线程且只发增量交接上下文", t_handoff_back_delta)

        def t_agy_thread_resume_and_back():
            sid = state["sid"]
            self.send_msg(sid, "再次交给 Antigravity 接续", target_handoff={"agent": "antigravity"})
            s = wait_until(lambda: (
                (lambda x: x if x["provider"] == "antigravity" and x["status"] == "idle" and x.get("threadId") == state["agy_tid1"] else None
                )(self.get_session(sid))
            ), timeout=25, desc="二次切回 Antigravity 复用原 ACP threadId")
            assert s["threadId"] == state["agy_tid1"], f"ACP 原生线程未复用：{s['threadId']}"
            # 本次恢复的 worker 应以 session/resume 恢复而非 session/new
            matches = [m for m in self.trace_files_for_prompt("再次交给 Antigravity") if m[1]["kind"] == "antigravity"]
            assert matches, "未找到二次切回 Antigravity 的进程 trace"
            spawn = matches[-1][1]
            events = self.read_trace_events("agy", spawn["pid"])
            inits = [e for e in events if e.get("kind") == "acp_session_init"]
            assert inits and inits[0]["method"] == "session/resume" and inits[0]["reqSessionId"] == state["agy_tid1"], \
                f"ACP 未通过 session/resume 恢复原线程：{inits}"
            # 切回 Claude，保证后续忙碌拒绝用例在 Claude 会话上验证
            self.send_msg(sid, "切回 Claude 继续", target_handoff={"agent": "claude"})
            wait_until(lambda: self.get_session(sid)["provider"] == "claude" and self.get_session(sid)["status"] == "idle" and self.get_session(sid)["threadId"] == state["s1_thread1"], timeout=25, desc="切回 Claude 空闲")
            return f"Antigravity session/resume 恢复原线程 {state['agy_tid1']}"
        self.run_case(G, "P1-4b 再次切至 Antigravity：session/resume 恢复原 ACP 线程", t_agy_thread_resume_and_back)

        def t_busy_reject():
            sid = state["sid"]
            self.send_msg(sid, "[[SLOW_4S]] 请慢慢执行")
            wait_until(lambda: self.get_session(sid)["status"] == "running", timeout=10, desc="会话进入 running")
            st, body = self.send_msg(sid, "@antigravity 运行中尝试接力", target_handoff={"agent": "antigravity"}, expect_status=None)
            assert st == 400, f"运行中 @ 交接应拒绝（400），实际 {st} {body}"
            st2, body2 = self.api("POST", f"/api/ai/sessions/{sid}/handoff", {"agent": "antigravity"})
            assert st2 in (400, 409), f"运行中 REST handoff 应拒绝，实际 {st2} {body2}"
            assert self.get_session(sid)["provider"] == "claude", "忙碌拒绝后引擎被改变"
            wait_until(lambda: self.get_session(sid)["status"] == "idle", timeout=15, desc="慢任务回合结束恢复 idle")
        self.run_case(G, "P1-5 会话运行中显式接力与 handoff 接口均被拒绝且引擎不变", t_busy_reject)
        self.s1 = state["sid"]

    # ---------------- Phase 2 ----------------
    def run_phase2(self):
        G = "Phase2"
        sid = self.s1
        state = {}

        def t_parent_token():
            url, token, info = self.find_session_token(sid)
            state["mcpUrl"], state["token"] = url, token
            # 工具约定：同项目会话可读摘要；但 tb_session_send 只能发给本父会话名下的委托子会话
            is_err_read, _p_read, _ = self.mcp_tool(url, token, "tb_session_read", {"sessionId": sid, "limit": 5})
            assert not is_err_read, "父会话 token 读取自身会话失败"
            st, other = self.api("POST", "/api/ai/sessions", {
                "provider": "claude", "projectPath": str(self.ws), "permissionMode": "default", "planMode": False,
            })
            other_id = other["id"]
            err, payload, _ = self.mcp_tool(url, token, "tb_session_send", {"sessionId": other_id, "text": "越权续发测试"})
            assert err and payload.get("error") == "session_forbidden", f"向非本人派生子会话续发未被拦截：{err} {payload}"
            self.api("POST", f"/api/ai/sessions/{other_id}/stop")
            state["other_id"] = other_id
            return f"MCP {url}，非本父派生子会话续发被 session_forbidden 拦截"
        self.run_case(G, "P2-1 会话级 Grant 生效且拦截向非本父派生子会话续发指令", t_parent_token)

        def t_delegate_and_idem():
            url, token = state["mcpUrl"], state["token"]
            req_id = "e2e-dedup-" + uuid.uuid4().hex[:8]
            err, p1, _ = self.mcp_tool(url, token, "tb_delegate_task", {
                "task": "E2E 直接 MCP 派发子任务：报告 E2E_CHILD_OK", "target": {"agent": "antigravity"},
                "title": "E2E直接派发-A", "role": "research", "mode": "async", "clientRequestId": req_id,
            })
            assert not err and p1.get("childSessionId"), f"tb_delegate_task 失败：{p1}"
            cid = p1["childSessionId"]
            err2, p2, _ = self.mcp_tool(url, token, "tb_delegate_task", {
                "task": "E2E 直接 MCP 派发子任务：报告 E2E_CHILD_OK", "target": {"agent": "antigravity"},
                "title": "E2E直接派发-A", "role": "research", "mode": "async", "clientRequestId": req_id,
            })
            assert not err2 and p2.get("deduplicated") is True and p2.get("childSessionId") == cid, \
                f"幂等去重失败（应优先于并发限流命中已有子任务）：{p2}"

            child = wait_until(lambda: (
                (lambda x: x if x["status"] == "idle" and any("E2E_AGY_OK" in m.get("text", "") for m in x.get("messages", [])) else None
                )(self.get_session(cid))
            ), timeout=30, desc="委托子会话执行完成")
            assert child.get("delegatedFrom", {}).get("parentSessionId") == sid, f"子会话 delegatedFrom 异常：{child.get('delegatedFrom')}"
            assert child.get("hiddenInList") is True, "委托子会话未隐藏出普通会话列表"
            assert child.get("provider") == "antigravity"

            parent = self.get_session(sid)
            ag = next((a for a in parent.get("agents", []) if a.get("childSessionId") == cid), None)
            assert ag, f"父会话 agents 中未找到委托条目：{parent.get('agents')}"
            assert ag.get("origin") == "delegated" and ag.get("provider") == "antigravity", f"agent 元数据异常：{ag}"
            assert ag.get("role") == "research"

            # 等待自动唤醒：delegationWake 通知 + 父会话收到唤醒输入并回复
            parent = wait_until(lambda: (
                (lambda x: x if any((m.get("systemNotice") or {}).get("kind") == "delegationWake" and (m.get("systemNotice") or {}).get("childSessionId") == cid for m in x.get("messages", []))
                   and any("E2E_WAKE_ACK" in m.get("text", "") for m in x.get("messages", []))
                   and x["status"] == "idle" else None
                )(self.get_session(sid))
            ), timeout=30, desc="父会话收到自动唤醒并完成唤醒回合")
            wake_notices = [m for m in parent["messages"] if (m.get("systemNotice") or {}).get("kind") == "delegationWake"]
            wake_inputs = [m for m in parent["messages"] if m.get("role") == "user" and "<delegation_result" in m.get("text", "")]
            time.sleep(2.0)
            after = self.get_session(sid)
            assert len([m for m in after["messages"] if (m.get("systemNotice") or {}).get("kind") == "delegationWake"]) == 1 == len(wake_notices), "唤醒通知不唯一"
            assert len(wake_inputs) == 1 and len([m for m in after["messages"] if m.get("role") == "user" and "<delegation_result" in m.get("text", "")]) == 1, \
                "唤醒输入重复投递"
            ag_after = next(a for a in after.get("agents", []) if a.get("childSessionId") == cid)
            assert ag_after.get("status") == "completed", f"父会话 agents 条目状态未同步完成：{ag_after.get('status')}"
            state["child_id"] = cid
            state["task_id"] = p1["taskId"]
            return f"childSessionId={cid}，幂等命中未重复创建，自动唤醒恰好 1 次"
        self.run_case(G, "P2-2 tb_delegate_task 幂等键、子会话元数据、父 agents 挂载与单次自动唤醒", t_delegate_and_idem)

        def t_self_delegate_and_steer_send():
            # 通过 MCP tb_session_send 向已完成子会话续发（也验证父模型 MCP 调用链路）
            url, token = state["mcpUrl"], state["token"]
            child = state["child_id"]
            before_assistant = sum(1 for m in self.get_session(child)["messages"] if m.get("role") == "assistant")
            err, p, _ = self.mcp_tool(url, token, "tb_session_send", {"sessionId": child, "text": "续跑指令：插话测试补充说明"})
            assert not err, f"tb_session_send 失败：{p}"
            child_s = wait_until(lambda: (
                (lambda x: x if x["status"] == "idle" and sum(1 for m in x.get("messages", []) if m.get("role") == "assistant") > before_assistant else None
                )(self.get_session(child))
            ), timeout=25, desc="续跑子会话收到续发指令并回复")
            assert any("STEER_ACK" in m.get("text", "") for m in child_s["messages"] if m.get("role") == "assistant"), "子会话未按续跑指令回复"

            # 状态与任务取消工具路径
            is_err, st_payload, _ = self.mcp_tool(url, token, "tb_task_status", {"taskId": state["task_id"]})
            assert not is_err, f"tb_task_status 异常：{st_payload}"
            is_err_c, cancel_payload, _ = self.mcp_tool(url, token, "tb_task_cancel", {"taskId": state["task_id"], "reason": "E2E取消验证"})
            assert not is_err_c, f"tb_task_cancel 异常：{cancel_payload}"
        self.run_case(G, "P2-3 tb_session_send 续跑子会话与 tb_task_status / tb_task_cancel 调用", t_self_delegate_and_steer_send)

        def t_self_delegation_by_model():
            # 让 Mock Claude 自主经 HTTP MCP 调 tb_delegate_task，验证真实模型侧工具回路
            before_children = sum(1 for m in self.get_session(sid)["messages"] if m.get("role") == "user" and "E2E 模型自派发" in m.get("text", ""))
            self.send_msg(sid, "[[DELEGATE_AGY]] 请把这部分工作交给 Antigravity 执行")
            parent = wait_until(lambda: (
                (lambda x: x if any("E2E_SELF_DELEGATE" in m.get("text", "") for m in x.get("messages", [])) and x["status"] == "idle" else None
                )(self.get_session(sid))
            ), timeout=25, desc="父模型完成 MCP 自派发")
            wait_until(lambda: self._wait_self_delegate_child(before_children), timeout=40, desc="自派发子任务完成")
            # 父会话二次自动唤醒（同一父会话不同子任务各自唤醒一次）
            parent = wait_until(lambda: (
                (lambda x: x if sum(1 for m in x.get("messages", []) if (m.get("systemNotice") or {}).get("kind") == "delegationWake") >= 2 and x["status"] == "idle" else None
                )(self.get_session(sid))
            ), timeout=30, desc="第二个子任务完成触发父会话第二次自动唤醒")
            return f"父会话 delegationWake 总数={sum(1 for m in parent['messages'] if (m.get('systemNotice') or {}).get('kind') == 'delegationWake')}（不同子任务各 1 次）"
        self.run_case(G, "P2-4 Mock 父 CLI 经真实 MCP HTTP 自主调用 tb_delegate_task 并触发自动唤醒", t_self_delegation_by_model)
        self.s1_mcp = (state["mcpUrl"], state["token"])

    def _wait_self_delegate_child(self, _before):
        st, children = self.api("GET", "/api/ai/sessions")
        for c in children:
            if c.get("title") != "E2E自派发子会话":
                continue
            full = self.get_session(c["id"])
            if full["status"] == "idle" and full.get("delegatedFrom", {}).get("parentSessionId") == self.s1 \
                    and any("E2E_AGY_OK" in m.get("text", "") for m in full.get("messages", [])):
                # 且其父已唤醒针对该 child
                parent = self.get_session(self.s1)
                cid = c["id"]
                if any((m.get("systemNotice") or {}).get("childSessionId") == cid for m in parent["messages"]):
                    return full
        return None

    # ---------------- Phase 3 ----------------
    def run_phase3(self):
        G = "Phase3"
        url, token = self.s1_mcp
        state = {}

        def t_permission_escalation():
            # 当前父会话权限 default -> 请求 bypassPermissions 应拒绝
            parent = self.get_session(self.s1)
            assert (parent.get("permissionMode") or "default") == "default", f"父会话权限非 default：{parent.get('permissionMode')}"
            before_agents = len(parent.get("agents", []))
            err, p, _ = self.mcp_tool(url, token, "tb_delegate_task", {
                "task": "尝试越权执行", "target": {"agent": "antigravity"},
                "permissionMode": "bypassPermissions", "clientRequestId": "esc-" + uuid.uuid4().hex[:6],
            })
            assert err and p.get("error") == "permission_escalation_forbidden", f"权限升级未被拦截：{err} {p}"
            assert len(self.get_session(self.s1).get("agents", [])) == before_agents, "被拒绝后仍创建了子代理条目"

            # Plan 父会话拒绝 implementation 角色
            st, sp = self.api("POST", "/api/ai/sessions", {
                "provider": "claude", "projectPath": str(self.ws), "permissionMode": "default", "planMode": True,
            })
            assert st == 200
            self.send_msg(sp["id"], "计划模式首轮请求 E2E_PLAN_MARKER")
            wait_until(lambda: self.get_session(sp["id"])["status"] == "idle" and self.get_session(sp["id"]).get("threadId"), timeout=20, desc="Plan 会话首轮完成")
            p_url, p_token, _ = self.find_session_token(sp["id"])
            err2, p2, _ = self.mcp_tool(p_url, p_token, "tb_delegate_task", {
                "task": "直接修改代码实施", "target": {"agent": "antigravity"}, "role": "implementation",
            })
            assert err2 and p2.get("error") == "permission_escalation_forbidden", f"Plan 模式实施派发未被拦截：{err2} {p2}"
            self.api("POST", f"/api/ai/sessions/{sp['id']}/stop")
        self.run_case(G, "P3-1 权限单调不升级：default→bypassPermissions 与 Plan→implementation 均拒绝", t_permission_escalation)

        def t_concurrency_limit():
            # 服务端 DELEGATE_MAX_CONCURRENCY=1：先跑一个慢子任务，再派发第二个应触发限流
            err1, p1, _ = self.mcp_tool(url, token, "tb_delegate_task", {
                "task": "[[E2E_SLOW_CHILD]] 慢任务占用并发槽位", "target": {"agent": "antigravity"},
                "title": "E2E限流占位子任务", "mode": "async", "clientRequestId": "conc1-" + uuid.uuid4().hex[:6],
            })
            assert not err1, f"占位慢子任务创建失败：{p1}"
            cid1 = p1["childSessionId"]
            try:
                wait_until(lambda: self.get_session(cid1)["status"] == "running", timeout=15, desc="占位慢子任务进入 running")
                err2, p2, _ = self.mcp_tool(url, token, "tb_delegate_task", {
                    "task": "并发超出的第二个子任务", "target": {"agent": "antigravity"},
                    "mode": "async", "clientRequestId": "conc2-" + uuid.uuid4().hex[:6],
                })
                assert err2 and p2.get("error") == "delegation_concurrency_limit", f"并发限流未触发：{err2} {p2}"
                # 等待慢子任务完成并唤醒父会话后再继续
                wait_until(lambda: self.get_session(cid1)["status"] == "idle", timeout=15, desc="慢子任务完成")
                return f"并发上限=1 时第二个派发返回 {p2.get('error')}"
            finally:
                self.mcp_tool(url, token, "tb_task_cancel", {"taskId": p1["taskId"], "reason": "并发测试清理"})
                wait_until(lambda: self.get_session(self.s1)["status"] == "idle", timeout=20, desc="父会话处理完限流占位唤醒")
        self.run_case(G, "P3-2 账号/供应商并发限流：上限 1 时第二个委托返回 delegation_concurrency_limit", t_concurrency_limit)

        def t_worktree_api():
            # 确保父会话空闲
            wait_until(lambda: self.get_session(self.s1)["status"] == "idle", timeout=20, desc="父会话空闲")
            err, p, _ = self.mcp_tool(url, token, "tb_delegate_task", {
                "task": "E2E_WT_TASK 请在隔离工作副本中修改 README 并新增文件", "target": {"agent": "antigravity"},
                "title": "E2E-Worktree-API", "role": "implementation", "isolation": "worktree", "mode": "async",
                "clientRequestId": "wt-api-" + uuid.uuid4().hex[:6],
            })
            assert not err and p.get("childSessionId"), f"Worktree 派发失败：{p}"
            cid = p["childSessionId"]
            child = wait_until(lambda: (
                (lambda x: x if x["status"] == "idle" and any("E2E_WT_UNCOMMITTED_DONE" in m.get("text", "") for m in x.get("messages", [])) else None
                )(self.get_session(cid))
            ), timeout=35, desc="Worktree 子会话完成并写入未提交改动")
            wt = child.get("worktree")
            assert wt and wt.get("path"), f"子会话缺少 worktree 信息：{child.get('worktree')}"
            assert wt.get("baseBranch") == "master", f"基线分支异常：{wt}"
            wt_path = Path(wt["path"])
            assert (wt_path / "e2e-worktree.txt").exists(), "隔离目录中未生成子会话文件"
            assert not (self.ws / "e2e-worktree.txt").exists(), "未提交隔离改动泄漏到了主仓库"
            origin_readme = (self.ws / "README.md").read_text(encoding="utf-8")
            assert "e2e-worktree-change" not in origin_readme, "主仓库 README 被隔离子会话污染"

            # 父 agents 卡片 worktreeIsolated 标记
            parent = self.get_session(self.s1)
            ag = next((a for a in parent["agents"] if a.get("childSessionId") == cid), None)
            assert ag and ag.get("worktreeIsolated") is True, f"父卡片未标记 worktreeIsolated：{ag}"

            # Diff 接口
            st, diff = self.api("POST", f"/api/ai/sessions/{cid}/worktree-diff", {})
            assert st == 200 and diff.get("baseBranch") == "master" and "e2e-worktree-change" in diff.get("diff", "") and diff.get("uncommittedLines", 0) >= 1, \
                f"worktree-diff 返回异常：{st} {str(diff)[:300]}"

            # 未提交修改禁止合并
            st_m, m_body = self.api("POST", f"/api/ai/sessions/{cid}/worktree-merge", {})
            assert st_m == 400 and "未提交" in str(m_body), f"未提交合并应返回 400，实际 {st_m} {m_body}"

            # 提交子分支后合并成功
            subprocess.run(["git", "-C", str(wt_path), "add", "."], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(wt_path), "-c", "user.name=E2E", "-c", "user.email=e2e@example.com",
                            "commit", "-m", "e2e worktree child commit"], check=True, capture_output=True)
            st_m2, m2 = self.api("POST", f"/api/ai/sessions/{cid}/worktree-merge", {})
            assert st_m2 == 200 and "合并" in (m2.get("message") or ""), f"提交后合并仍失败：{st_m2} {m2}"
            merged_readme = (self.ws / "README.md").read_text(encoding="utf-8")
            assert "e2e-worktree-change" in merged_readme and (self.ws / "e2e-worktree.txt").exists(), "合并后主仓库未包含子分支改动"
            assert self.get_session(cid).get("worktree") is None, "合并后会话 worktree 字段未清空"

            # 预先创建 UI 演示用 Worktree 子任务（已提交、未合并，供 HUD 分支 Diff 与确认合并按钮测试）
            err3, p3, _ = self.mcp_tool(url, token, "tb_delegate_task", {
                "task": "E2E_WT_UI_TASK 请在隔离分支写入已提交的改动供界面演示合并", "target": {"agent": "antigravity"},
                "title": "E2E-Worktree-UI", "role": "implementation", "isolation": "worktree", "mode": "async",
                "clientRequestId": "wt-ui-" + uuid.uuid4().hex[:6],
            })
            assert not err3, f"UI Worktree 派发失败：{p3}"
            ui_wt_cid = p3["childSessionId"]
            wait_until(lambda: (
                (lambda x: x if x["status"] == "idle" and any("E2E_WT_COMMIT_DONE" in m.get("text", "") for m in x.get("messages", [])) else None
                )(self.get_session(ui_wt_cid))
            ), timeout=35, desc="UI Worktree 子会话提交完成")
            state["ui_wt_cid"] = ui_wt_cid
            wait_until(lambda: self.get_session(self.s1)["status"] == "idle", timeout=20, desc="Worktree 唤醒后主控回到 idle")
            return f"API Worktree 隔离/拒绝脏合并/提交合并全通；UI 演示子会话={ui_wt_cid}"
        self.run_case(G, "P3-3 Worktree 隔离创建、Diff、未提交拒合、提交合并 REST 全链路", t_worktree_api)
        self.ui_wt_cid = state["ui_wt_cid"]

    # ---------------- UI E2E (Playwright) ----------------
    def run_ui(self):
        G = "UI"
        from playwright.sync_api import sync_playwright

        # 在打开浏览器前写入 saved_tabs，使 App 启动恢复时直接激活目标原生聊天页。
        tab = {
            "key": f"agent:{self.s1}", "sessionId": self.s1, "title": self.get_session(self.s1).get("title") or "E2E会话",
            "provider": "claude", "projectPath": str(self.ws), "model": self.get_session(self.s1).get("model"),
            "openedAt": int(time.time() * 1000),
        }
        saved = {
            "tabs": [], "activeIndex": 0, "agentTabs": [tab], "activeAgentTabKey": tab["key"],
            "agentChatActive": True, "recentTabs": [f"a:{tab['key']}"],
        }
        st, wr = self.api("POST", "/api/desktop/invoke/write_client_data",
                          {"key": "web_saved_tabs", "content": json.dumps(saved, ensure_ascii=False)})
        assert st == 200, f"写入 web_saved_tabs 失败：{st} {wr}"

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
            page = ctx.new_page()
            self._page = page
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            try:
                def ui_open():
                    page.goto(self.base(), wait_until="domcontentloaded")
                    pwd = page.locator('input[type="password"]')
                    pwd.wait_for(state="visible", timeout=15000)
                    pwd.fill(PASSWORD)
                    page.locator('button[type="submit"]').click()
                    page.locator(".agent-input").wait_for(state="visible", timeout=30000)
                ui_open()
                self.run_ui_case(G, "U1 登录完整网页并打开原生 AI 会话页", lambda: "已登录且 .agent-input 可见")

                def u2_hud_and_badges():
                    hud = page.locator(".agent-mission-hud")
                    hud.wait_for(state="visible", timeout=10000)
                    page.locator(".agent-model-divider.delegation-wake").first.wait_for(state="visible", timeout=10000)
                    assert page.locator(".agent-provider-badge").count() >= 1, "未渲染跨引擎来源徽章 .agent-provider-badge"
                    # Mission HUD 默认折叠 -> 点击展开
                    board = page.locator(".agent-mission-board")
                    toggle = page.locator(".agent-mission-toggle")
                    if toggle.get_attribute("aria-expanded") != "true":
                        toggle.click()
                    board.wait_for(state="visible", timeout=5000)
                    assert page.locator(".agent-mission-card").count() >= 1, "Mission HUD 无子任务卡片"
                    page.screenshot(path=str(self.shots / "u2-mission-hud.png"))
                    return f"HUD 卡片 {page.locator('.agent-mission-card').count()} 张，唤醒分隔条与引擎徽章均渲染"
                self.run_ui_case(G, "U2 Mission HUD 展开、子任务卡片、delegationWake 唤醒分隔条与跨引擎徽章", u2_hud_and_badges)

                def u3_worktree_diff_and_merge():
                    cards = page.locator(".agent-mission-card", has_text="E2E-Worktree-UI")
                    cards.first.wait_for(state="visible", timeout=5000)
                    card = cards.first
                    assert card.locator(".agent-mission-wt-chip").is_visible(), "Worktree 卡片缺少 Worktree 隔离标签"
                    card.locator("button", has_text="分支 Diff").click()
                    panel = page.locator(".agent-mission-wt-panel")
                    panel.wait_for(state="visible", timeout=10000)
                    page.locator(".agent-mission-wt-panel pre.agent-mission-wt-diff").wait_for(state="visible", timeout=15000)
                    panel_text = panel.inner_text()
                    assert "README.md" in panel_text or "e2e-worktree" in panel_text, f"Diff 面板内容异常：{panel_text[:200]}"
                    page.screenshot(path=str(self.shots / "u3-worktree-diff.png"))
                    page.locator(".agent-mission-wt-panel button", has_text="关闭").click()
                    # 两步确认合并
                    card.locator("button", has_text="合并分支").click()
                    card.locator("button", has_text="确认合并").click()
                    page.locator(".agent-mission-wt-merge-note").filter(has_text="合并成功").wait_for(state="visible", timeout=20000)
                    assert self.get_session(self.ui_wt_cid).get("worktree") is None, "UI 合并后子会话 worktree 未清空"
                    page.screenshot(path=str(self.shots / "u3-worktree-merged.png"))
                    return "分支 Diff 面板与二次确认合并均成功"
                self.run_ui_case(G, "U3 Mission HUD Worktree 分支 Diff 查看与二次确认合并按钮", u3_worktree_diff_and_merge)

                def u4_drawer_steer():
                    # 找一个普通（非 worktree）委托卡片查看并插话
                    parent = self.get_session(self.s1)
                    normal_cid = next(a["childSessionId"] for a in parent["agents"]
                                      if a.get("origin") == "delegated" and not a.get("worktreeIsolated")
                                      and self.get_session(a["childSessionId"]).get("worktree") is None)
                    # 用标题定位其卡片（卡片 title 等于 agent.name）
                    target_agent = next(a for a in parent["agents"] if a.get("childSessionId") == normal_cid)
                    cards = page.locator(".agent-mission-card", has_text=target_agent["name"])
                    card = cards.first
                    card.locator("button", has_text="查看").first.click()
                    drawer = page.locator(".agent-drawer")
                    drawer.wait_for(state="visible", timeout=8000)
                    inp = drawer.locator(".agent-drawer-deleg-input")
                    inp.wait_for(state="visible", timeout=10000)
                    page.wait_for_selector(".agent-drawer-bubble.assistant", timeout=10000)
                    steer_text = f"插话测试 STEER_E2E_{int(time.time())}"
                    inp.fill(steer_text)
                    drawer.locator(".agent-drawer-deleg-send").click()
                    page.wait_for_function(
                        "(txt) => Array.from(document.querySelectorAll('.agent-drawer-bubble.assistant')).some(el => el.textContent.includes('STEER_ACK') && document.querySelector('.agent-drawer-body') && document.querySelector('.agent-drawer-body').textContent.includes(txt))",
                        arg=steer_text, timeout=20000,
                    )
                    page.screenshot(path=str(self.shots / "u4-agent-drawer-steer.png"))
                    drawer.locator(".agent-drawer-close").click()
                    drawer.wait_for(state="hidden", timeout=5000)
                    return f"抽屉内插话已实时发送给子会话 {normal_cid[:8]} 并收到 STEER_ACK 回复"
                self.run_ui_case(G, "U4 AgentDrawer 加载委托子会话聊天记录、发送插话并收到实时回复", u4_drawer_steer)

                def u5_at_menu():
                    box = page.locator(".agent-input")
                    box.click()
                    box.fill("")
                    box.press_sequentially("@")
                    menu = page.locator(".agent-mention-menu")
                    menu.wait_for(state="visible", timeout=6000)
                    labels = menu.locator(".agent-mention-group-label").all_inner_texts()
                    assert any("Agent" in l for l in labels), f"@ 候选缺少 Agent 分组标题：{labels}"
                    assert menu.locator(".agent-mention-item").count() >= 1
                    page.screenshot(path=str(self.shots / "u5-at-mention.png"))
                    box.fill("")
                    return f"@ 补全菜单出现，分组标题={labels}"
                self.run_ui_case(G, "U5 输入 @ 弹出 Agent/文件分组补全菜单", u5_at_menu)

                def u6_mode_banners():
                    box = page.locator(".agent-input")
                    box.fill("@antigravity 接力验证")
                    handoff_banner = page.locator(".agent-mode-banner.handoff")
                    handoff_banner.wait_for(state="visible", timeout=5000)
                    handoff_banner.locator("button", has_text="改为句中派发").click()
                    delegate_banner = page.locator(".agent-mode-banner.delegate")
                    delegate_banner.wait_for(state="visible", timeout=5000)
                    val = box.input_value()
                    assert val.startswith("agent:antigravity "), f"改为句中派发后的草稿不符合预期：{val}"

                    box.click()
                    box.press("Control+A")
                    box.press("Backspace")
                    box.press_sequentially("@claude 仅文本提及验证")
                    handoff_banner2 = page.locator(".agent-mode-banner.handoff")
                    handoff_banner2.wait_for(state="visible", timeout=5000)
                    handoff_banner2.locator("button", has_text="仅作为文本提及").click()
                    page.wait_for_function("() => !document.querySelector('.agent-mode-banner.handoff')", timeout=5000)
                    assert box.input_value().startswith("@claude"), "仅文本提及不应改写原始输入"
                    box.fill("")
                    return "行首模式 A → 改为句中派发切换模式 B、仅文本提及关闭横幅均正常"
                self.run_ui_case(G, "U6 行首接力模式横幅、改为句中派发与仅作为文本提及切换", u6_mode_banners)

                def u7_templates():
                    page.locator('.agent-dispatch-template-anchor button[aria-label="多 Agent 编排模板"]').click()
                    menu = page.locator(".agent-dispatch-template-menu")
                    menu.wait_for(state="visible", timeout=5000)
                    item = menu.locator(".agent-dispatch-template-item", has_text="/plan-impl-review")
                    item.click()
                    val = page.locator(".agent-input").input_value()
                    assert val.startswith("请先基于当前仓库现状制定分步实施计划"), f"模板未填入输入框：{val[:60]}"
                    page.screenshot(path=str(self.shots / "u7-templates.png"))
                    page.locator(".agent-input").fill("")
                    return f"一键填入 /plan-impl-review 模板（{len(val)} 字）"
                self.run_ui_case(G, "U7 编排模板菜单打开并一键填入 /plan-impl-review", u7_templates)
            finally:
                if page.locator(".agent-mission-hud").count() == 0 or errors:
                    page.screenshot(path=str(self.shots / "ui-final-state.png"))
                browser.close()

    def run(self):
        started = time.time()
        try:
            print(f"E2E 工作目录：{self.root}", flush=True)
            print(f"服务端二进制：{SERVER_BIN}（存在={SERVER_BIN.exists()}）", flush=True)
            assert SERVER_BIN.exists(), f"找不到 {SERVER_BIN}，请先 cargo build --no-default-features --features server --bin terminal-buddy-server"
            assert (WEB_DIST / "index.html").exists(), f"找不到 {WEB_DIST / 'index.html'}，请先构建完整网页 dist"
            self.setup_workspace_and_mocks()
            self.start_server()
            print(f"服务端已启动：{self.base()}，工作区：{self.ws}", flush=True)
            self.run_phase1()
            self.run_phase2()
            self.run_phase3()
            self.run_ui()
        except Exception as e:
            traceback.print_exc()
            self.record("Setup", "环境/服务端/浏览器初始化", False, str(e))
        finally:
            self.stop_server()
            passed = sum(1 for r in self.case_results if r["ok"])
            failed = sum(1 for r in self.case_results if not r["ok"])
            report = {"passed": passed, "failed": failed, "durationSec": round(time.time() - started, 1),
                      "root": str(self.root), "cases": self.case_results}
            (self.root / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"\n=== E2E 汇总：通过 {passed}，失败 {failed}，耗时 {report['durationSec']}s ===", flush=True)
            print(f"产物目录（含 report.json、trace、服务端日志与截图）：{self.root}", flush=True)
            sys.exit(1 if failed else 0)

    def stop_server(self):
        if self.proc is not None and self.proc.poll() is None:
            try:
                if sys.platform == "win32":
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(self.proc.pid)], capture_output=True, timeout=20)
                else:
                    self.proc.kill()
            except Exception:
                pass
        for f in (getattr(self, "out_log", None), getattr(self, "err_log", None)):
            if f:
                try:
                    f.close()
                except Exception:
                    pass


def hud_text(page):
    return page.evaluate("() => { const el = document.querySelector('.agent-mission-hud'); return el ? el.textContent : ''; }")


if __name__ == "__main__":
    E2ERunner().run()
