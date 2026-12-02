# Seedance Seoul Cinema Lab — 체험 부스 웹 서비스

Seedance Seoul Cinema Lab 체험 부스를 위한 모바일 우선 체험 사이트입니다.

**QR 진입 → 전화번호 입력 → 장르 선택 → 육하원칙 키워드 뽑기 → Seed 스토리·프롬프트 → Seedream 포스터(9:16) → Seedance 트레일러(비동기) → 카카오톡 결과 알림 / 재접속 조회 / 공유**

- 외부 패키지는 하나: 포스터에 제목·크레딧을 그려 넣는 `@napi-rs/canvas` (`npm install`). 나머지는 Node.js 22.13+ 내장 `node:sqlite`, `fetch`만 사용. 패키지가 없어도 서버는 뜨고, 그때는 글자가 없는 원본 포스터가 쓰입니다
- `ARK_API_KEY`가 없으면 **데모(MOCK) 모드**로 전체 흐름이 그대로 돌아갑니다 (ffmpeg가 있으면 데모 포스터/영상도 실제 파일로 생성)

---

## 1. 빠른 시작

```bash
npm install               # 포스터 글자 합성용 캔버스 라이브러리
cp .env.example .env      # 필요 시 값 채우기 (비워두면 데모 모드)
npm start                 # http://localhost:3000
```

| 주소 | 용도 |
|---|---|
| `/` | 체험 사이트 (QR 코드가 가리킬 주소) |
| `/?booth=1` | 부스 태블릿 모드 — 완료 화면에서 "다음 관람객", 2분 무조작 시 자동 초기화 (`?booth=0`으로 해제) |
| `/r/<token>` | 결과 페이지 (카카오톡 링크 / 공유 링크, 기본 14일 유효) |
| `/admin` | 운영자 대시보드 — `.env`의 `ADMIN_TOKEN` (비워 두면 `data/.admin-token` 파일에 자동 생성). 토큰은 로그에 출력되지 않습니다 |
| `/screen/poster` | 부스 왼쪽 세로 스크린 ① 포스터 (9:16 전체 화면으로 한 장씩 + 새 작품 WORLD PREMIERE 소개 + QR 안내) |
| `/screen/trailer` | 부스 오른쪽 세로 스크린 ② 예고편 (커튼 · 예고편 안내 카드 · 9:16 트레일러 · 엔드 카드) |

## 2. 실제 API 연결 (LIVE 모드)

`.env`에 BytePlus ModelArk 키를 넣으면 LIVE 모드로 전환됩니다.

```
ARK_API_KEY=xxxxxxxx
ARK_BASE_URL=https://ark.ap-southeast.bytepluses.com/api/v3
SEED_LLM_MODEL=seed-1-6-250615          # 제목·로그라인·프롬프트 작성 (실패 시 템플릿으로 자동 대체)
SEEDREAM_MODEL=seedream-4-0-250828      # 포스터
SEEDANCE_MODEL=seedance-1-0-pro-250528  # 트레일러 (image-to-video)
```

> 모델 ID·해상도·길이는 모두 환경변수로 뺐습니다. 계정에서 활성화된 모델 ID(또는 Endpoint ID)로 바꿔 쓰세요.
> - Seedream이 `seed` 파라미터를 거부하면 `SEEDREAM_SEND_SEED=0`
> - 트레일러 길이는 PRD의 "8초 내외"에 맞춰 모델이 지원하는 값으로 (`SEEDANCE_DURATION`, 기본 10)

| 연동 | 호출 | 구현 위치 |
|---|---|---|
| Seed LLM | `POST /chat/completions` (JSON 출력) | `server/providers/ark.js` `chatJSON` |
| Seedream | `POST /images/generations` (`size` 9:16 · 1080x1920, `response_format=b64_json`, `seed`) | `generateImage` |
| Seedance | `POST /contents/generations/tasks` (9:16 포스터 원본 이미지 + 프롬프트 → 영상도 9:16) → `GET /contents/generations/tasks/{id}` 폴링 | `submitVideo` / `getVideoTask` |
| 카카오톡 | 알림톡 대행사/사내 발송 서버로 webhook POST | `server/providers/kakao.js` |

