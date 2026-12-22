# 폰 리모컨 (feat/remote-control) — 계획과 진행 상황

> 이 문서는 **이 포크에서만 쓰는 작업 인계 문서**다. Mac과 Windows를 오가며 작업하므로,
> 세션을 시작할 때 이 파일을 먼저 읽고 **작업이 끝나면 「진행 상황」과 「다음 할 일」을 갱신**한다.
> 상위 저장소(semnil/urx-router) 규칙은 `AGENTS.md`가 정본이다.

- 저장소: `goseongwon9-prog/urx-router-app` (semnil/urx-router 포크), 브랜치 `feat/remote-control`
- upstream: `https://github.com/semnil/urx-router.git` (`git fetch upstream`)
- 마지막 갱신: 2026-12-22 (Mac)

## 1. 목표

URX44를 연결한 컴퓨터의 URX Router를 **휴대폰으로 조작**한다.

- 폰은 URX44에 직접 붙을 수 없다. Yamaha Device Center가 Windows/Mac에만 있기 때문이다.
  그래서 **컴퓨터의 URX Router가 다리 역할**을 하고, 폰은 같은 Wi-Fi에서 URX Router에 붙는다.
- URX Router에서 할 수 있는 조작은 **폰에서도 전부** 할 수 있게 한다.
  컨트롤 카탈로그(`listControls`) 전체를 보내고, 폰은 그것으로 화면을 자동으로 만든다.
- 핵심 체감 요소는 두 가지다.
  - 레이어(STEREO/MIX1/MIX2/FX1/FX2)를 바꿀 때 **페이더가 모터 페이더처럼 부드럽게 이동**한다.
  - **연결 도식(다이어그램) 페이지**가 있다.
- 최종 형태는 Android APK다. 1단계는 폰 브라우저로 접속하는 웹 페이지로 만든다.

```
[폰 브라우저/APK] ──Wi-Fi WebSocket──▶ [URX Router (Tauri, Rust 서버 + TS 프론트)] ──Device Center──▶ [URX44]
```

## 2. 구조

| 층 | 파일 | 역할 |
|---|---|---|
| Rust 서버 | `src-tauri/src/remote.rs` | LAN HTTP + WebSocket 서버. 구성은 아래 별도 목록 참고 |
| Tauri 명령 | `src-tauri/src/lib.rs` | `remote_start(port, pin, channel)` / `remote_send(text, client?)` / `remote_stop`. `on_page_load`에서 `remote::close_owned_by` |
| 권한 목록 | `src-tauri/build.rs`, `src-tauri/capabilities/default.json` | 명령 3개 등록. lib.rs의 `generate_handler!`와 **세 곳이 항상 같아야 한다**(테스트 `every_app_command_is_declared_and_granted...`) |
| 폰 페이지 | `src-tauri/remote/index.html` | 단일 HTML(바닐라 JS, 외부 의존 0). 구성은 아래 별도 목록 참고 |
| 프론트 연결 | `src/ui/remote.ts` **(미작성)** | 메시지 처리·값 적용·상태 방송 |
| 프로토콜 타입 | `src/core/remote/protocol.ts` **(미작성)** | 메시지 타입 |

`remote.rs`가 하는 일:
- `GET /`이면 폰 페이지를 준다. 페이지는 `include_str!`로 바이너리에 포함한다.
- WebSocket은 직접 구현했다(SHA-1·base64·프레임). 의존 크레이트를 늘리지 않기 위해서다.
- 6자리 PIN을 확인한다. 틀리면 1초 지연하고, 10회 틀리면 재시작할 때까지 거부한다.
- 클라이언트마다 송신 큐(512)를 두고, 꽉 차면 끊는다. 20초 동안 아무것도 오지 않아도 끊는다.

`index.html`이 하는 일:
- PIN 입력 화면, 레이어 탭, 채널 스트립, 마스터, 노드 상세 시트, 도식, 「그 밖」 목록을 그린다.
- `?demo`를 붙이면 장비 없이 데모 데이터로 뜬다.

### 프로토콜 (JSON 텍스트 프레임)

폰 → 앱:

| 메시지 | 처리 |
|---|---|
| `{"t":"hello","pin":"123456"}` | Rust가 처리한다. 맞으면 `welcome`, 틀리면 `denied` |
| `{"t":"ping"}` | Rust가 `pong`으로 답한다. 페이지가 5초마다 보낸다 |
| `{"t":"sync"}` | 앱이 `layout`, `state`(전체), `graph`를 보낸다 |
| `{"t":"set","id":"ch1/level@bus.mix1","v":0.62}` | 값은 0..1로 정규화한 값이다 |

앱 → 폰:

