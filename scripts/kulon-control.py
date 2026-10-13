#!/usr/bin/env python3
"""Local, idempotent launcher and read-only status panel for KULON.

The launcher never runs npm start, changes workflow publication, or writes
marketing data. It only starts the already-approved service entry points.
"""

import argparse
import base64
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


PROJECT = Path('/Users/allenlang/n8n项目')
PRIVATE = Path.home() / '.config/kulon'
FORMAL_LAUNCHER = PRIVATE / 'run-8787-formal.py'
TUNNEL_TOKEN = PRIVATE / 'cloudflare-brevo-tunnel.token'
CLOUDFLARED = PROJECT / '.tools/cloudflared'
EXPECTED_TUNNEL_ID = '2d0ac88a-b1c3-44b0-876e-af86f6ba9847'
WORKFLOWS = {
    '01 · Apollo 补全与营销排队': 'KcHwfYJ1pibUtcit',
    '02 · 按时区发送已排期邮件': '9aR9Pfftr3MNlPj3',
    '03 · 阿里邮箱询盘监控': 'a3b50ed7-42a1-47ce-b403-bb3ff3d5911d',
}
MONITOR_URL = 'http://127.0.0.1:8791'


def command(args, timeout=8):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=False)


def local_json(url, timeout=2):
    with urlopen(url, timeout=timeout) as response:
        return response.status, json.load(response)


def http_status(url, method='GET', data=None, timeout=3):
    try:
        with urlopen(Request(url, data=data, method=method, headers={
            'Content-Type': 'application/json',
        }), timeout=timeout) as response:
            return response.status
    except HTTPError as error:
        return error.code
    except (OSError, URLError):
        return None


def listener_pid(port):
    result = command(['lsof', '-nP', '-t', f'-iTCP:{port}', '-sTCP:LISTEN'], timeout=3)
    ids = [line.strip() for line in result.stdout.splitlines() if line.strip().isdigit()]
    if len(ids) > 1:
        raise RuntimeError(f'{port} 有多个监听进程，已停止自动启动')
    return int(ids[0]) if ids else None


def process_command(pid):
    result = command(['ps', '-p', str(pid), '-o', 'command='], timeout=3)
    return result.stdout.strip() if result.returncode == 0 else ''


def start_process(args, logfile, env=None):
    logfile.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(logfile, os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o600)
    with os.fdopen(fd, 'a') as output:
        return subprocess.Popen(args, cwd=PROJECT, env=env, stdin=subprocess.DEVNULL,
                                stdout=output, stderr=subprocess.STDOUT,
                                start_new_session=True, close_fds=True)


def wait_for(check, seconds=12):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(.2)
    return False


def tunnel_token_is_current():
    if not TUNNEL_TOKEN.is_file() or TUNNEL_TOKEN.stat().st_mode & 0o077:
        return False
    if TUNNEL_TOKEN.parent.stat().st_mode & 0o077:
        return False
    try:
        encoded = TUNNEL_TOKEN.read_text().strip()
        payload = json.loads(base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)))
        return payload.get('t') == EXPECTED_TUNNEL_ID
    except (ValueError, UnicodeError, OSError):
        return False


def tunnel_pids():
    result = command(['ps', '-axo', 'pid=,command='], timeout=4)
    found = []
    for line in result.stdout.splitlines():
        if 'cloudflared' not in line or 'tunnel run' not in line:
            continue
        pid, _, arguments = line.strip().partition(' ')
        if pid.isdigit():
            found.append((int(pid), arguments))
    return found


def marketing_health():
    try:
        code, data = local_json('http://127.0.0.1:8787/api/health')
        return data if code == 200 and data.get('ok') is True else None
    except (OSError, URLError, ValueError):
        return None


def start_marketing():
    pid = listener_pid(8787)
    if pid:
        cmdline = process_command(pid)
        if '/restricted-source/src/server.mjs' not in cmdline or not marketing_health():
            raise RuntimeError('8787 已被未知或不健康的进程占用；未替换该进程')
        return '已运行'
    checked = command(['/usr/bin/python3', str(FORMAL_LAUNCHER), '--check'], timeout=8)
    if checked.returncode != 0:
        raise RuntimeError('受限启动器预检失败；未使用原始 .env 启动')
    proc = start_process(['/usr/bin/python3', str(FORMAL_LAUNCHER)], PRIVATE / 'formal-8787.log')
    if not wait_for(marketing_health):
        if proc.poll() is None:
            proc.terminate()
        raise RuntimeError('8787 启动后健康检查失败')
    return '已启动'