생성된 이미지/영상은 provider URL이 만료되기 전에 서버 `data/media/`로 내려받아 같은 출처로 서빙합니다 (재접속·카톡 링크·다운로드가 계속 동작하도록).

## 3. 카카오톡 결과 전달

PRD 4.6 메모처럼 알림톡은 **채널 개설 + 템플릿 심사 + 발신 프로필**이 먼저 필요합니다. 그래서 발송 자체는 어댑터로 분리했습니다.

- `KAKAO_PROVIDER=off` (기본): 알림톡을 보내지 않습니다. 대신 트레일러 대기·결과 화면의 **"카카오톡 ‘나와의 채팅’에 저장"** 버튼으로 관람객이 직접 결과 링크를 자기 카카오톡에 저장합니다 (휴대폰 공유 시트, `KAKAO_JS_KEY` 가 있으면 카카오 SDK). 휴대폰 번호는 결과 재조회용으로만 쓰입니다.
- `KAKAO_PROVIDER=mock`: 실제 발송 없이 `/admin` 의 "카카오톡 발송 기록"에 메시지 전문과 링크가 남습니다.
- `KAKAO_PROVIDER=webhook`: 트레일러가 완성되면 `KAKAO_WEBHOOK_URL`로 아래 JSON을 POST 합니다. 대행사(NHN Cloud, Solapi 등) API 형식에 맞춰 얇은 중계만 붙이면 됩니다.

```json
{
  "to": "01012345678",
  "template_code": "SCL_TRAILER_READY",
  "variables": { "director": "홍길동", "title": "편지의 이름", "link": "https://.../r/abc" },
  "text": "[Seedance Cinema Lab]\n홍길동 감독님의 영화 <편지의 이름> 트레일러가 완성되었습니다! ...",
  "buttons": [{ "type": "WL", "name": "내 영화 보러가기", "url_mobile": "https://.../r/abc", "url_pc": "https://.../r/abc" }]
}
```

- 미연동 구간 대체 수단(PRD 3단계-3): 결과 화면의 **결과 요약 복사**, **결과 링크 복사**, Web Share(모바일에서 카카오톡 선택 가능)
- `KAKAO_JS_KEY`를 넣으면 결과 화면에 **카카오톡으로 공유하기**(Kakao SDK) 버튼이 추가됩니다.

## 3-1. 현장 대형 스크린

