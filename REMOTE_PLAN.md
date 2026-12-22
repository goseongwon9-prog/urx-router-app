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
| `{"t":"plot","node":"ch1","kind":"comp","sel":0,"w":362,"h":224}` | 조정 화면을 연다. 앱은 그 폰에 `plot`을 보내고, 값이 바뀔 때마다 다시 보낸다. `kind`는 gate/comp/eq/ducker, `sel`은 EQ 밴드(0~3). `{"t":"plot","node":null}`로 닫는다 |

앱 → 폰:

| 메시지 | 내용 |
|---|---|
| `layout` | `{nodes:[{id,label,kind,dyn?}], controls:[{id,node,param,scope,kind,label}]}`. `dyn`은 그 노드에 있는 조정 화면 목록이다(`["gate","comp","eq"]`). 모델이나 컨트롤 집합이 바뀌면 다시 보낸다 |
| `state` | `{v:{id:0..1}, x:{id:"표시 문자열"}, live:bool, scene:"05"|"P03"|null}`. `scene`은 장비의 현재 씬 번호다(읽은 적 없으면 null). 변경분만 보내고, 처음에는 전체를 보낸다 |
| `graph` | `{nodes:[{id,label,sub?,column,y}], wires:[{from,to,on,tap?}]}`. `tap`은 `params.tap`("pre"/"post")을 그대로 보낸다. PRE는 점선, POST나 항상 POST인 선은 실선, 꺼진 송출(`on:false`)은 가늘고 흐린 실선으로 그린다. 노드는 숨김(`plan.hidden`)을 빼고 보낸다. `column`은 input/channel/bus/output, `y`는 `plan.positions[id].y`(열 안 순서용). 선은 `plan.connections`의 `"node:port"`에서 노드 id만 쓴다 |
| `plot` | `{node,kind,sel,w,h,title,off,hint,bands?,fields:[id],ops:[...]}`. `ops`는 앱 조정 화면의 그리기 코드가 기록용 캔버스에 남긴 호출 목록이다(`["=",속성,값]` 또는 `[메서드,...인자]`). 폰은 그대로 다시 그린다. 그 노드에 없는 화면이면 `ops:null` |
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
  - 페이더·팬·가로 슬라이더 이동 곡선(`--move`): 거리의 90%까지 일정한 속도로 가고 남은 10%에서 부드럽게 멈춘다. CSS `linear()`를 쓰고, 지원하지 않는 브라우저는 `--glide`로 대체한다(12-22)
- [x] 프론트 연결 `src/ui/remote.ts` (12-22) — 메시지 처리, 상태 방송, graph 전송
- [x] Device 메뉴 「Phone remote」(`#btn-remote`): 오른쪽 아래 패널에 주소·PIN·접속 수·정지
- [x] i18n `en.ts`/`ja.ts` `remote` 절 (사용자 문서 `docs/{en,ja}`는 아직)
- [x] vitest `src/ui/remote.test.ts` (sync·set·거절·잘못된 메시지·graphOf)
- [ ] Windows 실기 테스트 (URX44 + 폰)
- [x] GATE/COMP/EQ/DUCKER 조정 화면 (12-22): 상세 시트 위쪽 「전체 / GATE / COMP / EQ」. 그래프는 `src/ui/remote-plot.ts`가 앱 조정 화면 코드(`dyn-registry.ts`)로 그린 호출을 보내 폰이 다시 그린다. EQ는 밴드 4개 전환. 그래프 아래에 그 화면의 값, 「설정」에 나머지(Auto Makeup, 1-knob, Band ON 등)
- [x] 머리말에 장비의 현재 씬 번호(`SCENE 05`) (12-22)
- [ ] 조정 화면 다듬기: 그래프를 손가락으로 끌어 Threshold·EQ 밴드 조정, GR 미터·입력 점(미터 구독 필요), GEQ(그래프 없음) 화면
- [ ] **Claude 연결 A (MCP)** — 실기 테스트 다음 순서(12-22 결정). 4-5 참고
- [ ] 2단계(B): 카탈로그 밖 조작 (씬 리콜, Input Source, Output Patch, 라우팅 선 편집, 샘플레이트)
- [ ] APK 단계 보안: PC 화면 QR로 긴 무작위 키를 넘겨 메시지 전체를 암호화(AES-GCM), PIN 실패 잠금을 기기별로. 브라우저는 `http://`에서 `crypto.subtle`을 못 쓰므로 페이지 단계에서는 불가(12-22 결정)
- [ ] 3단계: Android APK (Tauri Android 또는 WebView 래퍼). 자동 재연결, 여러 기기 동시 접속 다듬기
- [ ] Claude 연결 B: APK 안의 Claude 버튼(글·음성 요청 → Claude API 도구 호출). A에서 다듬은 도구를 그대로 쓴다
- [ ] 레벨 미터 표시 (`vd_meters_subscribe` 재사용 검토)