| 메시지 | 내용 |
|---|---|
| `layout` | `{nodes:[{id,label,kind}], controls:[{id,node,param,scope,kind,label}]}`. 모델이나 컨트롤 집합이 바뀌면 다시 보낸다 |
| `state` | `{v:{id:0..1}, x:{id:"표시 문자열"}, live:bool}`. 변경분만 보내고, 처음에는 전체를 보낸다 |
| `graph` | `{nodes:[{id,label,sub?,column,y}], wires:[{from,to,on,tap?}]}`. `tap`은 `params.tap`("pre"/"post")을 그대로 보낸다. PRE는 점선, POST나 항상 POST인 선은 실선, 꺼진 송출(`on:false`)은 가늘고 흐린 실선으로 그린다. 노드는 숨김(`plan.hidden`)을 빼고 보낸다. `column`은 input/channel/bus/output, `y`는 `plan.positions[id].y`(열 안 순서용). 선은 `plan.connections`의 `"node:port"`에서 노드 id만 쓴다 |
| `refused` | `{id, msg}`. 차단 사유를 담는다(`blocked()`·`refuses()` 결과) |

컨트롤 id 규칙(`src/core/midi/controls.ts`):
- 형식은 `node/param` 또는 `node/param@scope`다.
- 예: `ch1/level`(STEREO 송출), `ch1/mute`(1 = 꺼짐), `ch1/level@bus.mix1`, `ch1/tap@bus.mix1`(1 = PRE), `bus.mix1/level`, `bus.stereo/chOn`.
- URX44의 컨트롤은 720개다.

## 3. 진행 상황

- [x] 브랜치 `feat/remote-control` 생성 (upstream main `cac7970b` 기준)
- [x] `remote.rs` 서버 + Tauri 명령 3개 등록 + 페이지 로드 정리
  - `cargo test --lib remote` 7개 통과: RFC 키 예시, 프레임 조립, 루프백 페어링·중계·방송, GET 페이지
  - ACL 테스트 통과
- [x] 폰 페이지 `src-tauri/remote/index.html`
  - 데모 모드
  - 페이더·팬·숫자 글라이드 애니메이션: 스트립을 한 번 만들고 레이어마다 id만 다시 바인딩하는 구조다
  - 탭 하이라이트 슬라이드
  - 노드 상세 시트: 카탈로그 전체를 자동으로 생성한다
  - 도식: 4열 압축 배치, 핀치 줌과 팬, 새 선은 그려지는 애니메이션
  - 도식의 노드 선택: 탭하면 여러 개를 고를 수 있고, 길게 누르면 상세가 열린다. 위쪽 막대에 두 가지 설정이 있다
    - 나머지 처리: 「흐리게」 또는 「숨기기」. 숨기면 남은 노드가 다시 배치되며 미끄러진다
    - 관련 범위: 「신호 흐름 전체」(기본) 또는 「바로 옆만」. 신호 흐름 전체는 선택 노드에서 위아래로 선을 끝까지 따라간다. 기본이 한 칸이면 버스 너머의 출력이 흐려져 "꺼진 것"처럼 보여 사용자가 혼동했기 때문에 기본을 바꿨다(12-22)
    - 노드와 선은 지우고 다시 그리지 않고, 하나의 트윈으로 위치·투명도를 옮긴다(`animate()`)
    - 데모 URL 예: `?demo&layer=graph&sel=ch1,ch_9_10&mode=hide&depth=path`
  - 가로·세로 회전: `@media (orientation: landscape) and (max-height: 560px)`
    - 가로에서는 머리말이 한 줄로 접히고, 스트립 여백을 줄여 페이더 길이를 확보한다
    - 도식은 높이에 맞춰 축소하고 가운데 정렬한다. 노드 폭은 170px까지만 커진다
    - 상세 시트는 폭 600px까지만 쓴다
    - 회전하면 도식을 다시 만든다(`resetGraph`). iPhone 노치는 `safe-area-inset`으로 피한다
  - 손가락으로 잡고 있는 컨트롤은 앱의 에코를 무시한다(`held`)
- [ ] **프론트 연결 `src/ui/remote.ts`** ← 다음 작업
- [ ] Device 메뉴 「Remote control…」: 주소, PIN, 시작/정지를 보여 준다
- [ ] i18n `en.ts`/`ja.ts` 문구 추가, 문서 `docs/{en,ja}`
- [ ] vitest (RemoteControl 메시지 처리)
- [ ] Windows 실기 테스트 (URX44 + 폰)
- [ ] 2단계(B): 카탈로그 밖 조작 (씬 리콜, Input Source, Output Patch, 라우팅 선 편집, 샘플레이트)
- [ ] 3단계: Android APK (Tauri Android 또는 WebView 래퍼). 자동 재연결, 여러 기기 동시 접속 다듬기
- [ ] 레벨 미터 표시 (`vd_meters_subscribe` 재사용 검토)