- 포스터 · 트레일러는 완성되면 **자동으로** 부스 스크린에 걸립니다 (관람객이 고르지 않음). 포스터는 휴대폰이 제목을 얹은 버전을 올리는 순간 걸리고, 그 업로드가 20초 안에 오지 않으면 원본 포스터로 걸립니다. 휴대폰에는 상태(곧 자동으로 걸려요 / 상영 중)만 보여요
- 대형 스크린 PC에서 `/screen/poster`, `/screen/trailer` 를 열고 화면 클릭(또는 F 키) → 전체 화면. 두 화면 모두 세로 9:16 기준(가로 모니터에서는 가운데 세로로 표시), QR 안내 화살표는 `?qr=left|right` 로 바꿀 수 있어요. 6초마다 새 제출을 가져오고, 새 작품이 먼저 소개/상영됩니다
- 노출 관리: `/admin` 의 "대형 스크린"에서 작품별 숨기기/다시 상영 (숨기면 상영 중이던 것도 즉시 내려감)
- `SCREEN_AUTO_APPROVE=0` 이면 운영자가 승인해야 상영, `SCREEN_KEY=xxx` 를 지정하면 스크린 주소에 `?key=xxx` 필요
- 포스터를 다시 만들거나 영상을 다시 생성하면 이전 것은 내려가고, 새로 완성된 것이 자동으로 다시 걸립니다
- **사전 등록 명단**: `/admin` 의 "사전 등록 명단"에서 번호를 붙여넣기/CSV·TXT 파일로 올리고 "명단 제한"을 켜면, 명단에 있는 번호만 입장·생성할 수 있어요 (번호 원문은 저장하지 않고 해시와 가린 번호만 저장). 엑셀에서 앞자리 0이 빠진 번호, +82 형식도 인식합니다
- **1인 체험 횟수**: 번호당 2회 (`PHONE_MAX_FLOWS`). 포스터를 만든 체험 1회 = 1회로 세고, 같은 체험 안에서 다시 만들기·실패는 세지 않아요. 명단 제한을 꺼도 적용되고, `/admin` 에서 번호별로 +1회를 줄 수 있어요
- **테스트 번호** `TEST_PHONES` (기본값 없음 — 서버 `.env`에 직접 지정): 명단·체험 횟수·체험당 한도 없이 생성할 수 있고, 하루 한도는 번호당 `TEST_PHONE_DAILY`(50)가 따로 적용돼요. 이 저장소는 공개이므로 번호를 문서나 코드에 적지 말고, 실제 번호처럼 보이는 추측하기 어려운 번호를 쓰세요. 비워 두면 테스트 번호가 없습니다
- **사이트 전체 한도**: 하루(서울 시간) 트레일러 `SITE_DAILY_VIDEOS`(1000)편 — 모든 번호 합산, 실패 제외. 넘으면 자정까지 새 트레일러 요청이 거절되고 `/admin` 상단에 표시돼요 (0 = 제한 없음)
- 개인정보는 체험 결과 재조회용으로만 받고, 마케팅 수신 동의는 받지 않아요
- 휴대폰 번호당 하루(서울 시간) 한도: 트레일러 3편, 포스터 10장, 시나리오 30회 (`PHONE_DAILY_*`). "처음부터 다시"로 새로 시작해도 합산되고, 실패한 생성은 세지 않습니다
- 한 관람객은 한 번에 하나만 생성합니다. 포스터·트레일러를 만드는 중에 같은 버튼을 다시 누르면 진행 중인 작업을 그대로 보여 주고, 장르·시나리오·포스터 재생성 등 다른 요청은 `409 BUSY` 로 막혀 대기 화면으로 돌아갑니다 (뒤로 가기도 대기 화면으로)

## 4. 동시 접속·네트워크 대응 (PRD 2장, 7장)

- **생성 큐**: DB 기반 디스패처. 포스터 동시 생성 `POSTER_CONCURRENCY`(기본 6), Seedance 동시 작업 `VIDEO_MAX_INFLIGHT`(기본 10). 대기 순번을 화면에 표시
- **재시도**: 조회(영상 작업 폴링)는 429/5xx·네트워크 오류 시 지수 백오프로 자동 재시도. 포스터 생성·영상 제출은 과금되는 요청이라 429/500/503 또는 연결 자체가 안 된 경우에만 재시도하고, 타임아웃·연결 끊김은 바로 실패 처리합니다 (관람객이 다시 시도, 실패는 횟수에 포함 안 됨). 클라이언트도 네트워크 오류 시 자동 재시도 + 상단 "연결 불안정" 배너
- **자리 이탈 허용**: 영상 작업은 서버가 task id로 폴링 → 완료 시 카카오톡 발송. 서버가 재시작돼도 대기 중 작업과 폴링 중인 영상은 이어서 처리 (생성 중이던 포스터는 다시 생성, 제출 도중이던 영상은 중복 제출을 피하려고 실패 처리)
- **멈춘 영상 작업 정리**: 제출 후 `VIDEO_TASK_TIMEOUT_SEC`(900초)가 지나도 끝나지 않거나, 조회가 3번 연속 4xx(작업 없음 등)로 거절되면 실패 처리하고 `VIDEO_MAX_INFLIGHT` 자리를 비웁니다
- **재접속**: 같은 브라우저는 쿠키로 진행 단계 자동 복원. 다른 기기는 "내 결과 다시 보기"(전화번호 + 감독 이름)
- **비용 제한**: 세션당 포스터 `POSTER_MAX_PER_SESSION`(3), 영상 `VIDEO_MAX_PER_SESSION`(2). 실패한 생성은 횟수에 포함하지 않음

