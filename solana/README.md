# Trust404 · Solana 에이전트 결제 거절 검증

AI 에이전트 결제 게이트웨이가 내린 거절 사유를 서명과 온체인 앵커로 기록하고, 감사자가 네트워크 연결 없이 브라우저나 CLI에서 재검증하는 도구입니다.

## 동작 흐름

```
에이전트 ── 서명한 결제 요청 ──▶ 게이트웨이(발행자)
                                  │ 1. 요청 리프를 배치 N에 온체인 앵커링 (finalized)
                                  │ 2. 정책 평가 (자산 → 수취 지갑 → 1회 한도)
                                  │ 3. 정책 통과 시 SPL TransferChecked를 simulateTransaction으로 실행
                                  │ 4. 거절 사유 서명 후 배치 N+k에 앵커링
                                  ▼
                              거절 영수증 ──▶ 감사자: 신뢰 프로필 + 영수증 → 오프라인 재검증
```

## 거절 사유 코드

정책 위반이 여러 개면 표의 위쪽 코드가 우선하며, 정책 위반이 있으면 시뮬레이션 결과와 무관하게 정책 코드가 기록됩니다.

| 코드 | 판정 근거 | 오프라인 재현 방식 |
| --- | --- | --- |
| `ASSET_NOT_ALLOWED` | 요청 토큰(민트·심볼·소수 자릿수)이 정책 허용 자산과 불일치 | 정책 재실행 |
| `MERCHANT_NOT_ALLOWED` | 수취 지갑이 허용 목록에 없음 | 정책 재실행 |
| `LIMIT_EXCEEDED` | 요청 금액이 1회 한도 초과 (한도와 같으면 허용) | 정책 재실행 |
| `SIMULATION_FAILED` | 정책 통과 후 결제 시뮬레이션 실패 (예: `TokenInsufficientFunds`) | 발행자 서명 및 두 앵커 사이 시뮬레이션 슬롯 확인 |

## 검증기가 확인하는 6단계

1. **신뢰 프로필 대조**: 감사자가 직접 확보한 프로필(클러스터 genesis hash, 프로그램 ID, 발행자, 에이전트 키, 정책 해시, 배치 체크포인트)과 영수증이 일치하는지 확인합니다. 프로필은 호출자가 반드시 넘겨야 하며 기본값은 없습니다.
2. **에이전트 서명**: 금액·수취 지갑·민트에 대한 Ed25519 서명을 검증합니다.
3. **요청 포함 증명**: 요청 리프가 체크포인트 루트에 포함되어 있는지 검증합니다.
4. **발행자 서명**: 판단이 같은 요청과 요청 배치를 참조하는지 검증합니다.
5. **판단 포함 증명과 지연 상한**: 판단이 요청보다 뒤의 배치·슬롯에 기록되었고, 요청 후 `maxDecisionSlots`(기본 225슬롯 ≈ 90초) 이내에 앵커링되었는지 검증합니다.
6. **정책 재실행**: 영수증의 요청 데이터로 정책을 다시 계산한 결과가 기록된 거절 사유와 같은지 검증합니다.

**누락 판단 탐지**: 프로필에 `lastBatchId`(레지스트리의 마지막 배치 ID)가 있으면 프로필은 1번부터 그 ID까지 모든 배치를 담아야 합니다. `tools/audit.mjs`는 이 프로필과 공개된 영수증 묶음을 대조해, 앵커링되었지만 어떤 영수증으로도 설명되지 않는 리프(숨긴 판단)를 찾아냅니다.

## 실행 방법

### 1. 기본 검증 및 데모 (Node.js 22.22.2 이상)

저장소 루트에서 실행합니다.

```sh
npm run setup
npm test
npm run verify:demo
node solana/tools/verify.mjs solana/examples/localnet/receipt.json solana/examples/localnet/trusted-profile.json
node solana/tools/audit.mjs solana/examples/localnet-simulation/trusted-profile.json solana/examples/localnet-simulation/receipt.json
```

### 2. 로컬 검증자 E2E

Agave CLI(2.2.x)와 `cargo-build-sbf`가 필요합니다. 두 사례를 실제 트랜잭션으로 실행하고 오프라인으로 검증합니다.

