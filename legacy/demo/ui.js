const $ = id => document.getElementById(id);
let input, profiles = [], busy = false, generation = 0;
const labels = {
  VERIFIED: '검증 완료', FINDING: '이상 탐지', INCONCLUSIVE: '판정 불가', RUNNING: '검증 중', ERROR: '오류',
  COMPLETE: '완전', INCOMPLETE: '불완전', FINALIZED: '확정', PROVISIONAL: '확정 대기',
  REGISTERED_ON_TIME: '기한 내 등록', REGISTERED_LATE: '기한 후 등록', MISSING_AS_OF_H: '기한 내 결과 없음', PENDING: '판정 대기', UNKNOWN: '확인 불가',
  VALID: '유효', MATCH: '일치', NOT_VERIFIED: '검증 실패', REJECTED: '거절', APPROVED: '승인', NO_DECISION: '판정 없음',
  RESERVE_FLOOR: '최소 잔액 미달', POLICY_MISMATCH: '정책 재검증 불일치', TAMPERED_EXPORT: '보관 기록 변조', DATA_UNAVAILABLE: '자료 없음',
};
const descriptions = {
  VERIFIED: '보관 기록, 온체인 기준, 정책 재계산 결과가 모두 일치합니다.',
  PENDING: '감사 기준 시점에 아직 기한이 지나지 않은 미등록 판정이 있습니다.',
  FINDING: '기록과 온체인 기준 사이에서 불일치가 발견되었습니다. 아래 탐지 사항을 확인하세요.',
  INCONCLUSIVE: '검증에 필요한 자료나 체인 정보가 없어 판정할 수 없습니다. 아래 탐지 사항을 확인하세요.',
};
function term(value) {
  const fragment = document.createDocumentFragment();
  if (!labels[value]) { fragment.append(String(value ?? '—')); return fragment; }
  const code = document.createElement('span'); code.className = 'en'; code.textContent = value;
  fragment.append(labels[value], code);
  return fragment;
}
function setVerdict(code, tone, description) {
  $('verdict').replaceChildren(term(code));
  $('verdict-box').className = `verdict ${tone}`;
  $('verdict-desc').textContent = description;
}
function placeholder(text) {
  const tr = document.createElement('tr'), td = document.createElement('td');
  td.colSpan = 4; td.className = 'empty'; td.textContent = text; tr.append(td); $('requests').replaceChildren(tr);
}
function reset() {
  for (const id of ['issues', 'references']) $(id).replaceChildren();
  for (const id of ['count-requests', 'count-batches', 'count-issues', 'coverage']) $(id).textContent = '—';
  for (const id of ['duration', 'finality']) $(id).textContent = '';
  $('issues-box').className = 'issues'; $('count-issues').className = '';
  $('verdict').textContent = '실행 전'; $('verdict-box').className = 'verdict';
  $('verdict-desc').textContent = '감사 파일을 선택한 뒤 [파일 검증]을 누르세요.';
  $('raw').textContent = '실행 전';
  placeholder('검증을 실행하면 요청별 결과가 여기에 표시됩니다.');
}
function ready() {
  const profile = profiles.find(p => p.id === input?.profileId);
  $('run').disabled = busy || !profile;
  $('profile-name').textContent = profile ? `${profile.institutionId} / ${profile.policyId}` : input ? '검증 기준 미등록' : '파일 입력 대기';
  $('profile-info').textContent = profile ? `체인 ${profile.chainId} · 계약 ${profile.anchorAddress}` : '';
}
$('file').addEventListener('change', async () => {
  const token = ++generation; input = null; reset(); ready(); $('load-error').textContent = '';
  const file = $('file').files[0]; if (!file) { $('file-info').textContent = ''; return; }
  $('file-info').textContent = `${file.name} · ${file.size.toLocaleString()} bytes`;
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error('파일 용량 초과 (FILE_TOO_LARGE)');
    const data = JSON.parse(await file.text()); if (token !== generation) return;
    if (data?.format !== 'trust404-audit-v1') throw new Error('지원하지 않는 파일 형식 (INVALID_FILE_FORMAT)');
    input = data;
    if (!profiles.some(p => p.id === data.profileId)) $('load-error').textContent = '검증 기준 미등록 (UNKNOWN_TRUST_PROFILE)';
  } catch (error) { if (token === generation) { input = null; $('load-error').textContent = error.message; } }
  ready();
});
const headings = ['요청 ID', '등록 시점', '기록 / 정책', '판정 / 오류'];
function pair(a, b) {
  const div = document.createElement('div'); div.className = 'decision';
  div.append(term(a)); if (b !== undefined) div.append(' / ', term(b));
  return div;
}
function requestRow(request, complete) {
  const tr = document.createElement('tr');
  const cells = [
    [Object.assign(document.createElement('span'), { className: 'mono', textContent: request.requestId })],
    [term(request.timing)],
    request.decisions.length ? request.decisions.map(d => d.error ? pair('NOT_VERIFIED') : pair(d.record, d.policy)) : ['—'],
    request.decisions.length ? request.decisions.map(d => d.error ? pair(d.error) : pair(d.outcome, d.reason)) : [complete ? '판정 없음' : term('UNKNOWN')],
  ];
  cells.forEach((content, i) => { const td = document.createElement('td'); td.dataset.label = headings[i]; td.append(...content); tr.append(td); });
  return tr;
}
$('run').addEventListener('click', async () => {
  if (busy || !input || !profiles.some(p => p.id === input.profileId)) return;
  busy = true; const token = ++generation; reset(); ready();
  $('file').disabled = true; setVerdict('RUNNING', '', '온체인 기준과 보관 기록을 대조하고 있습니다.'); $('load-error').textContent = '';
  const started = performance.now();
  try {
    const response = await fetch('/api/audit-file', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal: AbortSignal.timeout(120000) });
    const result = await response.json(); if (token !== generation) return;
    if (!response.ok) throw new Error(result.error ?? `HTTP_${response.status}`);
    const missing = result.requests.filter(r => ['MISSING_AS_OF_H', 'REGISTERED_LATE'].includes(r.timing));
    const { status } = result;
    const tone = { VERIFIED: 'pass', FINDING: 'warn', INCONCLUSIVE: 'unknown', PENDING: '' }[status];
    setVerdict(status, tone, descriptions[status]);
    $('issues-box').className = `issues ${tone}`;
    $('count-requests').textContent = result.requests.length; $('count-batches').textContent = result.batchCount;
    const issueCount = result.issues.length + missing.length;
    $('count-issues').textContent = issueCount;
    $('count-issues').className = issueCount || status === 'PENDING' ? tone : 'pass';
    $('coverage').replaceChildren(term(result.complete ? 'COMPLETE' : 'INCOMPLETE'));
    $('finality').replaceChildren('최종성 · ', term(result.finality)); $('raw').textContent = JSON.stringify(result, null, 2);
    if (result.requests.length) $('requests').replaceChildren(...result.requests.map(r => requestRow(r, result.complete)));
    else placeholder('감사 파일에 요청이 없습니다.');
    for (const issue of [...result.issues, ...missing.map(r => ({ code: r.timing, requestId: r.requestId }))]) {
      const li = document.createElement('li'), name = document.createElement('strong'), where = document.createElement('span');
      name.append(term(issue.code));
      where.className = 'where'; where.textContent = issue.requestId ? `요청 ${issue.requestId}` : `배치 ${issue.batchId ?? '—'}`;
      li.append(name, where); $('issues').append(li);
    }
    for (const [label, value] of [['검증 기준 / 정책 해시', result.profileId], ['체인 ID', result.chainId], ['기록 계약', result.anchorAddress], ['감사 기준 블록', result.asOf.blockNumber], ['감사 기준 블록 해시', result.asOf.blockHash]]) {
      const tr = document.createElement('tr'), th = document.createElement('th'), td = document.createElement('td');
      th.textContent = label; td.className = 'mono'; td.textContent = String(value ?? '—'); tr.append(th, td); $('references').append(tr);
    }
  } catch (error) { setVerdict('ERROR', 'fail', '검증을 실행하지 못했습니다. 위 오류 메시지를 확인하세요.'); $('load-error').textContent = error.message; }
  finally { busy = false; $('duration').textContent = `${Math.round(performance.now() - started)} ms`; $('file').disabled = false; ready(); }
});
reset();
fetch('/api/samples').then(r => r.ok ? r.json() : []).then(items => {
  $('sample-section').hidden = items.length === 0;
  for (const {id, name} of items) { const link = document.createElement('a'); link.href = `/api/sample/${id}`; link.textContent = name; link.download = `audit-${id}.json`; $('samples').append(link); }
}).catch(() => {});
fetch('/api/profiles').then(async response => {
  if (!response.ok) throw new Error('PROFILES_UNAVAILABLE'); profiles = await response.json();
  $('file').disabled = false;
  ready();
}).catch(error => { $('load-error').textContent = error.message; });