## 4. 구현 위치와 실기 테스트

### 4-1. 코드 위치

| 무엇 | 어디 |
|---|---|
| MIDI와 같이 쓰는 쓰기 경로 | `src/ui/midi.ts`의 `applyControlWrite`, `controlLabel` / `src/core/midi/controls.ts`의 `bindAllControls`, `display()` |
| 리모컨 본체 | `src/ui/remote.ts`의 `RemoteControl`, `graphOf`, `controlText` |
| 앱 연결 | `src/main.ts`의 `externalBlocked`, `applyExternalEdit("remote", …)`, `remote?.planChanged()`(`midi?.scheduleFeedback()` 옆마다) |
| 셸 래퍼 | `src/core/platform.ts`의 `remoteStart`, `remoteSend`, `remoteStop` |

- `set{id,v}` 처리는 MIDI 엔진 `commit`과 같다: 차단·거절이면 `refused`와 현재 값을 그 폰에만 보낸다. CUE는 plan 밖이라 미러를 거치지 않는다.
- 상태는 40ms로 묶어 변경분만 보낸다. 컨트롤 목록이 바뀌면 layout을, 연결이 바뀌면 graph를 다시 보낸다.
- 표시 문자열: 다이내믹스·EQ는 앱과 같은 단위(`formatDyn`), 레벨은 dB, 팬은 L/R, 토글은 ON/OFF, 나머지는 %.

### 4-2. 실기 테스트 순서 (Windows)

1. `git pull` → `pnpm install` → (처음이면) 플레이스홀더 파일 생성(5절)
2. **장비 씬을 먼저 저장하고, 모니터·헤드폰 볼륨을 낮춰 둔다.** 폰의 쓰기는 장비 설정을 바로 덮어쓴다. 잘못 건드려 페이더가 끝까지 올라가도 귀와 스피커가 다치지 않게 한다.
3. `pnpm tauri dev`로 앱을 띄우고 URX44에 연결한다. 앱은 하나만 띄운다(`AGENTS.md`).
4. Device 메뉴 → **Phone remote**. 오른쪽 아래에 `http://<PC IP>:8765`와 PIN이 뜬다.
5. Windows 방화벽이 물으면 **「개인」만 체크해 허용한다. 「공용」은 체크하지 않는다**(아래 4-3).
6. 같은 Wi-Fi의 폰 브라우저로 그 주소에 접속해 PIN을 입력한다.
7. 4-4 체크리스트를 확인한다. 결과와 이상 동작은 이 문서 7절에 날짜와 함께 남긴다.

#### 접속이 안 될 때
- 폰과 PC가 **같은 공유기**에 붙어 있는지 본다. 게스트 Wi-Fi나 5G/2.4G 분리 망은 서로 막혀 있을 수 있다.
- 집 Wi-Fi가 「공용」으로 잡혀 있으면 「개인」 허용만으로는 막힌다. Windows 설정 → 네트워크 → Wi-Fi 속성에서 「개인」으로 바꾼다. 「공용」 허용으로 해결하지 않는다.
- 주소가 VPN 쪽 IP로 나오면 VPN을 끄거나 `ipconfig`의 Wi-Fi IP로 접속한다.
- PIN이 계속 거절되면 앱에서 Phone remote를 껐다 켠다. 10회 실패 잠금이 풀리고 새 PIN이 나온다.
- 폰 페이지만 볼 때: `src-tauri/remote/index.html?demo&layer=mix1`(`layer=graph&sel=ch1`, `node=ch1` 가능).

