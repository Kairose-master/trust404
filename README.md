# Trust404

AI 에이전트가 Solana에서 결제를 시도할 때, 게이트웨이가 **왜 거절했는지**를 누구나 오프라인에서 다시 확인할 수 있게 하는 도구입니다.

1. 에이전트가 결제 요청(금액·수취 지갑·토큰 민트)에 서명합니다.
2. 게이트웨이는 요청을 Solana 프로그램에 먼저 앵커링하고, 정책을 평가하고, 결제 트랜잭션을 `simulateTransaction`으로 미리 돌려봅니다.
3. 거절하면 거절 사유를 서명해 다음 배치에 앵커링하고 영수증을 발급합니다.
4. 감사자는 체인에서 확인한 체크포인트(신뢰 프로필)와 영수증만으로 브라우저에서 서명·포함 증명·정책 판정을 재현합니다.

## 빠른 시작

```sh
npm run setup          # solana/chain 의존성 설치 (@solana/web3.js)
npm test               # 오프라인 검증기·CLI·클라이언트 테스트
npm run demo           # http://127.0.0.1:4041 오프라인 검증 콘솔
```

`solana/demo-offline.html` 파일 하나만 브라우저로 열어도 됩니다. 네트워크 요청이 없습니다.

| 문서 | 내용 |
| --- | --- |
| [solana/README.md](./solana/README.md) | 구조, 정책 규칙, 로컬넷·devnet 실행 |
| [docs/offline-verification.md](./docs/offline-verification.md) | 브라우저 오프라인 검증 절차 |
| [solana/chain/README.md](./solana/chain/README.md) | 온체인 프로그램, CLI, 배포와 업그레이드 권한 |
| [legacy/](./legacy/README.md) | 이전 EVM(Base Sepolia) 버전. 더 이상 개발하지 않습니다 |
