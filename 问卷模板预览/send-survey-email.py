#!/usr/bin/env python3
"""把问卷邮件（终版 20261110 模板）发给测试客户邮箱。
- MIME 标准嵌套：related{alternative{纯文本, HTML}, 内嵌图}——保证 Gmail/Outlook 渲染 HTML 模板
- 按钮 href 替换为在线问卷链接（SHARE_LINK，可带 ?name=客户名称）
- 两张照片 CID 内嵌（cid:kulon-banner / cid:kulon-footer）
- 发件：service@kulon.com（企业邮箱 SMTP，授权码登录）
只用标准库。运行：/usr/bin/python3 send-survey-email.py
"""
import json
import os
import re
import smtplib
from email.header import Header
from email.mime.image import MIMEImage
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formataddr, formatdate

BASE = os.path.dirname(os.path.abspath(__file__))
DEPLOY_DIR = os.path.join(BASE, '..', '问卷网页部署')
TEMPLATE = os.path.join(BASE, '问卷邮件模板-终版-20261110.html')

SHARE_LINK = 'https://kulon-survey.app.workbuddy.host/?sharecode=RM6QQLHSWE&name=lxh'
TO = 'test-recipient@example.com'
SUBJECT = 'Customer Service Review — Mean Well Kulon'
FROM_NAME = 'KULON Customer Service'

with open(os.path.join(DEPLOY_DIR, 'mail-config.json'), 'r', encoding='utf-8') as f:
    cfg = json.load(f)

with open(TEMPLATE, 'r', encoding='utf-8') as f:
    src = f.read()

style = re.search(r'<style>.*?</style>', src, re.S).group(0)
body = re.search(r'<!-- =+ 邮件正文开始 =+ -->(.*)<!-- =+ 邮件正文结束 =+ -->', src, re.S).group(1)
body = body.replace('src="kulon-banner.jpg"', 'src="cid:kulon-banner"')
body = body.replace('src="kulon-footer.jpg"', 'src="cid:kulon-footer"')
body = body.replace('href="https://www.kulon.com/survey"', 'href="%s"' % SHARE_LINK)

html = ('<!DOCTYPE html><html><head><meta charset="UTF-8">' + style +
        '</head><body style="margin:0;padding:28px 12px 48px;background:#d6d1c5;">'
        + body + '</body></html>')

plain = ('Dear lxh,\n\n'
         'Thank you for the trust and support you have placed in us. To serve you better, '
         'we would genuinely like to hear your thoughts - five quick ratings, about 2 minutes.\n\n'
         'Please open our review page, select your scores and submit:\n' + SHARE_LINK + '\n\n'
         'Thank you very much for your time.\n\n'
         'Hangzhou KULON Electronics Co., Ltd.\n')

msg = MIMEMultipart('related')
alt = MIMEMultipart('alternative')
alt.attach(MIMEText(plain, 'plain', 'utf-8'))
alt.attach(MIMEText(html, 'html', 'utf-8'))
msg.attach(alt)
for cid, fname in (('kulon-banner', 'kulon-banner.jpg'), ('kulon-footer', 'kulon-footer.jpg')):
    with open(os.path.join(DEPLOY_DIR, fname), 'rb') as f:
        img = MIMEImage(f.read())
    img.add_header('Content-ID', '<%s>' % cid)
    img.add_header('Content-Disposition', 'inline', filename=fname)
    msg.attach(img)

msg['Subject'] = Header(SUBJECT, 'utf-8')
msg['From'] = formataddr((str(Header(FROM_NAME, 'utf-8')), cfg['smtp_user']))
msg['To'] = TO
msg['Reply-To'] = cfg['smtp_user']
msg['Date'] = formatdate(localtime=True)

with smtplib.SMTP_SSL(cfg['smtp_host'], int(cfg['smtp_port']), timeout=30) as s:
    s.login(cfg['smtp_user'], cfg['smtp_pass'])
    s.sendmail(cfg['smtp_user'], [TO], msg.as_string())

print('sent to %s | subject: %s | link: %s' % (TO, SUBJECT, SHARE_LINK))