### 4-3. 방화벽 허용과 보안 (12-22 정리)

허용하면 「개인」 네트워크의 기기가 이 앱의 8765 포트에 접속할 수 있다. 포트는 Phone remote를 켰을 때만 열린다. 서버가 하는 일은 PIN 확인 후 카탈로그 값 읽기·쓰기뿐이다. 파일 접근이나 명령 실행 기능은 없다.

| 위험 | 정도 | 대응 |
|---|---|---|
| PIN을 아는 사람이나 오조작으로 볼륨이 급히 커짐 | 실제로 가장 큼 | 테스트 전 볼륨 낮추기, 씬 저장 |
| 평문 HTTP/WS: 같은 Wi-Fi에서 엿보면 PIN과 값이 보임 | 집 WPA2에서는 낮음 | 카페·회사 Wi-Fi에서는 켜지 않는다. 암호화는 APK 단계에서 결정 |
| PIN 10회 실패 시 서버 전체가 잠김: 같은 망의 기기가 일부러 막을 수 있음 | 불편 수준 | Phone remote 껐다 켜기 |
| 동시 연결 수 제한이 없음: 연결을 대량으로 열면 앱이 느려질 수 있음 | 집에서는 무시 | 필요하면 상한 추가(알려진 문제) |
| PIN 없이도 페이지 파일(GET /)은 받아 감 | 없음 | 값은 PIN 뒤에만 있다 |
| PIN 무작위 대입 | 사실상 없음 | 6자리, 실패마다 1초 지연, 10회 제한 |

- **카페·연습실**: 공용 와이파이에 직접 붙이지 않는다(대개 기기 간 통신이 막혀 있고, 「공용」 허용은 포트를 모두에게 연다). **폰 핫스팟에 PC를 연결**해 쓴다. 인터넷은 필요 없다. Windows가 그 망을 「공용」으로 잡으면 그 망만 「개인」으로 바꾼다.
- 블루투스 테더링(PAN)도 IP망이라 코드 변경 없이 동작한다. 블루투스 전용 통신으로 바꾸는 것은 폰 브라우저 미지원·PC 쪽 GATT 서버·BLE 대역폭 때문에 하지 않는다(12-22 검토).
- Node.js가 따로 네트워크 허용을 물으면 거부해도 된다. 폰은 앱의 8765 포트로만 붙는다.
- 다 쓰면 Phone remote를 끈다. 규칙을 지우려면 「Windows 방화벽을 통해 앱 허용」에서 제거한다. 개발 모드 실행 파일은 `src-tauri/target/debug/` 안에 있어서, 릴리스 빌드는 처음 실행할 때 다시 묻는다.

### 4-4. 실기 체크리스트 (첫 테스트)

- [ ] 폰에서 PIN 입력 → 접속, 앱 패널의 접속 수가 1로 바뀜
- [ ] 틀린 PIN → 거절, 1초 뒤 다시 입력 가능
- [ ] 폰 페이더 → 앱 화면과 장비 값이 따라옴(소리로도 확인)
- [ ] 앱·장비에서 바꾼 값 → 폰에 반영됨(앱 → 폰 방향)
- [ ] 페이더를 잡고 있는 동안 앱의 에코 때문에 손가락 밑에서 튀지 않음
- [ ] 레이어 전환 시 페이더가 90% 지점까지 빠르게 가고 끝에서 부드럽게 멈춤(실기 체감)
- [ ] 링크된 스테레오 채널: 한쪽을 움직이면 짝도 같이 움직임
- [ ] COMP/EQ 상세 값이 Hz·dB·ms 단위로 보이고 바뀜
- [ ] 도식: 실제 라우팅과 일치, PRE 송출은 점선
- [ ] Live sync 중이거나 앱이 장비를 쓰는 중이면 폰에 거절 메시지가 뜨고 값이 원래대로 돌아감
- [ ] 폰 화면을 잠갔다 켜기, Wi-Fi 끊었다 붙이기 → 다시 접속됨(20초 무응답이면 서버가 끊는다)
- [ ] 폰 두 대(또는 탭 두 개) 동시 접속 시 서로의 조작이 보임
- [ ] 폰 가로·세로 회전, 태블릿
- [ ] Phone remote 끄기 → 폰 연결이 끊어짐

