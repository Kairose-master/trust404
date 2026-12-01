const byId = id => document.getElementById(id);
const caseButtons = [...document.querySelectorAll('[data-case]')];
const caseData = new Map();
const statuses = {
  VERIFIED: { tone: 'pass', label: '검증 일치' },
  FINDING: { tone: 'finding', label: '이상 탐지' },
  INCONCLUSIVE: { tone: 'unknown', label: '판정 불가' },
  PENDING: { tone: 'neutral', label: '판정 대기' }
};
let activeCase, inFlight;

const text = (id, value) => { byId(id).textContent = value; };
const diagnosticCode = ({ message }) => /^[A-Z][A-Z_]+$/.test(message) ? message : '';

function setVerdict(tone, label, title, detail, code = '') {
  byId('verdict').dataset.tone = tone;
  text('verdict-tag', label);
  text('verdict-title', title);
  text('verdict-detail', detail);
  text('verdict-code', code);
  byId('verdict-code').hidden = !code;
}

function clearEvidence() {
  for (const id of ['request-anchor', 'decision-anchor', 'audit-anchor', 'archive-status', 'finality-status']) text(id, '–');
  text('audit-duration', '');
  byId('replay').hidden = true;
  byId('download').hidden = true;
  byId('download').removeAttribute('href');
  byId('evidence').hidden = true;
  byId('evidence').open = false;
}

function describe(audit, request) {
  const issue = audit.issues[0];
  const decision = request?.decisions[0];
  const code = issue?.code ?? (audit.status === 'FINDING' ? request?.timing : null) ?? audit.status;
  switch (code) {
    case 'VERIFIED':
      return decision?.outcome === 'REJECTED'
        ? ['정책에 맞는 거절', '서명과 온체인 기록이 유효하며, 거절은 접수 당시 정책과 일치합니다.', `${code} · ${decision.reason}`]
        : ['증거와 판정이 일치', '서명·온체인 기록·접수 당시 정책의 검증을 통과했습니다.', code];
    case 'TAMPERED_EXPORT':
      return ['기록 변조 탐지', `보관 파일의 배치 #${issue.batchId}가 온체인 머클 루트와 일치하지 않습니다. 이 파일로는 원래 판단을 입증할 수 없습니다.`, code];
    case 'POLICY_MISMATCH':
      return ['정책 불일치 탐지', '서명은 유효하지만, 접수 당시 정책을 다시 적용한 결과와는 다릅니다.', code];
    case 'MISSING_AS_OF_H':
      return ['결과 미등록 탐지', '요청은 온체인에 등록됐지만, 판정 기한이 지날 때까지 결과가 등록되지 않았습니다.', code];
    case 'REGISTERED_LATE':
      return ['등록 기한 초과', '판정은 온체인에 등록됐지만 허용 기한을 넘겼습니다.', code];
    case 'DATA_UNAVAILABLE':
      return ['자료 유실 · 판정 불가', '온체인에는 배치가 있지만 원문 자료가 없어 정책을 재검증할 수 없습니다. 잘못된 판정이 확인된 것은 아닙니다.', code];
    case 'PENDING':
      return ['판정 대기', '감사 기준 시점에 기한이 아직 지나지 않은 요청이 있습니다.', code];
    default:
      return audit.status === 'INCONCLUSIVE'
        ? ['감사를 완료하지 못함', '검증에 필요한 자료 또는 체인 상태를 확인할 수 없습니다.', code]
        : ['증거 불일치 탐지', '독립 재검증에서 이상을 발견했습니다. 검증 원본에서 해당 항목을 확인할 수 있습니다.', code];
  }
}

const anchorLabel = anchor => anchor ? `배치 ${anchor.batchId} · 블록 #${anchor.blockNumber}` : '등록 없음';

function renderReserveReplay(meta, audit, request, sampleText) {
  const decision = request?.decisions[0];
  const matched = audit.status === 'VERIFIED' && decision?.reason === 'RESERVE_FLOOR';
  const mismatched = audit.status === 'FINDING' && decision?.error === 'POLICY_MISMATCH';
  if (meta.policyId !== 'usdc-reserve-v1' || !(matched || mismatched)) return;

  // POLICY_MISMATCH is emitted after checking the roots, signature and snapshot.
  const sample = JSON.parse(sampleText);
  const requestBatch = sample.batches[meta.requestAnchor.batchId];
  const decisionBatch = sample.batches[meta.decisionAnchor?.batchId];
  if (requestBatch?.length !== 1 || decisionBatch?.length !== 1) return;
  const [record] = requestBatch;
  const signed = decisionBatch[0].decision?.payload;
  if (record.requestId !== request.requestId || signed?.requestId !== request.requestId || !signed.stateHash) return;

  const balance = BigInt(meta.receiptBalance);
  const amount = BigInt(meta.amount);
  const remaining = balance - amount;
  if (sample.blobs[signed.stateHash]?.balanceAtomic !== String(balance * 1_000_000n) ||
      record.request?.payload.amountAtomic !== String(amount * 1_000_000n) ||
      remaining >= BigInt(meta.minimumBalance) ||
      signed.outcome !== (mismatched ? 'APPROVED' : 'REJECTED')) return;

  text('replay-value', `${balance} − ${amount} = ${remaining} USDC`);
  text('replay-floor', `${meta.minimumBalance} USDC`);
  text('signed-outcome', mismatched ? '승인' : '거절');
  text('replay-relation', mismatched ? '≠' : '=');
  text('recomputed-outcome', '거절');
  byId('replay').hidden = false;
}

