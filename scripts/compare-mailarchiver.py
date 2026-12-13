"""Synthetic Mail Archiver UI setup and REST qualification; requires requests and bs4."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import time
import requests
from bs4 import BeautifulSoup

parser = argparse.ArgumentParser()
parser.add_argument('fixture', type=Path)
parser.add_argument('runtime', type=Path)
parser.add_argument('--capture-dir', type=Path, help='store selected synthetic raw MIME exports')
args = parser.parse_args()
root = args.fixture.resolve()
capture_dir = args.capture_dir.resolve() if args.capture_dir else None
if capture_dir:
    capture_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
runtime = json.loads(args.runtime.read_text())
base = f'http://127.0.0.1:{runtime["port"]}'
fixture = json.loads((root / 'fixture.json').read_text())
messages = json.loads((root / 'messages.json').read_text())
report = {'base': base, 'setup': [], 'search': {}, 'exports': [], 'scope': {}}

def post(session, route, data, get_route=None):
    response = session.get(base + (get_route or route), timeout=30)
    response.raise_for_status()
    soup = BeautifulSoup(response.text, 'html.parser')
    token = soup.find('input', attrs={'name': '__RequestVerificationToken'})
    assert token, f'No CSRF token for {route}'
    response = session.post(base + route, data={**data, '__RequestVerificationToken': token['value']}, timeout=60)
    response.raise_for_status()
    errors = BeautifulSoup(response.text, 'html.parser').select('.validation-summary-errors, .field-validation-error')
    assert not [x for x in errors if x.get_text(strip=True)], [x.get_text() for x in errors]
    return response

def login(user):
    session = requests.Session()
    password = 'SyntheticComparison!2026'
    if (root / (user + '.rotated')).exists(): password = 'SyntheticRotated!2026'
    response = post(session, '/Auth/Login', {'Username': user, 'Password': password})
    assert '/Auth/Login' not in response.url, 'Login did not redirect'
    if '/Users/ChangePassword' in response.url:
        response = post(session, '/Users/ChangePassword', {'currentPassword': password,
            'newPassword': 'SyntheticRotated!2026', 'confirmNewPassword': 'SyntheticRotated!2026'})
        assert '/Users/ChangePassword' not in response.url, 'Password change did not redirect'
        (root / (user + '.rotated')).write_text('synthetic password changed\n')
    return session

def key(session):
    response = post(session, '/ApiKeys/Create', {'Name': 'synthetic comparison'})
    (root / 'mailarchiver-key-page.html').write_text(response.text)
    match = re.search(r'ma_[A-Za-z0-9_-]{43}', response.text)
    assert match, 'API key not returned'
    return match[0]

admin = login('synthetic-admin')
admin_key = key(admin)
headers = {'Authorization': 'Bearer ' + admin_key}
existing = requests.get(base + '/api/v1/accounts', headers=headers, timeout=30).json()
for account in fixture['accounts']:
    if any(a['name'] == account for a in existing):
        continue
    response = post(admin, '/MailAccounts/Create', {'Name': account, 'EmailAddress': account + '@example.test',
        'ImapServer': fixture['host'], 'ImapPort': fixture['port'], 'Username': account + '@example.test',
        'Password': 'synthetic-dovecot-fixture', 'UseSSL': 'true', 'IsEnabled': 'true', 'Provider': 'IMAP'})
    report['setup'].append({'account': account, 'status': response.status_code, 'location': response.url})
accounts = requests.get(base + '/api/v1/accounts', headers=headers, timeout=30).json()
assert len(accounts) == 3, accounts
for account in accounts:
    post(admin, f'/MailAccounts/Sync/{account["id"]}', {}, '/MailAccounts')
deadline = time.monotonic() + 180
while True:
    response = requests.get(base + '/api/v1/emails', params={'pageSize': 100}, headers=headers, timeout=30)
    response.raise_for_status()
    all_mail = response.json()
    if all_mail['totalItems'] == len(messages):
        break
    if time.monotonic() > deadline:
        raise RuntimeError(f'Sync timed out: {all_mail["totalItems"]}/{len(messages)}')
    time.sleep(2)
second = requests.get(base + '/api/v1/emails', params={'pageSize': 100, 'page': 2}, headers=headers, timeout=30).json()
all_items = all_mail['items'] + second['items']
start = time.monotonic()
result = requests.get(base + '/api/v1/emails', params={'q': 'subject:invoice', 'pageSize': 100}, headers=headers, timeout=30).json()
expected = sorted(m['subject'] for m in messages if m['topic'] == 'invoice')
observed = sorted(m['subject'] for m in result['items'])
assert expected == observed, {'expected': expected, 'observed': observed}
report['search'] = {'expected': expected, 'observed': observed, 'elapsedMs': round((time.monotonic()-start)*1000, 2)}
captured = set()
for item in all_items:
    response = requests.get(base + f'/api/v1/emails/{item["id"]}/raw', headers=headers, timeout=30)
    if response.status_code == 429:
        time.sleep(min(60, max(1, int(response.headers.get('Retry-After', '60')))))
        response = requests.get(base + f'/api/v1/emails/{item["id"]}/raw', headers=headers, timeout=30)
    response.raise_for_status()
    possible = [m for m in messages if m['subject'] == item['subject']]
    actual = hashlib.sha256(response.content).hexdigest()
    report['exports'].append({'id': item['id'], 'subject': item['subject'], 'sha256': actual,
                              'exact': any(m['mimeSha256'] == actual for m in possible)})
    original = next((m for m in possible if m['mimeSha256'] == actual), None)
    if capture_dir and original:
        wanted = next((tag for tag in ('attachment', 'unicode', 'plain')
                       if tag not in captured and (tag in original['tags'] if tag != 'plain' else not original['hasAttachments'])), None)
        if wanted:
            name = f'mailarchiver-{wanted}.eml'
            path = capture_dir / name
            path.write_bytes(response.content)
            path.chmod(0o600)
            captured.add(wanted)
            report.setdefault('capturedSamples', []).append({'file': name, 'account': original['account'],
                'kind': wanted, 'sha256': actual, 'exactSourceBytes': True})

post(admin, '/Users/Create', {'Username': 'synthetic-reader', 'Email': 'reader@example.test',
    'IsAdmin': 'false', 'IsActive': 'true', 'password': 'SyntheticComparison!2026'})
users_html = admin.get(base + '/Users', timeout=30).text
row = next(row for row in BeautifulSoup(users_html, 'html.parser').select('tr') if 'synthetic-reader' in row.get_text())
link = next(a['href'] for a in row.select('a[href]') if '/Users/AssignAccounts/' in a['href'])
personal = next(a for a in accounts if a['name'] == 'personal')
foreign = next(a for a in accounts if a['name'] == 'work')
post(admin, link, {'selectedAccountIds': str(personal['id'])})
reader_key = key(login('synthetic-reader'))
scoped = {'Authorization': 'Bearer ' + reader_key}
visible = requests.get(base + '/api/v1/accounts', headers=scoped, timeout=30).json()
assert [a['id'] for a in visible] == [personal['id']]
visible_mail = requests.get(base + '/api/v1/emails', params={'pageSize':100}, headers=scoped, timeout=30).json()
assert visible_mail['totalItems'] == 40
foreign_folders = requests.get(base + f'/api/v1/accounts/{foreign["id"]}/folders', headers=scoped, timeout=30)
assert foreign_folders.status_code == 404
foreign_search = requests.get(base + '/api/v1/emails', params={'accountId':foreign['id']}, headers=scoped, timeout=30)
report['scope'] = {'visibleAccountIds': [a['id'] for a in visible], 'visibleMessages': visible_mail['totalItems'],
                   'foreignFoldersStatus': foreign_folders.status_code, 'foreignSearchStatus': foreign_search.status_code,
                   'foreignSearchBody': foreign_search.json()}
(root / 'mailarchiver-keys.json').write_text(json.dumps({'admin': admin_key, 'reader': reader_key}))
(root / 'mailarchiver-results.json').write_text(json.dumps(report, indent=2) + '\n')
print(json.dumps({'messages': len(all_items), 'searchMatches': len(observed),
                  'exactExports': sum(x['exact'] for x in report['exports']), 'scope': report['scope'],
                  'capturedSamples': len(report.get('capturedSamples', []))}))