## 4. 다음 할 일 (상세)

### 4-1. `src/ui/midi.ts`에서 공용 로직을 꺼낸다 (중복 금지)

- `MidiControl` 생성자 안의 `applied:` 훅 본문(약 254~297행)을 export 함수로 꺼낸다.
  - 이름은 `applyControlWrite(model, plan, control): { mirrored: boolean; keys: string[] }`로 한다.
  - 이 함수는 `mirrorLinkedPair`와 `mirrorLinkedInsertFx`를 수행하고, appliedKeys, 파트너 키, INSERT_FX_PAIR_KEYS, alsoWrote, alsoKeys를 모은다.
  - MIDI 쪽은 이 함수를 호출하도록 바꾼다. 동작은 바꾸지 않는다.
  - CUE(`control.param === "cue"`)는 plan 밖이라 이 함수를 타지 않는다.
- private `labelOf(id, spoken)`(약 1016행)를 export `controlLabel(model, id, spoken?)`로 꺼낸다. MIDI는 이것을 호출한다.
- `controls.ts`에 `bindAllControls(model, plan, cue)`를 추가한다. 반환은 `BoundControl[]`이고, `controlNodes(model).flatMap(nodeControls)`와 같다. 상태 스냅샷용이다.

### 4-2. `src/ui/remote.ts` — `RemoteControl`

생성 시 받는 훅은 MidiControl과 같은 모양이다: `getModel`, `getPlan`, `cue`, `blocked`, `onApplied`, `isLive`, `onStatus`.

`set{id,v}`의 처리 순서는 MIDI 엔진 `commit`(src/core/midi/engine.ts 약 480행)과 같다.
1. `bindControl`로 컨트롤을 얻는다.
2. `blocked()`이면 `refused`를 보내고 현재 값을 그 클라이언트에 다시 보낸다.
3. `refuses?.(v)`가 있으면 `refused`를 보낸다.
4. `set(v)`가 false이면(잠김) 현재 값을 다시 보낸다.
5. `held()` 또는 `get()` 값이 실제로 바뀌었으면 처리한다.
   - CUE가 아니면 `applyControlWrite`를 거쳐 `onApplied(control, mirrored, keys)`를 부른다.
   - main.ts에서는 MIDI의 onApplied 본문을 함수로 꺼내 두 곳이 같이 쓴다. `markChanged("remote", ...)`, `followDirtyNodes`, `requestReflect()`를 포함한다.
6. 상태 방송(`planChanged()`)은 다음과 같이 한다.
   - 50ms로 디바운스한다.
   - `bindAllControls`로 전체 값을 읽고, 직전 스냅샷과 비교해 변경분만 `state`로 보낸다.
7. 표시 문자열 `x`는 다음과 같이 만든다.
   - `param === "level"`이면 `posToLevel(Math.round(v * LEVEL_POS_MAX))` dB로 만든다. `LEVEL_OFF_DB`는 "-∞"다.
   - toggle이면 ON/OFF다.
   - 그 밖은 일단 %다. 단위 표시(Hz·dB·ms)는 2차 개선이다.
8. `graph`는 plan의 connections, hidden, positions, nodeNames가 바뀔 때만 다시 보낸다. JSON 비교로 판단한다.

### 4-3. `src/main.ts` 연결 지점

| 할 일 | 위치 |
|---|---|
| `midi = new MidiControl({...})` 바로 아래에 `remote = new RemoteControl({...})`을 둔다 | 약 6879행 |
| `midi?.scheduleFeedback()`가 있는 곳마다 `remote?.planChanged()`를 함께 부른다. 행 번호는 바뀌었을 수 있으니 grep으로 찾는다 | 1174, 2098, 3467, 3479, 4125행 |
| `midi?.onModelChanged()` 옆에 `remote?.onModelChanged()`를 둔다. layout을 다시 보낸다 | 약 4508행 |
| `WriteSource`에 `"remote"`를 추가한다 | `src/ui/trace-probe.ts` 약 33행 |
| Live sync 상태가 바뀔 때 `remote?.planChanged()`를 부른다. `live` 플래그 전달용이다. `liveSessionUp` 변수를 쓴다 | — |
| Device 메뉴에 버튼을 추가한다. `index.html`의 `#btn-midi` 아래에 `#btn-remote`를 두고, 클릭하면 모달로 `http://<IP>:<port>`, PIN, 시작/정지를 보여 준다 | `index.html`, `main.ts` |

- 포트 기본값은 **8765**이고, PIN은 `crypto.getRandomValues`로 6자리를 만든다.
- 플랫폼 래퍼는 `src/core/platform.ts`에 둔다: `remoteStart(port, pin, onEvent)`, `remoteSend(text, client?)`, `remoteStop()`. `midiOpenInput`이 `newChannel`을 쓰는 방식과 같게 만든다.

