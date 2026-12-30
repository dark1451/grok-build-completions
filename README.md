# grok-build-completions (`gbc`)

Grok Build Agents SDK(`@cursor/sdk`)를 **OpenAI 호환 HTTP API**로 노출하는 로컬 중계 CLI입니다.  
기본 주소: `http://127.0.0.1:47831/v1` (수동 실행, Windows·macOS·Linux).

## 요구 사항

- Node **24.11.0** 이상 (Active LTS, Node 24 전용)
- 운영 체제: Windows, macOS, Linux
- Grok Build API 키: [Cursor/Grok Build 대시보드](https://cursor.com)에서 발급 후 **환경 변수**에만 등록 (`GROK_BUILD_API_KEY`)
- 이 프로그램이 발급하는 **접근 토큰** (OpenAI 호환 클라이언트용, API 키와 별개)

## 설치

npm에 0.x가 게시되면:

```bash
npm install -g grok-build-completions
```

개발/소스에서는 저장소 루트에서:

```bash
pnpm install
pnpm build
node apps/cli/dist/cli.js --help
```

## 빠른 시작

### 1. API 키

```bash
# Windows (새 터미널 필요)
setx GROK_BUILD_API_KEY "여기에_키"

# macOS·Linux (bash, zsh) 예시
export GROK_BUILD_API_KEY="여기에_키"
```

키는 **이 프로그램이 발급하지 않습니다**. 대시보드에서 복사해 환경 변수에만 넣으세요.

### 2. 점검

```bash
gbc check
```

키, SDK 연결, 포트, 접근 토큰 상태를 확인합니다. 토큰이 없으면 다음 단계로 이동합니다.

### 3. 접근 토큰 발급 (한 번만 화면에 표시)

```bash
gbc token create --label my-client
```

출력된 토큰을 클라이언트의 API 키 입력란에 붙여 넣습니다.

### 4. 서버 실행

```bash
gbc start
```

`Ctrl+C`로 종료하면 잠금 파일과 토큰 `lastUsedAt` 등을 정리합니다.

### 5. 예시 `curl`

```bash
export GBC_TOKEN="위에서_발급한_토큰"

curl -sS http://127.0.0.1:47831/v1/models \
  -H "Authorization: Bearer $GBC_TOKEN" | head

curl -sS http://127.0.0.1:47831/v1/chat/completions \
  -H "Authorization: Bearer $GBC_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"grok-4.7","messages":[{"role":"user","content":"Say OK"}]}'
```

스트리밍:

```bash
curl -sS http://127.0.0.1:47831/v1/chat/completions \
  -H "Authorization: Bearer $GBC_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"grok-4.7","stream":true,"messages":[{"role":"user","content":"Hi"}]}'
```

## OpenAI API 호환 범위

텍스트 생성 표면(`GET /v1/models`, `GET /v1/models/{id}`, `POST /v1/chat/completions`, `POST /v1/responses`, `GET/DELETE /v1/responses/{id}`)을 지원합니다. 이미지 생성·음성·임베딩 등 지원하지 않는 경로는 OpenAI 형식의 HTTP 404(`code: "unknown_url"`), 잘못된 HTTP 메서드는 HTTP 405로 응답합니다.

### `POST /v1/chat/completions`

- **지원:** `model`, `messages`(텍스트 및 `data:` 이미지 URL), `tools`(`type: "function"`), `tool_choice`(`"none"`, `"auto"`, `"required"`, `{"type":"function","function":{"name":"..."}}`), `parallel_tool_calls`(기본 `true`, 다중 `tool_calls` 반환), `stop`(문자열 또는 최대 4개 배열, 스트리밍 경계 포함), `max_tokens` / `max_completion_tokens`(`@cursor/sdk` `limits.maxOutputTokens`로 전달; SDK 특성상 모델 호출 종료 후 검사하므로 단일 호출이 상한을 넘길 수 있음), `response_format`(`text`, `json_object`, `json_schema` 검증 및 복구 재시도), `stream`, `stream_options.include_usage`, 응답 `usage`·`system_fingerprint`·`finish_reason`(`stop`, `tool_calls`, `length`).
- **400 오류로 거부(결과가 달라지지만 SDK에서 미지원):** `n > 1`, `logprobs: true`, `top_logprobs`, `audio`, `"text"` 이외의 `modalities`, `prediction`, 메시지의 `input_audio` 파트.
- **수용 후 무시(`@cursor/sdk` 1.7.0에 샘플링 제어 없음):** `temperature`, `top_p`, `seed`, `presence_penalty`, `frequency_penalty`, `logit_bias`, `user`, `metadata`, `store`, `service_tier`, `prompt_cache_key`, `reasoning_effort`, `verbosity`, `safety_identifier`.

### `POST /v1/responses` (`GET /v1/responses/{id}`, `DELETE /v1/responses/{id}`)

- **지원:** `model`, `input`(문자열 또는 `message`·`input_text`·`output_text`·`input_image(data:)`·`function_call`·`function_call_output` 항목 배열), `instructions`, `tools`(`type: "function"`), `tool_choice`, `parallel_tool_calls`, `max_output_tokens`, `text.format`(`text`, `json_object`, `json_schema`), `previous_response_id`(메모리 내 SDK 에이전트 세션 유지, 유휴 15분 TTL / 최대 64개, 만료·삭제·종료 시 `Agent.delete`로 정리, 알 수 없는 ID는 HTTP 404), `store`(`false`면 미저장 및 즉시 정리), `stream`(`response.created`, `response.output_text.delta`, `response.function_call_arguments.delta`, `response.completed` 등 시맨틱 SSE 이벤트).
- **400 오류로 거부:** `background: true`, `top_logprobs`, `include`의 logprobs, `audio`, `function` 이외의 내장 도구(`web_search`, `file_search` 등), `input_audio`/`input_file`, `file_id`만 있는 `input_image`, `previous_response_id`와 `store: false`의 조합, 이어받기 중 모델 변경.
- **수용 후 무시:** `temperature`, `top_p`, `metadata`, `user`, `truncation`, `reasoning`, `service_tier`, `prompt_cache_key`, `safety_identifier`, `max_tool_calls`.

## 클라이언트 연결

- Base URL: `http://127.0.0.1:47831/v1`
- API 키: `gbc token create`로 받은 **접근 토큰** (Grok Build API 키가 아님)

## 설정 파일

- Windows: `%APPDATA%\grok-build-completions\config.json`
- macOS: `~/.config/grok-build-completions/config.json`
- Linux: `~/.config/grok-build-completions/config.json`. `XDG_CONFIG_HOME`이 절대 경로이면 `$XDG_CONFIG_HOME/grok-build-completions/config.json`을 사용합니다. 비어 있거나 상대 경로이면 무시하고 기본 경로를 사용합니다.

Linux의 같은 폴더에 접근 토큰(`tokens.json`), 잠금 파일(`run/`), 프로필 상태(`state/<profile>/`)도 저장합니다.

MVP는 `default` 프로필만 사용합니다. 호스트·포트 등은 `gbc start --host`, `--port` 등으로 덮어쓸 수 있습니다.

## 모델 허용 목록

`allowedModels`로 클라이언트가 쓸 수 있는 모델을 제한할 수 있습니다. 프로필 설정의 선택 항목이며, 기본값은 제한 없음입니다.

```json
{
  "defaultProfile": "default",
  "profiles": {
    "default": {
      "model": "composer-2.5",
      "allowedModels": ["composer-*", "grok-4.7"]
    }
  }
}
```

- 항목을 여러 개 적을 수 있습니다. 각 항목은 모델 이름 전체이거나 `*`를 쓰는 간단한 글롭입니다. `*`는 빈 문자열을 포함한 아무 문자열에나 맞습니다. `?` 같은 다른 문자는 글자 그대로 비교합니다.
- 비교는 대소문자를 구분합니다.
- `allowedModels`가 없거나 빈 배열 `[]`이면 지금처럼 모든 모델을 허용합니다.
- 목록이 있으면 `GET /v1/models`와 `gbc models`는 허용된 모델만 보여 줍니다.
- 허용되지 않은 모델로 온 `POST /v1/chat/completions` 요청은 SDK를 호출하기 전에 HTTP 400과 OpenAI 형식 오류로 거절합니다. 오류 메시지에 요청한 모델 이름이 들어갑니다. 스트리밍 요청도 같습니다.
- 요청에 `model`이 없으면 기본 모델(`model`, `--model`)을 검사합니다. 기본 모델이 허용 목록에 없으면 `gbc start`가 오류 메시지를 내고 시작하지 않습니다.
- `modelMap` 별칭은 클라이언트가 요청한 이름으로 검사합니다. 별칭이 허용되면 그 별칭이 가리키는 실제 모델이 목록에 없어도 실행됩니다. 반대로 실제 모델이 허용되어 있어도 별칭 이름이 허용되지 않으면 그 별칭 요청은 거절됩니다.
- `gbc start --allowed-models composer-*,grok-4.7`로 설정 파일의 목록을 이번 실행에서만 바꿀 수 있습니다. `--allowed-models ""`처럼 빈 값을 주면 제한을 없앱니다. ","나 공백만 있는 값처럼 모델이 하나도 없는 값은 오류로 처리하고 시작하지 않습니다.

## 명령어 요약

| 명령                                        | 설명                    |
| ------------------------------------------- | ----------------------- |
| `gbc start`                                 | 서버 포그라운드 실행    |
| `gbc check`                                 | 환경·토큰·SDK·포트 점검 |
| `gbc models`                                | SDK 모델 목록           |
| `gbc token create/list/rotate/revoke/prune` | 접근 토큰 관리          |

## 요청·응답 내용 기록 (선택)

기본값은 **꺼짐**입니다. 켜면 `/v1/chat/completions` 요청마다 요청 내용과 모델 응답을 별도 JSONL 파일(한 줄에 요청 하나)로 남깁니다. 모델이 도구 호출 대신 글로 답하는 경우처럼 원인을 확인할 때 씁니다.

켜는 방법:

- `gbc start --log-content` : 프로필 state 폴더의 `request-content.jsonl`에 기록
- `gbc start --log-content <파일 경로>` : 지정한 파일에 기록
- 설정 파일 프로필의 `logContent`: `true`(state 폴더 기본 파일) 또는 파일 경로 문자열. `--log-content`를 주면 설정 파일 값보다 우선합니다.

```json
{
  "defaultProfile": "default",
  "profiles": {
    "default": {
      "logContent": "D:\\development\\data\\grok-build-completions\\request-content.jsonl"
    }
  }
}
```

Windows에서는 `D:\development\data\grok-build-completions\` 아래를 권장합니다.

한 줄에 들어가는 내용:

- `requestId`: 일반 로그의 `chat completion` 줄과 같은 요청 ID, `stream`, `requestedModel`, 실제 실행한 `model`
- `messages`: 들어온 메시지(role, content, tool_call_id, tool_calls 등)
- `tools`: 클라이언트가 보낸 도구의 name, description, parameters
- `attempts`: SDK에 실제로 보낸 프롬프트 `sdkPrompt`(gbc가 붙이는 도구 설명과 출력 형식 지시 포함), 첨부 이미지 `sdkImages`(mimeType, bytes), 모델 원문 `rawOutput`, 해석 결과 `parsed`, 실패 사유 `error`, 재시도 여부 `repair`
- `result`: 클라이언트에 돌려준 최종 결과(text 또는 tool_calls) 또는 오류

가리는 내용: 이미지 데이터(base64)는 `[image omitted: <mime>; <bytes> bytes]`로 바꿉니다. `Authorization` 헤더와 접근 토큰·API 키는 기록하지 않으며, 본문 안에 `Bearer ...` 형태나 키처럼 보이는 문자열이 있으면 `[REDACTED]`로 바꿉니다. 그래도 대화 내용 자체는 그대로 남으므로 확인이 끝나면 끄고 파일을 지우세요.

파일 크기가 20MB를 넘으면 `<파일>.1`로 한 번 옮기고 새 파일에 이어 씁니다(이전 `.1`은 덮어씀).

## 토큰별 세션 고정 (Pinned Session)

기본 동작에서는 `/v1/chat/completions` 요청마다 새 SDK 에이전트를 만들고 닫기 때문에 요청당 초기 오버헤드가 발생합니다. 토큰별로 세션 고정을 켜면 해당 토큰으로 들어오는 `/v1/chat/completions` 요청(및 `previous_response_id`가 없는 `/v1/responses` 요청)이 하나의 장기 SDK 에이전트를 계속 재사용합니다.

### 켜기 / 끄기

```bash
# 새 토큰을 만들 때 세션 고정 켜기
gbc token create --label my-client --pin-session

# 기존 토큰에 세션 고정 켜기 / 끄기 (실행 중인 서버에 다음 요청부터 즉시 반영)
gbc token update <token-id> --pin-session
gbc token update <token-id> --no-pin-session

# 토큰 목록에서 고정 여부 확인 (마지막 열: pinned 또는 -)
gbc token list
```

### 동작 방식

- **새 메시지만 전달:** 이전 대화 전체를 비교(prefix matching)하지 않고, gbc가 마지막으로 반환한 어시스턴트 응답·발급한 `tool_call.id`·이미 전달한 `tool_call_id`를 명시적으로 추적해 에이전트가 아직 보지 않은 새 메시지와 새 이미지만 보냅니다.
- **교정 재시도·축약 히스토리 대응:** 클라이언트가 직전 어시스턴트 도구 호출을 버리고 사용자 안내를 덧붙여 재시도할 때 이미 전달된 도구 결과가 다시 포함되더라도 중복 전달하지 않습니다. 이전 대화가 축약된 새 작업 요청에서도 새 사용자 메시지만 보냅니다.
- **직렬화 및 장애 복구:** 같은 토큰의 요청은 순서대로 직렬 처리합니다. 고정된 에이전트가 오류를 내거나 사용할 수 없게 되면 즉시 정리한 뒤 전체 히스토리로 새 에이전트를 만들어 다시 고정합니다.
- **모델·시스템 프롬프트·도구 변경:** 요청 모델이 바뀌면 기존 세션을 정리하고 새 세션을 시작합니다. 시스템 프롬프트나 도구 정의가 바뀌면 해당 턴에 변경 안내를 함께 전달합니다.
- **유휴 만료(TTL):** 기본 30분(`1800000`ms) 동안 요청이 없으면 세션을 자동으로 정리합니다. 프로필 설정의 `pinnedSessionTtlMs`로 바꿀 수 있습니다.

### 수동 초기화

```bash
# 특정 토큰의 고정 세션 초기화
gbc session reset <token-id>

# 실행 중인 서버의 모든 고정 세션 초기화
gbc session reset
```

실행 중인 서버는 프로필 `stateDir`의 `admin-control.json`(권한 `0600`)에 프로세스별 임의 비밀키와 포트를 기록하고, `gbc session reset`은 이 비밀키로 로컬 관리 엔드포인트(`POST /_gbc/sessions/reset`)를 호출해 라이브 SDK 에이전트를 즉시 종료·삭제합니다.

### 주의사항

고정 세션은 대화가 하나의 에이전트 맥락에 계속 쌓이므로, 오래 사용하면 응답이 느려지거나 이전 작업 맥락이 섞일 수 있습니다. 작업이 크게 바뀔 때는 `gbc session reset`으로 초기화하거나 `pinnedSessionTtlMs`를 짧게 조정하세요.

## Linux 사용자 서비스 (선택)

이 프로그램은 자동 실행을 등록하지 않습니다. Linux에서 로그인 시 자동으로 실행하려면 `systemd --user` 서비스를 직접 만들 수 있습니다.

1. `~/.config/gbc.env` 파일을 만들고 `GROK_BUILD_API_KEY=여기에_키`를 한 줄로 적은 뒤 `chmod 600 ~/.config/gbc.env`로 권한을 제한합니다.
2. `~/.config/systemd/user/gbc.service` 파일을 만듭니다. `command -v node`와 `command -v gbc`로 확인한 절대 경로로 `ExecStart`를 바꿉니다. 절대 경로인 `XDG_CONFIG_HOME`을 사용한다면 같은 값을 `[Service]`에 `Environment="XDG_CONFIG_HOME=/absolute/path"`로 지정합니다.

```ini
[Unit]
Description=grok-build-completions (gbc)
After=network.target

[Service]
Type=simple
EnvironmentFile=%h/.config/gbc.env
Environment="PATH=/usr/local/bin:/usr/bin:/bin"
ExecStart=/absolute/path/to/node /absolute/path/to/gbc start
Restart=on-failure

[Install]
WantedBy=default.target
```

3. 서비스를 활성화하고 상태를 확인합니다.

```bash
systemctl --user daemon-reload
systemctl --user enable --now gbc.service
systemctl --user status gbc.service
```

끄려면 `systemctl --user disable --now gbc.service`를 실행합니다.

## 개발

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm pack:check
pnpm pack:smoke   # tarball 글로벌 설치 후 gbc --help / --version
```

## 릴리스 (npm 자동 게시)

버전은 **`apps/cli/package.json`의 `version`** 만 올립니다. main에 머지되면 CI가 통과한 뒤 [`.github/workflows/publish-npm.yml`](.github/workflows/publish-npm.yml)이 실행되며, **해당 버전이 npm에 아직 없을 때만** 게시합니다. 버전을 올리지 않은 머지는 npm에 영향이 없습니다.

1. `apps/cli/package.json`에서 semver 버전을 올립니다 (현재 0.x)
2. PR 머지 → `main` push → **CI** (lint, typecheck, Windows·Linux 테스트, build, pack 검사) 성공
3. **Publish npm** 워크플로가 같은 커밋에 대해 pack 스모크(`pack:smoke`) 후 `npm-publish` 환경 승인을 거쳐 게시
4. 성공 시 `v<version>` 태그와 GitHub Release 생성

### 저장소 / npm 1회 설정 (소유자)

npm은 **아직 한 번도 게시되지 않은 패키지 이름에 Trusted Publisher를 미리 걸 수 없습니다.** 설정 화면은 패키지가 registry에 존재한 뒤에만 열리며, 첫 OIDC 게시도 패키지 레코드가 없으면 실패합니다 ([npm/cli#8544](https://github.com/npm/cli/issues/8544)). 따라서 **최초 1회는 로컬에서 수동 게시**한 다음 Trusted Publisher를 등록하고, **등록 후 2일 이내** 첫 CI OIDC 게시로 설정을 검증해야 합니다 (미검증 시 설정 만료).

권장 순서:

1. **Publish npm** 워크플로(`.github/workflows/publish-npm.yml`)가 **main에 머지**되어 있어야 합니다.
2. GitHub → **Settings → Environments** → **`npm-publish`** 생성, **Required reviewers** 지정. 시크릿/토큰은 넣지 않습니다.
3. 로컬 **Node 24** + `npm login`(2FA) 후 **첫 버전 수동 게시** (`--provenance` 없음):

   ```bash
   pnpm install --frozen-lockfile
   pnpm build
   cd apps/cli
   npm publish --access public
   ```

4. [npmjs.com](https://www.npmjs.com/) → **Packages → grok-build-completions → Settings → Trusted publishers → GitHub Actions**:
   - **Organization or user:** `dark1451`
   - **Repository:** `grok-build-completions`
   - **Workflow filename:** `publish-npm.yml`
   - **Environment name:** `npm-publish`
   - **Allowed actions:** `npm publish` 허용
5. **2일 이내** 버전이 npm에 아직 없는 main 커밋으로 **Publish npm**이 한 번 성공해야 설정이 검증됩니다.
6. (권장) **Settings → Publishing access**에서 토큰 게시 제한 ([Trusted publishing](https://docs.npmjs.com/trusted-publishers)).

이후: 버전 bump → main 머지 → CI 녹색 → **Publish npm** → `npm-publish` 승인 → OIDC 게시 + `v<version>` 태그·Release.

수동 재실행: Actions → **Publish npm** → **Run workflow**에서 **main** 브랜치를 선택합니다. main 이외의 브랜치에서는 실행되지 않으며, 해당 커밋에 성공한 CI가 필요합니다.

## 라이선스

MIT — [LICENSE](LICENSE)
