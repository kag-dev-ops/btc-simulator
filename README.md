# SeedSigner Web Simulator

SeedSigner 펌웨어를 브라우저에서 돌리는 웹 시뮬레이터 (연습용 PoC).

**라이브 데모:** https://btc1.kr/simulator/

## 동작 방식

- SeedSigner 펌웨어 v0.8.8을 Pyodide(WebAssembly Python)로 브라우저 안에서 실행
- 화면/버튼 입력은 워커 스레드와 `SharedArrayBuffer`로 주고받음
- 실제 기기 없이 시드 생성·복원·서명 흐름을 연습할 수 있음

## 로컬 실행

```bash
python3 serve.py
# http://localhost:8777/ 로 접속
```

`serve.py`는 `SharedArrayBuffer`에 필요한 COOP/COEP 헤더를 붙여주는 로컬 개발 서버입니다.
그냥 파일을 더블클릭하거나 `python3 -m http.server`로 열면 동작하지 않습니다.

Apache/LiteSpeed에 올릴 경우 루트의 `.htaccess`가 MIME 타입, COOP/COEP,
캐시 헤더를 설정합니다.

## 구조

| 파일 | 설명 |
|---|---|
| `index.html` | 시뮬레이터 페이지 (기기 화면 + 버튼 UI) |
| `main.js` | 페이지 ↔ 워커 연결, 입력 전달 |
| `simulator-worker.js` | Pyodide 부팅, 펌웨어 실행 |
| `firmware.c5bf2f78fc5a.zip` | SeedSigner v0.8.8 + 웹용 shim |
| `vendor/pyodide/` | Pyodide 런타임 (wasm, 표준 라이브러리) |
| `jsqr.min.js` | QR 코드 인식 |
| `serve.py` | 로컬 개발 서버 |

## 주의

- **연습용입니다.** 실제 자산을 다루는 시드는 이 시뮬레이터에서 만들지 마세요.
  실전용 시드는 오프라인 실물 SeedSigner 기기에서 만드세요.
- 브라우저 안에서 동작하므로 실물 기기와 동일하게 취급해서는 안 됩니다.
- v0.8.8의 보안 강화 중 SeedSigner OS 쪽 변경(libsecp256k1만 포함 등)은 적용되지 않습니다.
  브라우저에서는 embit의 순수 Python secp256k1 구현을 사용합니다.

## 크레딧 / 라이선스

- SeedSigner 펌웨어: [SeedSigner](https://github.com/SeedSigner/seedsigner) — MIT License
- Pyodide: [pyodide](https://github.com/pyodide/pyodide) — MPL-2.0
- embit: MIT License
- 이 저장소의 웹 래퍼 코드(`index.html`, `main.js`, `simulator-worker.js`, `serve.py` 등)도 MIT License로 공개합니다.

자세한 라이선스 전문은 `LICENSE` 파일을 참고하세요.
