#!/usr/bin/env python3
"""KULON 问卷接收端：网页表单 → 邮件回传。

- GET  /            返回同目录 index.html（静态文件）
- POST /submit      接收问卷表单（multipart/form-data 或 x-www-form-urlencoded），
                    校验后用企业邮箱 SMTP 把全部内容发到配置的收件邮箱。

只用 Python3 标准库（Ubuntu 22.04 自带），无任何第三方依赖。
配置读同目录 mail-config.json（含邮箱授权码，权限务必 600）。

安全措施：蜜罐字段、单请求 64KB 上限、同 IP 每小时 5 次限流、字段长度截断。
运行：python3 submit-server.py --port 8080
"""
import json
import os
import re
import smtplib
import sys
import time
import argparse
from collections import defaultdict, deque
from email.header import Header
from email.mime.image import MIMEImage
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.parser import BytesParser
from email.utils import formataddr, formatdate
from html import escape
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import parse_qs

BASE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE, 'mail-config.json')

with open(CONFIG_PATH, 'r', encoding='utf-8') as f:
    CONFIG = json.load(f)

SMTP_HOST = CONFIG.get('smtp_host', 'smtp.qiye.aliyun.com')
SMTP_PORT = int(CONFIG.get('smtp_port', 465))
SMTP_USER = CONFIG['smtp_user']
SMTP_PASS = CONFIG['smtp_pass']
MAIL_TO = CONFIG.get('to', ['allen@kulon.com'])
FROM_NAME = CONFIG.get('from_name', 'KULON Survey')

BANNER_IMG = os.path.join(BASE, 'kulon-banner.jpg')
FOOTER_IMG = os.path.join(BASE, 'kulon-footer.jpg')

MAX_BODY = 64 * 1024
RATE_LIMIT = 5          # 同一 IP 每小时最多提交次数
RATE_WINDOW = 3600
_hits = defaultdict(deque)

QUESTIONS = [
    ('q1_feedback_speed', '1. Account manager responsiveness'),
    ('q2_professionalism', '2. Account manager product expertise'),
    ('q3_friendliness', '3. Communication & friendliness'),
    ('q4_delivery_logistics', '4. Delivery speed & logistics'),
    ('q5_quality_support', '5. Product quality & technical support'),
]

MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.png': 'image/png', '.css': 'text/css', '.js': 'application/javascript',
}


def clean(value, limit=4000):
    value = (value or '').strip()
    return value[:limit]


def parse_multipart_fields(raw, ctype):
    """解析 multipart/form-data（浏览器 FormData 提交即此格式）→ 字段字典。"""
    head = ('Content-Type: %s\r\nMIME-Version: 1.0\r\n\r\n' % ctype).encode('utf-8', 'replace')
    msg = BytesParser().parsebytes(head + raw)
    if not msg.is_multipart():
        raise ValueError('not multipart')
    fields = {}
    for part in msg.walk():
        if part.get_content_maintype() == 'multipart':
            continue
        name = part.get_param('name', header='content-disposition')
        if name:
            payload = part.get_payload(decode=True) or b''
            fields[name] = payload.decode('utf-8', 'replace')
    return fields


def rate_limited(ip):
    now = time.time()
    q = _hits[ip]
    while q and now - q[0] > RATE_WINDOW:
        q.popleft()
    if len(q) >= RATE_LIMIT:
        return True
    q.append(now)
    return False


def build_email(fields):
    scores = []
    issues = []
    for key, label in QUESTIONS:
        score = clean(fields.get(key), 4)
        scores.append('%s: %s' % (label, score or '(blank)'))
        # 追问字段名约定：q1_issue / q2_issue ...
        note = clean(fields.get(key.split('_')[0] + '_issue'))
        if note:
            issues.append('[%s] %s' % (label, note))

    lines = []
    lines.append('Dear %s,' % (clean(fields.get('customer_name'), 80) or 'Valued Customer'))
    lines.append('KULON Customer Service Review — new submission')
    lines.append('Received: %s' % formatdate(localtime=True))
    lines.append('')
    lines.append('--- Ratings ---')
    lines.extend(scores)
    if issues:
        lines.append('')
        lines.append('--- Low-score notes ---')
        lines.extend(issues)
    suggestion = clean(fields.get('suggestion'))
    if suggestion:
        lines.append('')
        lines.append('--- Suggestions & Comments ---')
        lines.append(suggestion)
    lines.append('')
    lines.append('--- Contact (optional) ---')
    lines.append('Name: %s' % (clean(fields.get('name'), 200) or '(not given)'))
    lines.append('Company: %s' % (clean(fields.get('company'), 200) or '(not given)'))
    lines.append('Email: %s' % (clean(fields.get('email'), 200) or '(not given)'))
    return '\n'.join(lines)