## 5. 개인정보·안전 (PRD 7장)

- 전화번호는 AES-256-GCM 암호화 저장 + 조회용 HMAC 해시만 보관, 화면/대시보드에는 마스킹(`010-****-5678`)
- 필수 동의(수집·이용) / 선택 동의(마케팅) 분리, 동의 시각 저장
- `RETENTION_DAYS`(30) 지난 세션의 전화번호 자동 파기(서비스가 실행 중일 때만 동작), 결과 링크는 `RESULT_TTL_DAYS`(14) 후 만료. 서비스를 멈춘 뒤에는 `deploy/purge-phones.mjs` 로 직접 지웁니다 (아래 7장)
- 전화번호는 문자 인증을 하지 않습니다(감수한 위험): 명단에 있는 남의 번호를 입력하면 그 번호의 횟수를 쓸 수 있어요. 대신 시나리오를 만들기 시작한 세션은 번호를 바꿀 수 없고(`PHONE_LOCKED`), 다른 번호는 새 세션으로만 시작됩니다
- 결과 링크는 추측 불가능한 토큰, 미디어 파일명도 랜덤
- 키워드는 운영자 정의 풀에서만 선택(자유 입력 없음), 감독 이름은 금칙어 필터(`config/content.json` 의 `bannedWords`) + 길이 제한. 모델 안전 정책 위반 시 사용자 친화 메시지 + 재시도
- 운영 시 반드시 `APP_SECRET`, `ADMIN_TOKEN` 고정값 지정 (비우면 `data/`에 자동 생성)

## 6. 콘텐츠 관리 (F-11)

장르 8종, 육하원칙 6 카테고리 × 10 키워드, 안내 문구는 `config/content.json` 에 있습니다. `/admin` 하단 편집기에서 바로 수정·저장할 수 있고(유효성 검사 + `.bak` 백업), 서버 재시작 없이 반영됩니다.

- 장르: 포스터 스타일(`style`), 트레일러 카메라 워크(`motion`), 제목 패턴(`titles`, `{n}` 자리에 키워드 명사), 태그라인
- 키워드: 화면용 한국어(`ko`) + 프롬프트용 영어(`en`), "무엇을" 키워드는 제목용 명사(`n`) 필수

## 7. 이벤트 로깅 (F-10)

단계별 이벤트(`session_start` → `phone_ok` → `genre_selected` → `story_requested` → `story_built` → `poster_requested/done` → `video_requested/done` → `kakao_sent` → `result_viewed`)와 저장·공유·복사 행동을 `events` 테이블에 기록합니다. `/admin` 에서 퍼널, 평균 생성 시간, 실패 내역, 최근 체험 목록(리드), 카카오톡 발송 기록을 볼 수 있습니다.

### 번호별 참여 기록 (리워드 지급용)

방문자 화면에는 보이지 않는 서버 쪽 기록입니다. 번호마다 Seed(시나리오)·Seedream(포스터)·Seedance(트레일러)를 요청했는지, 트레일러가 실제로 완성됐는지를 CSV로 뽑습니다. DB는 읽기 전용으로 열고, 실행 중인 서비스는 건드리지 않습니다.

```bash
# 서버에서 (root). 번호는 가려서(010-****-1234) 화면에 출력
node deploy/phone-report.mjs film=/opt/seedance-cinema-lab ad=/opt/seedance-commerce-lab
# 실제 번호는 파일로만 (권한 600)
node deploy/phone-report.mjs film=/opt/seedance-cinema-lab ad=/opt/seedance-commerce-lab --full --out /root/rewards.csv
```

- `video_ok` = 트레일러가 한 편 이상 완성됨. `*_requested` = 해당 단계를 한 번 이상 요청함. 영화·광고 두 앱은 번호 기준으로 합쳐집니다
- `--since 2026-11-26` 을 붙이면 그날 00:00(서울 시간) 이후의 기록만 셉니다. 행사 전 테스트 기록을 빼는 용도입니다
- 번호는 세션 시작 후 `RETENTION_DAYS`(30일)가 지나면 지워지므로 그 전에 뽑아야 합니다. 뽑은 파일에는 실제 번호가 들어 있으니 지급이 끝나면 삭제하세요