- `policy-limit`: 한도 100 TEST에 185 TEST 요청 → `LIMIT_EXCEEDED`
- `simulation-insufficient-funds`: 테스트 SPL 민트를 만들어 에이전트에게 50 TEST를 준 뒤 80 TEST 결제 요청 → 정책 통과, `simulateTransaction`이 `TokenInsufficientFunds` 반환 → `SIMULATION_FAILED`

각 사례는 레지스트리를 다시 읽어 `lastBatchId`가 들어간 완전한 프로필을 만듭니다. 결과 예시는 [examples/localnet](./examples/localnet)과 [examples/localnet-simulation](./examples/localnet-simulation)에 있습니다.

```sh
npm run build:program
solana-test-validator --reset --ledger /tmp/trust404-ledger \
  --bpf-program 7HinTb3byVqLMJCxDK2P7zrUBJYzYwyrU1L5si3afUrG solana/chain/target/deploy/trust404_anchor.so

# 새 터미널에서 실행
npm run localnet -- 7HinTb3byVqLMJCxDK2P7zrUBJYzYwyrU1L5si3afUrG
```

### 3. devnet 배포 및 시뮬레이션

```sh
solana-keygen new -o ~/.config/solana/id.json   # 최초 1회 키 생성
solana airdrop 2 --url devnet                   # 또는 https://faucet.solana.com
npm run deploy:devnet                           # 배포 (업그레이드 권한 유지)
FINALIZE=1 npm run deploy:devnet                # 배포 후 업그레이드 권한 영구 제거
```

배포 스크립트는 mainnet URL을 거부하고 배포자 잔액(약 1.5 SOL)을 먼저 확인합니다. `RPC_URL`, `DEPLOYER`, `PROGRAM_KEYPAIR` 환경 변수로 기본값을 바꿀 수 있습니다.

devnet USDC 민트(`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`, `chain/payment.mjs`의 `DEVNET_USDC_MINT`)를 정책의 `mint`에 넣고 요청 초안을 만든 뒤 시뮬레이션과 판단을 생성합니다.

```sh
node solana/chain/cli.mjs simulate --rpc https://api.devnet.solana.com --draft request-draft.json > simulation.json
node solana/tools/case.mjs decide config.json request-draft.json request-observation.json issuer.json 2 simulation.json > decision-draft.json
```

`simulate`의 수수료 지불자는 기본이 요청의 에이전트 키이며 `--fee-payer`로 바꿀 수 있습니다.

## 감사자 독립 검증 절차

감사자는 운영자가 제공한 파일 대신 자신이 고른 RPC에서 온체인 데이터를 직접 조회해 신뢰 프로필을 만듭니다. `config.json`은 감사자가 고정한 `{context, issuer, agentKeys, policy}`(선택 항목 `maxDecisionSlots`)입니다. 브라우저 검증 절차는 [docs/offline-verification.md](../docs/offline-verification.md)를 참고하세요.

```sh
node solana/chain/cli.mjs program  --rpc "$RPC" --program "$PROGRAM_ID"            # immutable: true 확인
node solana/chain/cli.mjs read     --rpc "$RPC" --program "$PROGRAM_ID" --publisher "$PUBLISHER" --batch-id 1 > req.json
node solana/chain/cli.mjs read     --rpc "$RPC" --program "$PROGRAM_ID" --publisher "$PUBLISHER" --batch-id 2 > dec.json
node solana/chain/cli.mjs registry --rpc "$RPC" --program "$PROGRAM_ID" --publisher "$PUBLISHER" > registry.json
node solana/tools/case.mjs profile config.json req.json dec.json registry.json > trusted-profile.json
node solana/tools/verify.mjs receipt.json trusted-profile.json
node solana/tools/audit.mjs trusted-profile.json receipt.json
```

## 범위

- `SIMULATION_FAILED`의 시뮬레이션 결과는 발행자가 서명한 증언이므로, 검증기는 슬롯 구간과 서명을 확인하고 트랜잭션을 직접 재실행하지는 않습니다.
- 승인된 결제는 아직 별도 영수증 형식이 없어서, 승인이 섞인 배치에서는 승인 건수만큼 미설명 리프로 집계됩니다.
- 원래 EVM 버전의 담보·LTV 정책 대신 결제 정책(자산·수취 지갑·1회 한도)을 적용합니다. EVM 코드는 [legacy/](../legacy)에 있습니다.