def build_email_html(fields):
    """把客户填写内容渲染成与问卷同款的'填写好的模板'（HTML 邮件）。"""
    name = clean(fields.get('customer_name'), 80) or 'Valued Customer'
    cards = []
    for key, label in QUESTIONS:
        score = clean(fields.get(key), 4)
        note = clean(fields.get(key.split('_')[0] + '_issue'))
        dots = []
        for n in range(1, 11):
            sel = (str(n) == score)
            style = ('display:inline-block;width:24px;height:24px;line-height:24px;border-radius:50%;'
                     'text-align:center;font-size:11px;font-weight:bold;margin:0 2px;' +
                     ('background:#16324f;color:#ffffff;border:2px solid #16324f;' if sel
                      else 'background:#ffffff;color:#8a8168;border:2px solid #c8bd9f;'))
            dots.append('<span style="%s">%d</span>' % (style, n))
        note_html = ''
        if note:
            note_html = ('<div style="margin-top:10px;padding:10px 12px;background:#fff6e8;'
                         'border:1px solid #e0c9a0;border-radius:6px;font-size:13px;color:#2c3a47;">'
                         '<b>What happened:</b> %s</div>' % escape(note))
        cards.append(
            '<div style="background:#fdfaf3;border:1px solid #ddd2bd;border-radius:10px;margin:0 0 12px;padding:18px 20px;">'
            '<div style="font-size:15px;color:#16324f;font-weight:bold;margin-bottom:10px;">%s</div>'
            '<div>%s</div>'
            '<div style="margin-top:8px;font-size:12px;color:#8a8168;">Score: '
            '<b style="color:#16324f;font-size:14px;">%s</b> / 10</div>%s</div>'
            % (escape(label), ''.join(dots), escape(score or '-'), note_html))

    suggestion = clean(fields.get('suggestion'))
    sug_html = ''
    if suggestion:
        sug_html = ('<div style="background:#fdfaf3;border:1px solid #ddd2bd;border-radius:10px;margin:0 0 12px;padding:18px 20px;">'
                    '<div style="font-size:15px;color:#16324f;font-weight:bold;margin-bottom:10px;">Suggestions &amp; Comments</div>'
                    '<div style="font-size:13px;color:#2c3a47;line-height:1.9;">%s</div></div>'
                    % escape(suggestion).replace('\n', '<br>'))

    contact_bits = []
    for fkey, flabel in (('name', 'Name'), ('company', 'Company'), ('email', 'Email')):
        val = clean(fields.get(fkey), 200)
        if val:
            contact_bits.append('%s: %s' % (flabel, escape(val)))
    contact_html = ''
    if contact_bits:
        contact_html = ('<div style="background:#fdfaf3;border:1px solid #ddd2bd;border-radius:10px;margin:0 0 12px;padding:16px 20px;">'
                        '<div style="font-size:13px;color:#2c3a47;line-height:1.9;">%s</div></div>'
                        % '<br>'.join(contact_bits))

    return (
        '<div style="font-family:Arial,Helvetica,sans-serif;background:#f6f1e7;padding:18px;">'
        '<div style="max-width:660px;margin:0 auto;background:#f6f1e7;border:1px solid #c9c2b1;border-radius:10px;overflow:hidden;">'
        '<img src="cid:kulon-banner" alt="KULON" style="display:block;width:100%%;height:auto;border:0;">'
        '<div style="background:#16324f;text-align:center;padding:11px 16px;border-bottom:3px solid #b07d2b;">'
        '<span style="color:#e9d9b8;font-size:11px;letter-spacing:.3em;text-transform:uppercase;">Customer Service Review &mdash; completed</span></div>'
        '<div style="padding:24px 28px 8px;">'
        '<p style="font-size:15px;font-weight:bold;color:#2c3a47;margin:0 0 14px;">Dear %s,</p>'
        '<p style="font-size:13px;color:#8a8168;margin:0 0 16px;">Submitted: %s</p>'
        '%s%s%s</div>'
        '<div style="padding:0 28px 24px;">'
        '<img src="cid:kulon-footer" alt="KULON Electronics — After-sales Service Department" style="display:block;width:100%%;height:auto;"></div>'
        '</div></div>'
        % (escape(name), formatdate(localtime=True), ''.join(cards), sug_html, contact_html))