번호 파기: `node deploy/purge-phones.mjs film=/opt/seedance-cinema-lab ad=/opt/seedance-commerce-lab` 는 지워질 건수만 보여 주고, `--yes` 를 붙여야 실제로 지웁니다 (되돌릴 수 없음). 세션의 암호화된 번호·해시·가린 번호를 지우고 파일에서도 흔적을 덮어씁니다. `--days 30`(30일 지난 세션만), `--allowlist`(사전 등록 명단도 비우고 명단 제한 끔), `--backups /var/backups/seedance`(백업 사본도 삭제). 서비스가 멈춰 있어도 동작하므로, 리워드 지급용 CSV를 먼저 뽑은 뒤 실행하세요.

DB 백업: `node deploy/backup-db.mjs film=/opt/seedance-cinema-lab ad=/opt/seedance-commerce-lab` 가 실행 중에도 안전한 스냅샷을 `/var/backups/seedance/` 에 만들고(권한 600) 7일 지난 것은 지웁니다. 서버에서는 `/etc/cron.d/seedance-backup` 으로 15분마다 돌립니다. 복구: 서비스를 멈추고 백업 파일을 `data/app.db` 로 복사, `app.db-wal`·`app.db-shm` 삭제 후 다시 시작.

## 8. 구조

```
server/
  index.js            HTTP 서버 · API 라우트 · 정적/미디어(Range 지원) 서빙
  config.js           .env 로딩, 설정값
  db.js               SQLite 스키마 (sessions / events / kakao_outbox)
  jobs.js             포스터·영상 생성 큐, Seedance 폴링, 보관기간 정리
  story.js            Seed LLM 스토리 + 템플릿 폴백, 이미지·영상 프롬프트 조립
  privacy.js          전화번호 정규화·암호화·해시
  content.js          content.json 로딩/검증
  providers/ark.js    Seed · Seedream · Seedance 어댑터 (+ 데모 모드)
  providers/kakao.js  카카오톡 알림 어댑터 (mock / webhook)
public/
  index.html, styles.css, app.js   체험 SPA (포스터 텍스트 오버레이는 canvas로 합성)
  admin.html                       운영자 대시보드
config/content.json   장르 · 키워드 풀 · 안내 문구
data/                 app.db, media/ (런타임 생성, git 제외)
test/                 npm test (node:test) — 가짜 ModelArk 서버와 임시 폴더의 DB로 실행, 실제 API 호출 없음
```

테스트: `npm test` (외부 패키지 없음, 약 30초). 서버를 임시 폴더(`DATA_DIR`)와 임의 포트로 띄워 검사하므로 `data/` 는 건드리지 않습니다.

### API 요약

| Method | Path | 설명 |
|---|---|---|
| GET | `/api/bootstrap` | 콘텐츠, 모드, 현재 세션 |
| POST | `/api/session` | 새 체험 세션 (`keepPhone`: 재체험 시 번호 유지) |
| POST | `/api/session/phone` | 번호 검증·암호화·동의 저장 (시나리오를 시작한 세션에서 다른 번호로 바꾸면 `409 PHONE_LOCKED`) |
| POST | `/api/session/genre` | 장르 저장 |
| POST | `/api/story` | 키워드 + 감독 이름 → SEED NO. 발급, 스토리·프롬프트 생성 |
| POST | `/api/poster` | 포스터 생성 큐 등록 |
| POST | `/api/poster/final` | 텍스트 합성된 최종 포스터 업로드 (결과 링크·OG 이미지용) |
| POST | `/api/video` | 트레일러 생성 큐 등록 |
| GET | `/api/session` | 진행 상태 폴링 |
| GET | `/api/result/:token` | 결과 페이지 데이터 |
| POST | `/api/lookup` | 번호 + 감독 이름으로 결과 조회 |
| POST | `/api/event` | 클라이언트 이벤트 로깅 |
| POST | `/api/screen/submit` | (예전 수동 제출용, 지금은 자동 상영) 포스터/트레일러 대형 스크린 제출 (`kind`, 쿠키 또는 `token`) |
| GET | `/api/screen/feed?kind=poster\|trailer` | 대형 스크린용 상영 목록 |