def gateway_status():
    return http_status('http://127.0.0.1:8790/api/webhooks/brevo',
                       method='POST', data=b'[]', timeout=2)


def public_gateway_status():
    result = command([
        'curl', '-sS', '--max-time', '6', '-o', '/dev/null', '-w', '%{http_code}',
        '-X', 'POST', '-H', 'Content-Type: application/json', '--data', '[]',
        'https://brevo-webhook.kulon.net/api/webhooks/brevo',
    ], timeout=8)
    return int(result.stdout) if result.returncode == 0 and result.stdout.isdigit() else None


def start_gateway():
    pid = listener_pid(8790)
    if pid:
        if 'brevo-webhook-gateway.mjs' not in process_command(pid) or gateway_status() != 401:
            raise RuntimeError('8790 已被未知或鉴权异常的进程占用')
        return '已运行'
    env = os.environ.copy()
    env.update({'BREVO_GATEWAY_PORT': '8790',
                'BREVO_GATEWAY_TARGET': 'http://127.0.0.1:8787/api/webhooks/brevo'})
    proc = start_process(['/usr/local/bin/node', str(PROJECT / 'scripts/brevo-webhook-gateway.mjs')],
                         PRIVATE / 'brevo-gateway.log', env=env)
    if not wait_for(lambda: gateway_status() == 401):
        if proc.poll() is None:
            proc.terminate()
        raise RuntimeError('Gateway 未能安全转发鉴权请求')
    return '已启动'


def start_tunnel():
    running = tunnel_pids()
    expected_flag = f'--token-file {TUNNEL_TOKEN}'
    if running:
        if len(running) != 1 or expected_flag not in running[0][1]:
            raise RuntimeError('检测到其他 Tunnel 进程；未启动新连接器')
        return '已运行'
    if not CLOUDFLARED.is_file() or not tunnel_token_is_current():
        raise RuntimeError('新 Tunnel 程序或受限 Token 不可用；未连接公网')
    proc = start_process([str(CLOUDFLARED), 'tunnel', 'run', '--token-file', str(TUNNEL_TOKEN)],
                         PRIVATE / 'brevo-tunnel.log')
    if not wait_for(lambda: proc.poll() is None and bool(tunnel_pids()), seconds=5):
        raise RuntimeError('Tunnel 连接器未能启动')
    return '已启动'


def start_n8n():
    state = command(['docker', 'inspect', 'n8n', '--format', '{{.State.Status}}'], timeout=5)
    if state.returncode != 0:
        raise RuntimeError('既有 n8n 容器不存在；不会创建替代容器')
    if state.stdout.strip() != 'running':
        started = command(['docker', 'start', 'n8n'], timeout=20)
        if started.returncode != 0:
            raise RuntimeError('n8n 容器启动失败')
        label = '已启动'
    else:
        label = '已运行'
    if not wait_for(lambda: http_status('http://127.0.0.1:5678/healthz') == 200, seconds=20):
        raise RuntimeError('n8n 健康检查失败')
    return label


def start_monitor():
    pid = listener_pid(8791)
    if pid:
        if (http_status(MONITOR_URL + '/api/status') != 200
                or f"{PROJECT / 'scripts/kulon-control.py'} monitor" not in process_command(pid)):
            raise RuntimeError('8791 已被其他进程占用')
        return '已运行'
    proc = start_process(['/usr/bin/python3', str(PROJECT / 'scripts/kulon-control.py'), 'monitor'],
                         PRIVATE / 'kulon-monitor.log')
    if not wait_for(lambda: proc.poll() is None and http_status(MONITOR_URL + '/api/status') == 200):
        if proc.poll() is None:
            proc.terminate()
        raise RuntimeError('监控面板未能启动')
    return '已启动'


def start_all():
    lock_path = PRIVATE / 'launcher.lock'
    PRIVATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(lock_path, 'a') as lock:
        os.chmod(lock_path, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        for label, task in [('Marketing 8787', start_marketing),
                            ('Gateway 8790', start_gateway),
                            ('Cloudflare Tunnel', start_tunnel),
                            ('n8n 5678', start_n8n),
                            ('监控面板 8791', start_monitor)]:
            print(f'{label}: {task()}')
    print(f'监控面板：{MONITOR_URL}')


def database_counts():
    path = PROJECT / '.data/marketing.sqlite'
    if not path.is_file():
        return {}
    try:
        with sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=1) as db:
            return {
                'pending': db.execute("SELECT COUNT(*) FROM marketing_jobs WHERE status IN ('queued','retry','processing')").fetchone()[0],
                'suppressions': db.execute('SELECT COUNT(*) FROM marketing_suppressions').fetchone()[0],
                'second_touch_sent': db.execute("SELECT COUNT(*) FROM marketing_jobs WHERE campaign='second_touch_v1' AND status='sent'").fetchone()[0],
            }
    except sqlite3.Error:
        return {}