def send_email(fields):
    body_text = build_email(fields)
    body_html = build_email_html(fields)
    contact_email = clean(fields.get('email'), 200)
    subject_name = (clean(fields.get('customer_name'), 80) or clean(fields.get('company'), 80)
                    or clean(fields.get('name'), 80) or 'new response')
    alt = MIMEMultipart('alternative')
    alt.attach(MIMEText(body_text, 'plain', 'utf-8'))
    alt.attach(MIMEText(body_html, 'html', 'utf-8'))
    msg = MIMEMultipart('related')
    msg.attach(alt)
    for cid, path in (('kulon-banner', BANNER_IMG), ('kulon-footer', FOOTER_IMG)):
        if os.path.isfile(path):
            with open(path, 'rb') as f:
                img = MIMEImage(f.read())
            img.add_header('Content-ID', '<%s>' % cid)
            img.add_header('Content-Disposition', 'inline', filename=os.path.basename(path))
            msg.attach(img)
    msg['Subject'] = Header('Customer Review — %s' % subject_name, 'utf-8')
    msg['From'] = formataddr((str(Header(FROM_NAME, 'utf-8')), SMTP_USER))
    msg['To'] = ', '.join(MAIL_TO)
    if contact_email and re.match(r'^[^@\s]+@[^@\s]+\.[^@\s]+$', contact_email):
        msg['Reply-To'] = contact_email
    msg['Date'] = formatdate(localtime=True)
    with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=30) as server:
        server.login(SMTP_USER, SMTP_PASS)
        server.sendmail(SMTP_USER, MAIL_TO, msg.as_string())


class Handler(BaseHTTPRequestHandler):
    server_version = 'KulonSurvey/1.0'

    def _send(self, code, content_type, payload):
        self.send_response(code)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(payload)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(payload)

    # 只放行这些静态文件类型；mail-config.json（含授权码）永不对外。
    ALLOWED_STATIC = {'.html', '.jpg', '.jpeg', '.png', '.css', '.js'}

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/':
            path = '/index.html'
        rel = os.path.normpath(path.lstrip('/'))
        if rel.startswith('..'):
            self._send(403, 'text/plain; charset=utf-8', b'Forbidden')
            return
        full = os.path.join(BASE, rel)
        ext = os.path.splitext(full)[1].lower()
        if os.path.basename(full) == 'mail-config.json' or ext not in self.ALLOWED_STATIC:
            self._send(403, 'text/plain; charset=utf-8', b'Forbidden')
            return
        if not os.path.isfile(full):
            self._send(404, 'text/plain; charset=utf-8', b'Not Found')
            return
        with open(full, 'rb') as f:
            self._send(200, MIME_TYPES.get(ext, 'application/octet-stream'), f.read())

    def do_POST(self):
        if self.path.split('?')[0] != '/submit':
            self._send(404, 'text/plain; charset=utf-8', b'Not Found')
            return
        # 反代（nginx）场景取 X-Forwarded-For 首段作真实客户端 IP（nginx 侧以覆盖方式传入）
        ip = (self.headers.get('X-Forwarded-For') or self.client_address[0]).split(',')[0].strip()
        if rate_limited(ip):
            self._send(429, 'application/json; charset=utf-8',
                       json.dumps({'ok': False, 'error': 'too many submissions'}).encode())
            return
        try:
            length = int(self.headers.get('Content-Length', 0))
            if length <= 0 or length > MAX_BODY:
                raise ValueError('bad length')
            raw = self.rfile.read(length)
            ctype = self.headers.get('Content-Type', '')
            if 'application/json' in ctype:
                fields = {k: (v[0] if isinstance(v, list) else v)
                          for k, v in json.loads(raw.decode('utf-8')).items()}
            elif 'multipart/form-data' in ctype:
                # 浏览器 FormData 提交即此格式
                fields = parse_multipart_fields(raw, ctype)
            else:
                fields = {k: v[0] for k, v in parse_qs(raw.decode('utf-8'), keep_blank_values=True).items()}
            # 蜜罐命中 → 假装成功，不发信（机器人防护）
            if clean(fields.get('website'), 100):
                self._send(200, 'application/json; charset=utf-8', b'{"ok":true}')
                return
            # 五道评分必须在 1–10
            for key, _ in QUESTIONS:
                val = clean(fields.get(key), 4)
                if not re.match(r'^([1-9]|10)$', val):
                    raise ValueError('bad score')
            send_email(fields)
            self._send(200, 'application/json; charset=utf-8', b'{"ok":true}')
        except ValueError as exc:  # 校验/解析问题 → 400
            print('submit error: %r' % exc, file=sys.stderr)
            self._send(400, 'application/json; charset=utf-8',
                       json.dumps({'ok': False, 'error': 'invalid submission'}).encode())
        except Exception as exc:  # noqa: BLE001 —— 发信等运行期错误 → 500，细节只进日志
            print('submit send error: %r' % exc, file=sys.stderr)
            self._send(500, 'application/json; charset=utf-8',
                       json.dumps({'ok': False, 'error': 'mail delivery failed'}).encode())

    def log_message(self, fmt, *args):
        print('%s - %s' % (self.address_string(), fmt % args), file=sys.stderr)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=int(os.environ.get('PORT') or 8080))
    parser.add_argument('--host', default='127.0.0.1')
    args = parser.parse_args()
    server = HTTPServer((args.host, args.port), Handler)
    print('Kulon survey receiver on %s:%s' % (args.host, args.port), file=sys.stderr)
    server.serve_forever()


if __name__ == '__main__':
    main()
