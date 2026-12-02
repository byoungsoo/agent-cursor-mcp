# agent-cursor-mcp

AI 에이전트가 **내가 평소 쓰는 Chrome**(로그인 세션 그대로)을 조작하게 해 주는 MCP 서버 + Chrome 확장.

- **별도의 에이전트 커서**: 클릭·호버·입력 때마다 페이지 위에 에이전트 이름이 붙은 커서가 움직인다. 입력은 CDP(Chrome DevTools Protocol)로 전달되므로 **내 실제 마우스는 전혀 움직이지 않는다.**
- **에이전트별 탭 그룹**: 에이전트(MCP 클라이언트)마다 `Agent · claude-code`, `Agent · codex` 같은 탭 그룹이 색깔별로 생기고, 그 에이전트는 자기 그룹 안의 탭만 다룬다. 내 기존 탭은 건드리지 않는다. 세션이 끝나면 그룹이 회색 `✓` 로 바뀌고 탭은 남겨 둔다.

## 구조

```
MCP 클라이언트 ──stdio──▶ src/mcp-server.js ──unix socket──▶ src/hub.js ──Native Messaging──▶ Chrome 확장
 (에이전트마다 1개)                                 (~/.agent-cursor/hub.sock, 0600)   (Chrome이 직접 실행)
```

- 네트워크 포트를 **하나도 열지 않는다.** hub는 Chrome이 Native Messaging으로 띄우며, 매니페스트의 `allowed_origins`에 적힌 확장 ID만 연결할 수 있다. MCP 서버와 hub 사이는 권한 0700 디렉토리 안의 Unix socket이라 현재 OS 사용자만 접근 가능하다.
- 확장 ID는 `manifest.json`의 `key`로 고정되어 있다 (`hllljgpljjmhkchbakdgfhkccokbcglh`).

## 설치 (macOS / Linux)

```bash
npm install
npm run install-host      # Native Messaging 호스트 등록 + 다음 단계 안내 출력
```

1. `chrome://extensions` → 개발자 모드 ON → **압축해제된 확장 프로그램 로드** → `extension/` 폴더
2. 확장 아이콘 팝업에서 **Hub connected** 확인
3. MCP 등록 (Claude Code 예시, 경로는 `install-host` 출력 그대로 사용):
   ```bash
   claude mcp add agent-cursor -s user -- node /path/to/agent-cursor-mcp/src/mcp-server.js
   ```
   탭 그룹·커서 라벨은 MCP 클라이언트 이름(`claude-code` 등)을 쓴다. 바꾸려면 `AGENT_CURSOR_AGENT_NAME` 환경변수.

제거: `npm run uninstall-host` 후 확장 삭제.
Windows: 호스트 매니페스트를 레지스트리 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.agentcursor.hub` 에 등록해야 한다 (스크립트 미지원).

## 도구 (26개)

| 도구 | 제목 | 성격 | 설명 |
|---|---|---|---|
| `browser_navigate` / `browser_navigate_back` | Navigate to a URL / Go back | destructive | 에이전트 탭에서 이동, 스냅샷 반환 |
| `browser_snapshot` | Page snapshot | read-only | 상호작용 요소(`[e12] button "Save"`, ref는 문서 내에서 고정) + 보이는 텍스트 |
| `browser_find` | Find in page snapshot | read-only | 요소/텍스트 검색, 찾은 항목마다 ref 부여 |
| `browser_click` / `browser_hover` / `browser_drag` | Click / Hover mouse / Drag mouse | destructive | 커서 이동 후 클릭·호버·드래그 (HTML5 drag-and-drop 지원) |
| `browser_type` / `browser_fill_form` / `browser_select_option` | Type text / Fill form / Select option | destructive | 입력, 폼 일괄 입력, select 선택 |
| `browser_press_key` / `browser_scroll` | Press a key / Scroll | destructive | `Enter`, `Control+a` 등 / 휠 스크롤 |
| `browser_wait_for` | Wait for | read-only | 텍스트 출현·사라짐, 시간 대기 |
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

지원: `goto/goBack/url/title/waitForURL/waitForTimeout/evaluate/screenshot/keyboard.press/handleDialog`, `locator(css | "text=…" | 'css:has-text("x")')`, `getByRole/getByText/getByLabel/getByPlaceholder/getByTestId/getByRef`, `.first/.last/.nth/.filter/.locator`, `.click/fill/press/check/selectOption/setInputFiles/dragTo/hover/waitFor/textContent/inputValue/isVisible/count`, 그리고 확인용 `.expectToContainText(text)`. `page.on()` 이벤트는 미지원.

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

## 테스트

```bash
npm test   # Chrome 없이 hub/MCP 프로토콜 검증 (가짜 확장)
```

실제 브라우저 E2E (Playwright Chromium에 확장을 로드해 26개 도구와 teach 녹화→build→replay 검증, 전부 임시 디렉토리에서 실행):

```bash
npm install --no-save playwright && npx playwright install chromium
npm run e2e
```