def workflow_state():
    result = command(['docker', 'exec', 'n8n', 'n8n', 'list:workflow', '--active=true', '--onlyId'], timeout=9)
    if result.returncode != 0:
        return {'state': 'warn', 'detail': '无法读取启用清单', 'items': []}
    active = {line.strip() for line in result.stdout.splitlines()}
    expected = set(WORKFLOWS.values())
    items = [{'name': name, 'active': identifier in active} for name, identifier in WORKFLOWS.items()]
    extra = active - expected - {'Error tracking disabled because this release is older than 6 weeks.'}
    okay = all(item['active'] for item in items) and not extra
    return {'state': 'ok' if okay else 'warn',
            'detail': '仅原版 01/02/03 启用' if okay else f'原版启用 {sum(item["active"] for item in items)}/3，其他启用 {len(extra)}',
            'items': items}


def status_snapshot():
    health = marketing_health()
    marketing_pid = listener_pid(8787)
    gateway_pid = listener_pid(8790)
    tunnel = tunnel_pids()
    n8n_http = http_status('http://127.0.0.1:5678/healthz')
    gateway_http = gateway_status() if gateway_pid else None
    public_http = public_gateway_status() if tunnel else None
    workflows = workflow_state() if n8n_http == 200 else {'state': 'off', 'detail': 'n8n 不可用', 'items': []}
    marketing = health.get('marketing', {}) if health else {}
    caps = health.get('capabilities', {}) if health else {}
    return {
        'updated_at': time.strftime('%Y-%m-%d %H:%M:%S %Z'),
        'services': {
            'marketing': {'state': 'ok' if health else 'off', 'detail': f'HTTP 200 · PID {marketing_pid}' if health else '健康检查失败'},
            'n8n': {'state': 'ok' if n8n_http == 200 else 'off', 'detail': 'HTTP 200' if n8n_http == 200 else '健康检查失败'},
            'gateway': {'state': 'ok' if gateway_http == 401 else 'off', 'detail': '127.0.0.1:8790 · 无令牌 401' if gateway_http == 401 else '鉴权或监听异常'},
            'tunnel': {'state': 'ok' if len(tunnel) == 1 and tunnel_token_is_current() else 'off', 'detail': '新连接器进程运行' if len(tunnel) == 1 else '连接器未运行'},
            'public': {'state': 'ok' if public_http == 401 else 'warn', 'detail': '公网无令牌 401' if public_http == 401 else '公网回调未通过安全探测'},
        },
        'workflows': workflows,
        'limits': {'companies': marketing.get('dailyCompanyLimit'), 'emails': health.get('dailySendLimit') if health else None,
                   'sent_today': marketing.get('emailsSentToday')},
        'switches': {'marketing': marketing.get('enabled'), 'apollo': marketing.get('researchEnabled'),
                     'sending': marketing.get('sendingEnabled'), 'imap': caps.get('mailbox'), 'mimo': caps.get('inboxAi')},
        'database': database_counts(),
    }


_cache_lock = threading.Lock()
_cache_time = 0.0
_cache_value = None


def cached_status():
    global _cache_time, _cache_value
    with _cache_lock:
        if _cache_value is None or time.monotonic() - _cache_time > 20:
            _cache_value = status_snapshot()
            _cache_time = time.monotonic()
        return _cache_value