function render(meta, audit, sampleUrl, sampleText, duration) {
  const status = statuses[audit.status];
  if (!status) throw Error('AUDIT_STATUS_UNSUPPORTED');
  const request = audit.requests.find(item => item.requestId === meta.requestId);
  const [title, detail, code] = describe(audit, request);
  setVerdict(status.tone, status.label, title, detail, code);

  text('request-anchor', anchorLabel(meta.requestAnchor));
  const elapsed = BigInt(audit.asOf.timestamp) - BigInt(meta.requestAnchor.anchoredAt);
  const timing = meta.decisionAnchor
    ? anchorLabel(meta.decisionAnchor)
    : `등록 없음 · ${elapsed}초 / 기한 ${meta.decisionWindowSeconds}초`;
  text('decision-anchor', timing);
  text('audit-anchor', `블록 #${audit.asOf.blockNumber}`);
  text('audit-duration', `${Math.round(duration)} ms`);
  text('archive-status', audit.complete ? '완전' : '불완전');
  text('finality-status', audit.finality === 'FINALIZED' ? '체인 확정' : '확정 대기');

  renderReserveReplay(meta, audit, request, sampleText);
  text('request-id', meta.requestId);
  text('anchor-address', audit.anchorAddress);
  text('request-root', meta.requestAnchor.root);
  text('decision-root', meta.decisionAnchor?.root ?? '등록 없음');
  text('cutoff-hash', audit.asOf.blockHash);
  text('raw-audit', JSON.stringify(audit, null, 2));
  byId('evidence').hidden = false;
  byId('download').href = sampleUrl;
  byId('download').hidden = false;
}

async function runCase(id) {
  const meta = caseData.get(id);
  if (!meta) return;
  inFlight?.abort();
  const controller = new AbortController();
  const { signal } = controller;
  inFlight = controller;
  activeCase = id;
  for (const button of caseButtons) button.setAttribute('aria-pressed', String(button.dataset.case === id));
  byId('rerun').disabled = false;
  clearEvidence();
  setVerdict('neutral', '검증 중', '증거 대조 중', `${meta.title} 사례를 로컬 체인에서 확인하고 있습니다.`);
  byId('bench').setAttribute('aria-busy', 'true');

  const sampleUrl = `/api/sample/${id}`;
  const started = performance.now();
  try {
    const sample = await fetch(sampleUrl, { signal });
    if (!sample.ok) throw Error('SAMPLE_UNAVAILABLE');
    const sampleText = await sample.text();
    const response = await fetch('/api/audit-file', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: sampleText, signal
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error ?? 'AUDIT_UNAVAILABLE');
    if (!signal.aborted) render(meta, result, sampleUrl, sampleText, performance.now() - started);
  } catch (error) {
    if (!signal.aborted) {
      clearEvidence();
      setVerdict('error', '실행 오류', '검증하지 못했습니다', '로컬 데모가 실행 중인지 확인한 뒤 다시 검증하세요.', diagnosticCode(error));
    }
  } finally {
    if (inFlight === controller) byId('bench').removeAttribute('aria-busy');
  }
}

for (const button of caseButtons) button.addEventListener('click', () => runCase(button.dataset.case));
byId('rerun').addEventListener('click', () => activeCase ? runCase(activeCase) : loadCases());
window.addEventListener('keydown', event => {
  if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !/^[1-5]$/.test(event.key)) return;
  const button = caseButtons[Number(event.key) - 1];
  if (!button.disabled) {
    event.preventDefault();
    button.focus({ preventScroll: true });
    runCase(button.dataset.case);
  }
});

async function loadCases() {
  byId('rerun').disabled = true;
  byId('network').dataset.state = 'loading';
  text('network-label', '로컬 체인 확인 중');
  try {
    const response = await fetch('/api/status');
    if (!response.ok) throw Error('DEMO_UNAVAILABLE');
    const status = await response.json();
    if (status.environment !== 'local-anvil') throw Error('LOCAL_DEMO_REQUIRED');
    caseData.clear();
    for (const meta of status.scenarios) caseData.set(meta.id, meta);
    if (!caseData.has('rejection')) throw Error('SAMPLE_UNAVAILABLE');
    text('network-label', `로컬 Anvil · 체인 ${status.chainId}`);
    byId('network').dataset.state = 'ready';
    for (const button of caseButtons) button.disabled = !caseData.has(button.dataset.case);
    await runCase('rejection');
  } catch (error) {
    text('network-label', '로컬 체인 연결 실패');
    byId('network').dataset.state = 'error';
    setVerdict('error', '준비 오류', '시연을 시작하지 못했습니다', '로컬 데모를 실행한 뒤 다시 검증하세요.', diagnosticCode(error));
    byId('rerun').disabled = false;
  }
}

loadCases();