- 폰 페이지만 볼 때: `src-tauri/remote/index.html?demo&layer=mix1`(`layer=graph&sel=ch1`, `node=ch1` 가능).
- 주소가 VPN 쪽 IP로 나오면 VPN을 끄거나 `ipconfig`의 Wi-Fi IP로 접속한다.

### 4-5. Claude 연결 계획 (12-22 결정)

순서: ① Windows 실기 테스트 → ② A: MCP → ③ 2단계(B) 패치·라우팅 편집 → ④ APK + B(Claude 버튼).

**A: MCP 서버**
- PC에서 도는 작은 프로그램이 폰처럼 리모컨 서버(`ws://127.0.0.1:8765/ws`)에 PIN으로 접속하고, Claude Code / Claude Desktop에 도구를 내놓는다. 앱 쪽 쓰기 경로·거절은 그대로 적용된다.
- 도구 후보: 노드·컨트롤 목록 조회, 현재 값 조회(표시 문자열 포함), 여러 값 한 번에 바꾸기, 연결도(graph) 조회, 현재 씬.
- **단위 변환**: 프로토콜 값은 0..1이다. Claude는 dB·Hz·ms·L/R로 말하므로, 실제 단위 ↔ 0..1 변환을 붙인다(레벨은 `posToLevel`의 역, 다이내믹스·EQ는 `dynToPos`/`dynFromPos` 등 앱 함수 재사용).
- **안전장치**: 적용 전 바뀔 목록을 보여 주고 확인받기, 레벨 급상승 제한, 작업 전 씬 저장 안내.
- 한계: 지금 바꿀 수 있는 것은 레벨·송출(양, PRE/POST, 뮤트)·팬·GATE/COMP/EQ다. 입력 소스·출력 패치·라우팅 선 편집은 ③ 이후에 Claude도 할 수 있다.

**B: APK 안의 Claude 버튼**
- 폰에서 글·음성 요청 → Claude API(도구 사용) → 같은 도구로 적용. API 사용료와 인증이 따로 필요하다.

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
| 조정 화면 그래프는 앱이 그린 캔버스 호출을 기록해 보내고 폰이 재생한다 | 커브 계산(니, 게이트 범위, EQ 응답)을 폰에 다시 짜면 앱과 어긋난다. 같은 코드가 두 화면을 그린다. 폰 페이지는 빌드 없이 Rust에 포함된 HTML 한 장으로 유지된다 |
| 레이어 전환 시 스트립 DOM을 유지하고 id만 다시 바인딩한다 | 다시 그리지 않고 CSS transform 전환으로 미끄러지게 하기 위해서다. 이것이 이 프로젝트의 핵심 체감이다 |

## 7. 알려진 문제·메모

- ⏸ 실제 장비·폰으로는 아직 한 번도 돌려 보지 않았다(12-22 기준, 단위 테스트와 데모 페이지만 확인).
- 도식의 선 ON/OFF는 `params.on !== false`로 정했다. 송출 레벨 -∞는 아직 반영하지 않는다.
- 조정 화면 그래프 메시지는 EQ가 약 11KB, COMP 6KB, GATE 3KB다. 슬라이더를 끄는 동안 40ms마다 다시 보낸다.
- 프리셋: 앱에는 COMP/EQ/GATE 프리셋 저장소가 없다. 장비 씬은 현재 번호와 커서만 읽고(`PARAMS.CURRENT_SCENE`·`SCENE_CURSOR`는 readOnly), 저장·리콜은 앱에도 없다. 씬 이름은 읽지 않는다. 앱의 저장 단위는 plan 파일(`.json`)이고, 현재 파일 이름은 따로 기억하지 않는다(`dirty` 플래그만 있음).
- 서버에 동시 연결 수 상한이 없고, PIN 10회 실패 잠금은 서버 전체에 걸린다(4-3).
- `lan_addresses()`는 기본 경로 인터페이스 하나만 준다. VPN이 켜져 있으면 엉뚱한 IP가 나올 수 있다.
