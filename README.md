# agent-cursor-mcp

AI 에이전트가 **내가 평소 쓰는 Chrome**(로그인 세션 그대로)을 조작하게 해 주는 MCP 서버 + Chrome 확장.

- **별도의 에이전트 커서**: 클릭·호버·입력 때마다 페이지 위에 에이전트 이름이 붙은 커서가 움직인다. 입력은 CDP(Chrome DevTools Protocol)로 전달되므로 **내 실제 마우스는 전혀 움직이지 않는다.**
- **에이전트별 탭 그룹**: 에이전트(MCP 클라이언트)마다 `Agent · claude-code`, `Agent · codex` 같은 탭 그룹이 색깔별로 생기고, 그 에이전트는 자기 그룹 안의 탭만 다룬다. 내 기존 탭은 건드리지 않는다. 세션이 끝나면 그룹이 회색 `✓` 로 바뀌고 탭은 남겨 둔다.
- **에이전트 전용 창 (기본값)**: 에이전트 탭 그룹은 별도 Chrome 창에 열린다. 같은 프로필의 창이라 **로그인 세션(쿠키)은 그대로 공유**되고, 내가 쓰던 창은 화면을 빼앗기지 않는다. 확장 팝업에서 "My current window"로 바꾸면 예전처럼 현재 창에 연다.
- **일시정지·넘겨받기**: 에이전트가 일하는 탭 왼쪽 아래의 `⏸ Pause` 버튼, 확장 팝업, 단축키 `Alt+Shift+P`로 언제든 멈추고 직접 조작할 수 있다. 멈춘 동안 에이전트는 화면을 읽기만 하고 아무것도 바꾸지 못한다. `▶ Resume`으로 돌려준다.
- **사용자에게 묻기**: 로그인·MFA·캡차·결제처럼 사람이 해야 하는 단계에서 에이전트가 `browser_ask_user`로 페이지 위에 안내 카드를 띄우고 기다린다 (데스크톱 알림도 표시). 로그인 리다이렉트로 페이지가 바뀌어도 카드가 유지된다.

## 구조

```
MCP 클라이언트 ──stdio──▶ src/mcp-server.js ──unix socket / named pipe──▶ src/hub.js ──Native Messaging──▶ Chrome 확장
 (에이전트마다 1개)                                                          (Chrome이 직접 실행)
```