### 4-4. 확인 방법

- 폰 페이지만 볼 때:
  - `src-tauri/remote/index.html?demo&layer=mix1`을 브라우저로 연다.
  - `layer=graph&sel=ch1`, `node=ch1`도 쓸 수 있다.
- 앱과 함께 볼 때:
  1. `pnpm tauri dev`로 앱을 띄운다.
  2. Device → Remote control로 서버를 시작한다.
  3. 같은 Wi-Fi의 폰에서 `http://<PC IP>:8765`에 접속한다.
- **Windows 방화벽**이 처음 실행할 때 「개인 네트워크 허용」을 묻는다. 허용해야 폰이 붙는다.

## 5. 환경 준비

### 공통
- Node 24, pnpm, Rust stable(1.94 이상), 서브모듈을 쓴다.
- 처음 한 번:
  ```
  git submodule update --init --recursive
  pnpm install
  echo "" > src-tauri/THIRD_PARTY_LICENSES.html     # gitignore 대상. 없으면 cargo build가 실패한다
  ```
- 테스트를 실행하기 전에 `pnpm build:common`을 해야 한다(`@urx/device-control` 빌드). `pnpm test`는 이것을 자동으로 한다.

### Mac (이 작업 PC)
- Node 25가 기본이라 `source ~/.nvm/nvm.sh && nvm use 24`가 필요하다.
- Rust는 `. ~/.cargo/env`로 불러온다(PATH 미등록).
- URX44는 없다. 코딩, 단위 테스트, 데모 페이지 확인만 한다.

### Windows (집, 실기)
- Node 24 LTS, pnpm(`corepack enable`), Rust(rustup, MSVC), WebView2, Yamaha Device Center가 필요하다.
- PowerShell에서는 플레이스홀더를 `New-Item src-tauri/THIRD_PARTY_LICENSES.html -Force`로 만든다.
- 실기를 쓰기 전에 **장비에 씬을 먼저 저장한다**. 쓰기는 장비 설정을 덮어쓴다.
- 앱은 한 번에 하나만 실행한다(`AGENTS.md`).

### 검증 명령
```
cd src-tauri && cargo test --lib            # Rust (remote 7개 + ACL 포함)
pnpm test                                   # vitest
pnpm build                                  # tsc + vite
cargo fmt && pnpm format                    # 커밋 전
```

## 6. 결정 기록

| 결정 | 이유 |
|---|---|
| 폰 ↔ 컴퓨터는 WebSocket(LAN), 서버는 Rust 쪽에 둔다 | 웹뷰는 서버를 열 수 없다. Rust에서 열고 Tauri Channel로 프론트에 중계한다(MIDI 입력과 같은 방식) |
| WebSocket을 직접 구현한다(tungstenite를 쓰지 않음) | 상위 저장소가 의존성 추가에 엄격하다. 필요한 기능은 텍스트 프레임, ping, close뿐이다 |
| PIN을 Rust에서 검사한다 | 인증 전 메시지는 프론트까지 오지 않는다 |
| 카탈로그 전체 + 자동 UI | 「URX Router에서 되는 건 폰에서도 전부」라는 요구를 만족한다. 새 컨트롤이 생기면 폰도 자동으로 따라간다 |
| 값 쓰기는 MIDI와 같은 경로(bindControl → set → 미러 → markChanged)를 쓴다 | 링크된 페어, 인서트 FX 미러, 잠금, 실행 중 차단을 그대로 물려받는다. 따로 만들면 어긋난다 |
| 도식은 앱 SVG를 복사하지 않고 데이터(graph)만 보내 폰에서 4열 압축 배치로 그린다 | 앱 캔버스는 폰보다 훨씬 넓어 통째로 축소하면 글씨를 읽을 수 없다. 열 안 순서는 plan 좌표를 따른다 |
| 레이어 전환 시 스트립 DOM을 유지하고 id만 다시 바인딩한다 | 다시 그리지 않고 CSS transform 전환으로 미끄러지게 하기 위해서다. 이것이 이 프로젝트의 핵심 체감이다 |

## 7. 알려진 문제·메모

- 데모의 상세 화면 이름은 임시다. 실제로는 앱의 `controlLabel`(MIDI 화면과 같은 이름)을 받는다.
- dB 외 값은 % 표시다(4-2의 7번 참고).
- 도식의 선 ON/OFF 기준은 아직 정하지 않았다. 후보는 송출 레벨 -∞ 또는 `params.on === false` 또는 mute 컨트롤이다. 연결할 때 정한다.
- `lan_addresses()`는 기본 경로 인터페이스 하나만 준다. VPN이 켜져 있으면 엉뚱한 IP가 나올 수 있다.
