# Trust404 · Solana 에이전트 결제 거절 검증

에이전트 결제 게이트웨이가 내린 거절을 서명과 온체인 앵커로 묶고, 감사자가 네트워크 없이 그 거절 사유를 다시 계산합니다.

## 흐름

```
에이전트 ── 서명한 결제 요청 ──▶ 게이트웨이(발행자)
                                  │ 1. 요청 리프를 배치 N에 앵커링 (finalized)
                                  │ 2. 정책 평가 (자산 → 수취 지갑 → 1회 한도)
                                  │ 3. 정책 통과 시 SPL TransferChecked를 simulateTransaction
                                  │ 4. 거절 사유 서명, 배치 N+k에 앵커링
                                  ▼
                              거절 영수증 ──▶ 감사자: 신뢰 프로필 + 영수증 → 오프라인 재검증
```

## 거절 사유 코드

| 코드 | 판정 근거 | 오프라인 재현 |
| --- | --- | --- |
| `ASSET_NOT_ALLOWED` | 요청 토큰(민트·심볼·소수 자릿수)이 정책 자산과 다름 | 정책 재실행으로 재현 |
| `MERCHANT_NOT_ALLOWED` | 수취 지갑이 허용 목록에 없음 | 정책 재실행으로 재현 |
| `LIMIT_EXCEEDED` | 금액이 1회 한도 초과 (같으면 허용) | 정책 재실행으로 재현 |
| `SIMULATION_FAILED` | 정책은 통과, 결제 시뮬레이션 실패(예: `TokenInsufficientFunds`) | 발행자 서명 증언. 시뮬레이션 슬롯이 두 앵커 사이인지 확인 |

정책 위반이 여러 개면 표의 위쪽 코드가 우선합니다. 정책 위반이 있으면 시뮬레이션 결과와 관계없이 정책 코드가 기록됩니다.

## 검증기가 확인하는 것

1. **신뢰 프로필** — 감사자가 따로 확보한 프로필(클러스터 genesis hash, 프로그램 ID, 발행자, 에이전트 키, 정책 해시, 배치 체크포인트)과 영수증이 일치합니다. 프로필은 반드시 호출자가 넘겨야 하며 기본값이 없습니다.
2. **에이전트 서명** — 금액·수취 지갑·민트에 대한 Ed25519 서명.
3. **요청 포함 증명** — 요청 리프가 체크포인트 루트에 포함됩니다.
4. **발행자 서명** — 판단이 같은 요청과 요청 배치를 참조합니다.
5. **판단 포함 증명과 지연 상한** — 판단이 더 뒤의 배치·슬롯에 있고, 요청 후 `maxDecisionSlots`(기본 225슬롯 ≈ 90초) 안에 앵커링됐습니다.
6. **정책 재실행** — 정책을 다시 돌린 결과가 기록된 사유와 같습니다.

프로필에 `lastBatchId`(레지스트리의 마지막 배치 ID)가 있으면 프로필은 1번부터 그 ID까지 모든 배치를 담아야 합니다. `tools/audit.mjs`는 이런 완전한 프로필과 공개된 영수증 묶음을 받아, 앵커링됐지만 어떤 영수증으로도 설명되지 않는 리프(숨긴 판단)를 찾아냅니다.

## 실행

Node.js 22.22.2 이상. 저장소 루트에서:

```sh
npm run setup
npm test
npm run verify:demo
node solana/tools/verify.mjs solana/examples/localnet/receipt.json solana/examples/localnet/trusted-profile.json
node solana/tools/audit.mjs solana/examples/localnet-simulation/trusted-profile.json solana/examples/localnet-simulation/receipt.json
```

### 로컬 검증자 E2E

Agave CLI(2.2.x)와 `cargo-build-sbf`가 필요합니다.