- 네트워크 포트를 **하나도 열지 않는다.** hub는 Chrome이 Native Messaging으로 띄우며, 매니페스트의 `allowed_origins`에 적힌 확장 ID만 연결할 수 있다.
- MCP 서버 ↔ hub 구간은 OS별로 다르다.

  | | macOS / Linux | Windows |
  |---|---|---|
  | 통신 | Unix socket `~/.agent-cursor/hub.sock` (디렉토리 0700, 소켓 0600) | Named pipe `\\.\pipe\agent-cursor-<사용자별 해시>` |
  | 상태·playbook 위치 | `~/.agent-cursor/` | `%LOCALAPPDATA%\agent-cursor\` |
  | 호스트 등록 | 브라우저 설정 폴더의 `NativeMessagingHosts/*.json` | 레지스트리 `HKCU\Software\<브라우저>\NativeMessagingHosts\com.agentcursor.hub` |
  | hub 실행기 | `bin/hub-launcher` (sh) | `bin\hub-launcher.bat` |

  Windows named pipe는 Node가 기본 보안 설정으로 만들기 때문에 macOS/Linux의 0600 소켓만큼 엄격하지 않다 (같은 PC의 다른 사용자 계정이 파이프를 열어볼 수 있음). 개인 PC 단독 사용을 전제로 한다.
- 확장 ID는 `manifest.json`의 `key`로 고정되어 있다 (`hllljgpljjmhkchbakdgfhkccokbcglh`).

## 설치 (macOS / Linux / Windows 공통)

요구사항: Node.js 20 이상, Google Chrome (또는 Edge·Brave·Chromium), Git.

```bash
git clone https://gitlab.bys.digital/bys/agent-cursor-mcp.git
cd agent-cursor-mcp
npm install
npm run install-host      # Native Messaging 호스트 등록 + 다음 단계 안내 출력
```

Windows에서는 PowerShell이나 cmd에서 같은 명령을 실행하면 된다 (관리자 권한 불필요, HKCU에만 기록). Chrome·Edge·Brave·Chromium 키를 모두 등록한다.

1. `chrome://extensions` → 개발자 모드 ON → **압축해제된 확장 프로그램 로드** → `extension/` 폴더
2. 확장 아이콘 팝업에서 **Hub connected** 확인
3. MCP 등록 (Claude Code 예시, 경로는 `install-host` 출력 그대로 사용):
   ```bash
   claude mcp add agent-cursor -s user -- node /path/to/agent-cursor-mcp/src/mcp-server.js
   ```
   탭 그룹·커서 라벨은 MCP 클라이언트 이름(`claude-code` 등)을 쓴다. 바꾸려면 `AGENT_CURSOR_AGENT_NAME` 환경변수.

제거: `npm run uninstall-host` 후 확장 삭제 (Windows는 레지스트리 키도 삭제).

저장소 폴더를 옮기면 `npm run install-host`를 다시 실행한다 (실행기 경로가 등록되어 있음).

### 사용해 보기

Claude Code를 새로 시작한 뒤 이렇게 요청하면 된다.

- "agent-cursor로 https://example.com 열고 첫 번째 링크 눌러줘" → `Agent · claude-code` 탭 그룹이 생기고 에이전트 커서가 움직인다.
- "내가 보여줄게, 주문하는 과정 기억해" → Teach mode 녹화 툴바가 뜬다. 작업 후 ■ Stop.
- "쿠팡 장바구니 열어줘, 로그인 필요하면 나한테 말해" → 로그인이 필요하면 페이지에 안내 카드가 뜬다. 로그인 후 **Done ✓**.
- 에이전트가 잘못 가고 있으면 탭 왼쪽 아래 **⏸ Pause** (또는 `Alt+Shift+P`) → 직접 조작 → **▶ Resume**.
- 연결이 안 되면 확장 팝업의 상태와 `~/.agent-cursor/hub.log` (Windows: `%LOCALAPPDATA%\agent-cursor\hub.log`)를 확인한다.

## 도구 (28개)

| 도구 | 제목 | 성격 | 설명 |
|---|---|---|---|
| `browser_navigate` / `browser_navigate_back` | Navigate to a URL / Go back | destructive | 에이전트 탭에서 이동, 스냅샷 반환 |
| `browser_snapshot` | Page snapshot | read-only | Chrome 접근성 트리 기반 스냅샷 (`- button "Save" [ref=e12]`, 역할·이름·상태·구조). ref는 문서 내에서 고정. `mode: "dom"`이면 예전 방식 |
| `browser_find` | Find in page snapshot | read-only | 요소/텍스트 검색, 찾은 항목마다 ref 부여 |
| `browser_click` / `browser_hover` / `browser_drag` | Click / Hover mouse / Drag mouse | destructive | 커서 이동 후 클릭·호버·드래그 (HTML5 drag-and-drop 지원) |
| `browser_type` / `browser_fill_form` / `browser_select_option` | Type text / Fill form / Select option | destructive | 입력, 폼 일괄 입력, select 선택 |
| `browser_press_key` / `browser_scroll` | Press a key / Scroll | destructive | `Enter`, `Control+a` 등 / 휠 스크롤 |
| `browser_wait_for` | Wait for | read-only | 텍스트 출현·사라짐, 시간, `networkIdle` 대기 |
| `browser_ask_user` | Ask the user | read-only | 사용자에게 안내 카드(완료 / 못 함 버튼, 선택적 답변 입력)를 띄우고 응답을 기다림 |
| `browser_pdf_save` | Save as PDF | read-only | 현재 탭을 PDF로 저장 (아래) |
| `browser_handle_dialog` | Handle a dialog | destructive | alert/confirm/prompt 수락·거절 (동작이 대화상자를 띄우면 결과에 표시됨) |
| `browser_file_upload` | Upload files | destructive | `<input type=file>` 또는 파일 선택창을 여는 버튼에 파일 지정 |
| `browser_drop` | Drop files or data onto an element | destructive | 파일/데이터를 요소에 드롭 |
| `browser_console_messages` | Get console messages | read-only | console 로그, 예외, 브라우저 로그 |
| `browser_network_requests` / `browser_network_request` | List network requests / Show network request details | read-only | 요청 목록, 헤더·payload·응답 본문 |
| `browser_take_screenshot` | Take a screenshot | read-only | viewport / 전체 페이지 / 요소, 파일 저장 |
| `browser_evaluate` | Evaluate JavaScript | destructive | 페이지 JS 실행 (ref 주면 요소를 인자로) |
| `browser_run_code_unsafe` | Run Playwright code (unsafe) | destructive | Playwright 스타일 `page` 객체로 여러 단계를 한 번에 실행 (아래) |
| `browser_resize` | Resize browser window | destructive | 에이전트 탭 viewport만 변경 (내 창은 그대로) |
| `browser_tabs` / `browser_close` | Manage tabs / Close browser | destructive | 그룹 안 탭 관리 / 세션 해제 |
| `agent_cursor_teach` | Teach mode | destructive | 사용자 시연을 녹화해 playbook 생성 (아래) |

원본의 `agent_cursor_save_token`은 없다. 원본은 Playwright MCP Bridge 확장 토큰이 필요하지만, 여기서는 Chrome이 Native Messaging으로 확장 ID를 검증하므로 토큰이 필요 없다.

### 동작 후 안정화 대기

클릭·입력·키 입력·이동 뒤에는 자동으로 기다린다: 페이지 이동 완료 → 네트워크 요청이 0.4초간 없을 때까지 (최대 4초, 이미지·폰트·WebSocket·8초 넘게 걸린 long-polling은 제외) → DOM 변경이 0.2초간 멈출 때까지 (최대 1.5초). 느린 SPA에서 "클릭했는데 아직 안 바뀐" 상태를 읽는 실수가 줄어든다.

### browser_pdf_save

Chrome의 인쇄 기능(`Page.printToPDF`, 텍스트 선택 가능)을 먼저 시도하고, 일반 Chrome에서 이 기능을 쓸 수 없으면 전체 페이지 스크린샷을 용지 비율로 잘라 **이미지 PDF**를 만든다 (텍스트 선택 불가). 기본 저장 위치는 `~/Downloads/<제목>-<시각>.pdf`. `method: "image"`로 이미지 방식을 강제할 수 있다.

### browser_run_code_unsafe

코드는 MCP 서버 프로세스(Node)에서 실행된다 (로컬 권한 그대로 — 그래서 unsafe). `page`는 실제 Playwright가 아니라 같은 API 모양을 흉내 낸 facade이며, 모든 동작이 에이전트 커서로 보인다.

```js
async (page, params) => {
  await page.goto('https://example.com/login');
  await page.getByLabel('Email').fill(params.email);
  await page.getByRole('button', { name: 'Next' }).click();
  await page.locator('#status').expectToContainText('Welcome');
  return await page.title();
}
```

지원: `goto/goBack/url/title/waitForURL/waitForTimeout/evaluate/screenshot/keyboard.press/handleDialog/askUser(message)`, `locator(css | "text=…" | 'css:has-text("x")')`, `getByRole/getByText/getByLabel/getByPlaceholder/getByTestId/getByRef`, `.first/.last/.nth/.filter/.locator`, `.click/fill/press/check/selectOption/setInputFiles/dragTo/hover/waitFor/textContent/inputValue/isVisible/count`, 그리고 확인용 `.expectToContainText(text)`. `page.on()` 이벤트는 미지원.

### Teach mode

1. 에이전트가 `agent_cursor_teach action=start name="…"` → 에이전트 탭 오른쪽 아래에 녹화 툴바가 뜬다.
2. 사용자가 그 탭에서 작업한다. **✎ Note** 로 설명, **✓ Check** 후 기대 결과 요소 클릭, **■ Stop** 으로 종료. 녹화 중에는 에이전트의 브라우저 조작이 차단된다.
3. `action=build` → `~/.agent-cursor/playbooks/<host>/<name>/` 에 `playbook.md`, `replay.js`, `steps.json`, `screenshots/` 생성, `<host>/SITE.md` 갱신 (auto 마커 바깥 내용은 보존). 에이전트가 `TODO(agent)` 를 채운다.
4. 다음 번엔 `action=list host=…` 로 찾아서 `browser_run_code_unsafe {path: ".../replay.js", params: {...}}` 한 번으로 재실행.

비밀번호 등 secret 필드 값은 저장하지 않는다 (replay.js에서 빈 값 + 실행 시 params로 전달).

## 알아둘 점

- 에이전트가 탭에 붙어 있는 동안 Chrome 상단에 "디버깅 중" 안내 막대가 뜬다 (`chrome.debugger` 사용 시 Chrome이 항상 표시). 막대의 취소를 누르면 연결이 끊기고, 다음 동작 때 다시 붙는다.
- 동작 시 해당 에이전트 탭을 활성 탭으로 전환한다. Chrome은 최소화된 창을 멈추므로 창이 화면에 보여야 한다.
- `chrome://`, 웹 스토어 페이지는 조작할 수 없다. 교차 출처 iframe 내부 요소는 스냅샷에 나오지 않는다.
- 여러 Chrome 프로필을 동시에 띄우면 먼저 연결한 프로필만 hub를 쓴다.
- `browser_press_key`의 `ControlOrMeta+a`는 macOS에서 Cmd, Windows/Linux에서 Ctrl로 동작한다.
- 에이전트 전용 창이 내 창 뒤에 완전히 가려지면 Chrome이 그 창을 "보이지 않음"으로 처리해 동작이 느려지거나 시간 초과가 날 수 있다. 그럴 땐 전용 창이 조금이라도 보이게 두거나, 팝업에서 "My current window" 모드로 바꾼다. MCP 등록 시 `AGENT_CURSOR_WINDOW=current|separate` 환경변수로 에이전트별로 정할 수도 있다.
- 단축키는 `chrome://extensions/shortcuts`에서 바꿀 수 있다.
- 확장을 업데이트(`git pull`)한 뒤에는 `chrome://extensions`에서 Agent Cursor의 새로고침 버튼을 누른다. 새 권한(알림)이 추가된 버전이면 Chrome이 확인을 요청할 수 있다.

## 테스트

```bash
npm test   # Chrome 없이 hub/MCP 프로토콜 검증 (가짜 확장)
```

실제 브라우저 E2E (Playwright headless Chromium에 확장을 로드해 28개 도구, teach 녹화→build→replay, 일시정지, ask_user, 창 모드, PDF 검증. 전부 임시 디렉토리에서 실행, macOS/Linux 전용. `E2E_VERBOSE=1`이면 전체 출력):

```bash
npm install --no-save playwright && npx playwright install chromium
npm run e2e
```