## 9. 행사 운영 체크리스트

1. HTTPS 도메인으로 배포하고 `PUBLIC_BASE_URL` 지정 → 이 주소로 QR 코드 제작 (카카오톡 링크·OG 미리보기도 이 주소 사용)
2. 단일 프로세스 + `data/` 디렉터리 영속 볼륨. 리버스 프록시(nginx 등) 뒤에 둘 경우 `X-Forwarded-For` 전달 (같은 서버의 프록시가 보낸 값만 신뢰합니다. 이때 `.env`에 `HOST=127.0.0.1` 권장), 업로드 본문 8MB 이상 허용
3. 행사 전 `ARK_API_KEY`로 모델 ID/쿼터 확인 → `/admin`에서 평균 생성 시간 확인 후 `POSTER_CONCURRENCY`, `VIDEO_MAX_INFLIGHT`를 계정 Rate limit에 맞게 조정
4. 카카오 알림톡 채널·템플릿 심사 완료 후 `KAKAO_PROVIDER=webhook`
5. 부스 태블릿은 `/?booth=1` 로 한 번 접속해 두기
   - 행사 전 `.env` 점검: `ADMIN_TOKEN` 새 값으로 교체, `TEST_PHONES` 에 공개되지 않은 테스트 번호 지정(기본값 없음), `SITE_DAILY_VIDEOS` 가 예상 인원에 맞는지 확인
6. 대형 스크린 PC 2대에서 `/screen/poster`, `/screen/trailer` 전체 화면 (절전 모드 해제)

## 부스 입구: QR 하나 → FILM / ADS 선택 (landing/)

부스 입구의 QR은 도메인 루트(`https://도메인/`) 하나만 씁니다. 루트에는 `landing/index.html` 선택 화면이 뜨고, 방문자가 **FILM**(`/film/`) 또는 **ADS**(`/ad/`)를 고릅니다.

- 영화 앱: `.env`에 `BASE_PATH=/film` → `/film/`, 스크린 `/film/poster` · `/film/trailer`, 관리 `/film/admin`
- 광고 앱: `commerce-ad-lab` 브랜치를 별도 서비스(포트 3001, `BASE_PATH=/ad`)로 실행
- Caddy 라우팅은 `bash deploy/routes.sh <도메인>` 로 씁니다 (`deploy/setup.sh`도 이 스크립트를 호출). 루트는 선택 화면, `/film`·`/ad`는 각 앱, 그 밖의 예전 영화 주소(공유된 `/r/…` 결과 링크, `/screen/…`, `/admin`)는 `/film/…`으로 리다이렉트되어 계속 열립니다
- 광고 쪽 `deploy/setup-ad.sh`를 다시 실행하면 Caddy 설정을 덮어쓰므로, 그 뒤에 `deploy/routes.sh`를 한 번 더 실행하세요

## 한 도메인에 다른 데모와 함께 올리기 (BASE_PATH)

`.env`에 `BASE_PATH=/cinema`를 넣으면 앱 전체가 그 경로 아래에서 동작합니다 (`PUBLIC_BASE_URL`은 경로 없이 도메인까지만).

| 주소 | 화면 |
|---|---|
| `https://도메인/cinema/` | 관객 사이트 (QR) |
| `https://도메인/cinema/poster` | 포스터 스크린 (`/cinema/screen/poster`도 동일) |
| `https://도메인/cinema/trailer` | 예고편 스크린 (`/cinema/screen/trailer`도 동일) |

비워 두면 지금처럼 도메인 루트에서 동작합니다. 프록시는 경로를 떼지 않고 그대로 넘겨야 합니다 (Caddy `handle`).