```sh
npm run build:program
solana-test-validator --reset --ledger /tmp/trust404-ledger \
  --bpf-program 7HinTb3byVqLMJCxDK2P7zrUBJYzYwyrU1L5si3afUrG solana/chain/target/deploy/trust404_anchor.so
# 다른 터미널
npm run localnet -- 7HinTb3byVqLMJCxDK2P7zrUBJYzYwyrU1L5si3afUrG
```

두 사례를 실제 트랜잭션으로 실행합니다.

- `policy-limit`: 185 TEST 요청, 한도 100 → `LIMIT_EXCEEDED`
- `simulation-insufficient-funds`: 테스트 SPL 민트를 만들고 에이전트에게 50 TEST를 준 뒤 80 TEST 결제를 요청 → 정책 통과, `simulateTransaction`이 `TokenInsufficientFunds`를 반환 → `SIMULATION_FAILED`

각 사례는 레지스트리를 다시 읽어 `lastBatchId`가 들어간 완전한 프로필을 만들고 오프라인으로 검증합니다. 결과 예시는 [examples/localnet](./examples/localnet)과 [examples/localnet-simulation](./examples/localnet-simulation)에 있습니다.

### devnet

```sh
solana-keygen new -o ~/.config/solana/id.json   # 처음 한 번
solana airdrop 2 --url devnet                   # 또는 https://faucet.solana.com
npm run deploy:devnet                           # 배포, 업그레이드 권한 유지
FINALIZE=1 npm run deploy:devnet                # 배포 후 업그레이드 권한 영구 제거
```

devnet USDC 민트는 `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`(`chain/payment.mjs`의 `DEVNET_USDC_MINT`)입니다. 실제 결제를 시뮬레이션하려면 정책의 `mint`에 이 값을 넣고 요청 초안을 만든 뒤 다음을 실행합니다.

```sh
node solana/chain/cli.mjs simulate --rpc https://api.devnet.solana.com --draft request-draft.json
node solana/tools/case.mjs decide config.json request-draft.json request-observation.json issuer.json 2 simulation.json
```

## 감사자 절차 (운영자와 분리)

감사자가 직접 고른 RPC로 조회합니다. 영수증을 보낸 쪽이 준 JSON은 체인 상태의 근거가 되지 않습니다.

```sh
node solana/chain/cli.mjs program  --rpc "$RPC" --program "$PROGRAM_ID"            # immutable: true 확인
node solana/chain/cli.mjs read     --rpc "$RPC" --program "$PROGRAM_ID" --publisher "$PUBLISHER" --batch-id 1 > req.json
node solana/chain/cli.mjs read     --rpc "$RPC" --program "$PROGRAM_ID" --publisher "$PUBLISHER" --batch-id 2 > dec.json
node solana/chain/cli.mjs registry --rpc "$RPC" --program "$PROGRAM_ID" --publisher "$PUBLISHER" > registry.json
node solana/tools/case.mjs profile config.json req.json dec.json registry.json > trusted-profile.json
node solana/tools/verify.mjs receipt.json trusted-profile.json
```

`config.json`은 감사자가 고정한 `{context, issuer, agentKeys, policy}`이고, 선택 항목으로 `maxDecisionSlots`를 둘 수 있습니다. 브라우저 절차는 [docs/offline-verification.md](../docs/offline-verification.md)를 보세요.

## 범위

- `SIMULATION_FAILED`의 시뮬레이션 결과는 발행자가 서명한 증언입니다. 검증기는 슬롯 구간과 서명을 확인하고, 결과 자체를 다시 실행하지는 않습니다.
- 누락 탐지는 완전한 프로필과 공개된 영수증을 기준으로 합니다. 승인된 결제는 아직 별도 영수증 형식이 없어서, 승인이 섞인 배치에서는 승인 건수만큼 "설명되지 않은 리프"로 나옵니다.
- 원래 EVM 버전의 담보·LTV 정책은 결제 정책(자산·수취 지갑·1회 한도)으로 바꿨습니다. EVM 코드는 [legacy/](../legacy)에 있습니다.