PAGE = '''<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>KULON 运行监控</title><style>
:root{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#13342b;background:#f2f5f2}
body{max-width:1100px;margin:auto;padding:32px 20px}header{display:flex;justify-content:space-between;gap:16px;align-items:center;margin-bottom:26px}
h1{font-size:28px;margin:0}p{color:#61766e}a{color:#075b43;text-decoration:none;font-weight:600}a:hover{text-decoration:underline}
.links{display:flex;gap:18px;flex-wrap:wrap}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px}
.card{background:#fff;border:1px solid #dce5df;border-radius:14px;padding:18px;box-shadow:0 2px 12px #173d2910}
.label{font-size:13px;color:#698076}.value{font-size:19px;font-weight:700;margin:9px 0}.detail{font-size:13px;color:#63746c}
.ok{color:#117752}.warn{color:#ad7305}.off{color:#b33434}.metrics{display:flex;gap:30px;flex-wrap:wrap}
.metrics strong{display:block;font-size:25px}.workflow{padding:9px 0;border-bottom:1px solid #edf1ed}.workflow:last-child{border:0}
button{background:#145e47;color:white;border:0;border-radius:8px;padding:10px 16px;cursor:pointer}footer{margin-top:22px;font-size:12px;color:#7b8b83}
</style></head><body><header><div><h1>KULON 运行监控</h1><p>本机只读状态 · 不控制发送或工作流</p></div><button onclick="refresh()">刷新状态</button></header>
<nav class="links"><a href="http://127.0.0.1:8787/" target="_blank">打开 Marketing ↗</a><a href="http://127.0.0.1:5678/" target="_blank">打开 n8n ↗</a></nav>
<h2>服务</h2><div class="grid" id="services"></div>
<h2>自动化与业务开关</h2><div class="grid"><section class="card"><div class="label">原版 n8n 工作流</div><div class="value" id="workflow-state">读取中</div><div id="workflow-items"></div></section>
<section class="card"><div class="label">业务开关</div><div class="value" id="switches">读取中</div><div class="detail">营销 · Apollo · Brevo · IMAP · MiMo</div></section></div>
<h2>今日限额与数据保护</h2><section class="card metrics" id="metrics"></section><footer id="updated">读取中</footer>
<script>
const names={marketing:'Marketing 8787',n8n:'n8n 5678',gateway:'Webhook Gateway 8790',tunnel:'Cloudflare Tunnel',public:'公网回调'};
function node(tag,cls,text){const e=document.createElement(tag);e.className=cls;e.textContent=text;return e}
async function refresh(){try{const r=await fetch('/api/status',{cache:'no-store'});if(!r.ok)throw Error('状态接口异常');const s=await r.json();
const services=document.getElementById('services');services.replaceChildren();for(const [key,val] of Object.entries(s.services)){const c=node('section','card','');c.append(node('div','label',names[key]),node('div','value '+val.state,val.state==='ok'?'正常':val.state==='warn'?'待核对':'异常'),node('div','detail',val.detail));services.append(c)}
const wf=document.getElementById('workflow-state');wf.textContent=s.workflows.detail;wf.className='value '+s.workflows.state;
const items=document.getElementById('workflow-items');items.replaceChildren(...s.workflows.items.map(i=>node('div','workflow',`${i.active?'●':'○'} ${i.name}`)));
const sw=s.switches;document.getElementById('switches').textContent=Object.entries(sw).map(([k,v])=>`${k} ${v===true?'开':v===false?'关':'未知'}`).join(' · ');
const d=s.database,l=s.limits,m=document.getElementById('metrics');m.replaceChildren();for(const [label,value] of [['每日公司上限',l.companies],['每日邮件上限',l.emails],['今日已发送',l.sent_today],['待发任务',d.pending],['抑制记录',d.suppressions],['历史第二轮已发',d.second_touch_sent]]){const box=node('div','','');box.append(node('strong','',value??'—'),node('span','label',label));m.append(box)}
document.getElementById('updated').textContent='更新于 '+s.updated_at+' · 每 20 秒自动刷新';
}catch(e){document.getElementById('updated').textContent='无法读取监控状态：'+e.message}}
refresh();setInterval(refresh,20000);
</script></body></html>'''


class MonitorHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/':
            body = PAGE.encode()
            content_type = 'text/html; charset=utf-8'
        elif self.path == '/api/status':
            body = json.dumps(cached_status(), ensure_ascii=False).encode()
            content_type = 'application/json; charset=utf-8'
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Kulon-Monitor', '1')
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format_string, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description='KULON safe launcher and monitor')
    parser.add_argument('action', choices=['start', 'status', 'monitor'])
    args = parser.parse_args()
    if args.action == 'start':
        start_all()
    elif args.action == 'status':
        print(json.dumps(status_snapshot(), ensure_ascii=False, indent=2))
    else:
        server = ThreadingHTTPServer(('127.0.0.1', 8791), MonitorHandler)
        server.serve_forever()


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        print(f'启动停止：{error}', file=sys.stderr)
        raise SystemExit(1)
