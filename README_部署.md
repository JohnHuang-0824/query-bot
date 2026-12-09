# 部署（fork 專用）

這份文件只存在於 fork，**不會進上游的 PR**。上游沒有也不需要我們的
部署方式。

架構上的「為什麼」在同層的 `../YGORuleData/架構決策.md`，這裡只講怎麼跑起來。
兩個 repo 是獨立的：那邊放決策紀錄與資料資產，這邊放程式碼。

---

## 一、先在自己的機器上跑

### 1. Discord Developer Portal

建立 Application，然後：

| 位置 | 做什麼 |
|---|---|
| Bot → Token | Reset 一次，複製下來填進 `.env` 的 `TOKEN` |
| Bot → **Public Bot** | ⚠️ **關掉。** 只有你能把它加進伺服器 |
| Bot → Privileged Gateway Intents | ⚠️ **一個都不要開**，見下 |
| General Information → Application ID | 填 `CLIENT_ID` |

⚠️ **不要申請 Message Content Intent。** 那是要送審的特權 intent，而
全部走 slash command 就天生不需要它。這是該守住的設計約束 —— 不要為了
「順便支援直接聊天」去開它。

邀請連結的 scopes 只要 `bot` + `applications.commands`。

### 2. 環境變數

```bash
cp .env.example .env
```

四個都要填。`GUILD_ID` 是**你自己的私人測試伺服器**，多個用逗號分開。

#### `/ask` 的模型設定（選填，預設用 Gemini）

`/ask` 每題先呼叫一次模型挑規則章節與卡名（第一段），再呼叫一次作答（第二段）。
供應者用環境變數切換，**換供應者等於換模型，要重跑評測用數字比較**：

| 變數 | 說明 |
|---|---|
| `LLM_PROVIDER` | `gemini`（預設）｜`claude`｜`ollama`（本機，只在開發用） |
| `LLM_PROVIDER_SELECT` / `LLM_PROVIDER_ANSWER` | 兩段分開指定，留空 = 跟 `LLM_PROVIDER` 一樣 |
| `GEMINI_API_KEY` | Gemini 免費層實測每天只有 20 次請求，也就是全服一天 10 題。本機上限預設不設，撞到 Google 的 429 才記下對方回報的上限 |
| `ANTHROPIC_API_KEY` | Claude 訂閱不含 API 額度，要另外在 console 儲值。第一段預設 Haiku、第二段預設 Sonnet。⚠️ 這條路徑還沒用真的金鑰測過 |
| `ASK_RELEVANCE_CHECK=1` | 多一次呼叫檢查引文是否直接涵蓋問題。拒答會變多。⚠️ 實測擋類推與誤殺有效答案兩者無法兼顧，**不建議開**（詳見 `.env.example`）。預設關閉 |
| `ASK_PER_USER_PER_DAY` | 每人每日提問上限，預設 3，0 = 不限制。模型逾時、配額用完這類失敗不算（每天最多退回同樣次數）；拒答算。每分鐘 3 次的限制連失敗一起算 |

Ollama（`OLLAMA_*`）只給本機開發跑評測用：實測 qwen3:8b 當第二段，引文驗證現在多半能過，
但推論仍會拼湊，不適合正式作答。細節與注意事項（`OLLAMA_NUM_CTX` 至少 32768）見 `.env.example`。

⚠️ Pi 的容器只會收到 `docker-compose.pi.yml` 的 `environment:` 裡列出的變數，
`.env` 填了但 compose 沒列就不會生效。Pi 上沒有 Ollama 的設定，這是刻意的。

### 3. 跑起來

```bash
corepack enable
pnpm install
node bot.js
```

第一次啟動會自己去上游的 Release 下載 `cards.cdb`，放進 `db/`。
那個目錄在 `.gitignore` 裡，不會進版控。

---

## 一之二、容器開發（本機不裝 Node）

`package.json` 要求 Node >= 26，而 `node:sqlite` 要 22.5 以上才有。與其在
開發機折騰版本，不如讓容器決定 —— 反正部署本來就走容器，兩邊用同一個
基底映像也少一類「我這邊好好的」。

```
docker compose -f docker-compose.dev.yml up --build     # 第一次
docker compose -f docker-compose.dev.yml up             # 之後
```

原始碼是 bind mount 進去的，改完**重啟容器**就生效，不用重新 build。
改了 `package.json` 才需要 `--build -V`（`-V` 是為了丟掉裝著舊依賴的
匿名 volume）。

### 開發迴圈

| 改了什麼 | 要做什麼 |
|---|---|
| 指令的**處理邏輯** | 重啟容器 |
| 指令的**定義**（名稱／描述／選項） | 重啟容器，再私訊 bot `deploy!` |
| `package.json` | `up --build -V` |

bot 的管理指令走**私訊**，而且只認 `.env` 裡的 `ADMIN`：

| 私訊 | 作用 |
|---|---|
| `deploy!` | 重新註冊 slash command |
| `r!` | 關掉 bot |

### ⚠️ 不要用 nodemon 或 --watch

這是這個專案跟一般 Node 開發最不一樣的地方。

**每次重啟 = 一次 Discord identify，而 identify 有每日上限。** 存檔就重啟
的習慣在別的專案是效率，在 Discord bot 上是把配額燒光 —— 而撞到上限的
症狀是 bot 連不上，看起來像 token 壞了，你會往完全錯誤的方向查。

手動重啟就好。一天幾十次沒問題，自動存檔觸發就不是。

---

## 二、在 Pi 上跑

`.env` 除了上面四個，還要加一行：

```
SSD_MOUNT=/mnt/ssd
```

理由跟 RestForFoodie 一樣：**PostgreSQL 的 WAL 對 microSD 是致命的寫入
放大**。我們這裡雖然只有一個 SQLite 檔、寫入量小得多，但既然 SSD 已經
掛著，沒有理由讓 `cards.cdb` 留在 SD 卡上。

⚠️ **掛載目錄的擁有者要先改成 uid 1000，否則一定起不來。**

```bash
mkdir -p ${SSD_MOUNT}/ygo/db
sudo chown -R 1000:1000 ${SSD_MOUNT}/ygo/db
```

Dockerfile 裡雖然有 `chown -R node:node /app/db`，但**那是 build 時做的**。
執行時 bind mount 會把主機目錄蓋上去，容器內看到的是主機的擁有者。
`mkdir` 出來的目錄通常屬於 root，而容器以 `node`（uid 1000）執行 ——
於是 SQLite 建不出檔案、行程崩潰、`restart: unless-stopped` 讓它無限重來。

症狀是**容器一直重啟、`exec` 進不去**，日誌裡是
`EACCES: permission denied, open '/app/db/pre.cdb'`。

```bash
docker compose --env-file .env -f docker-compose.pi.yml up -d --build
docker compose -f docker-compose.pi.yml logs -f
```

⚠️ **不要寫「每次 deploy 都 restart」的腳本。** gateway 重啟要重新
identify，而 Discord 對 identify 有每日上限。只在程式碼真的變了的時候
才重建。

---

## 三、⚠️ 拿到 salix5 回覆之前的界線

`salix5/cdb#1` 還在等回覆。**界線不是「不能碰資料」，是「不能對外提供
服務」** —— 跑一個未修改的 fork，就是任何 query-bot 使用者都在做的事。

| 可以 | 不可以 |
|---|---|
| 本機跑、Pi 上跑 | 把 bot 邀請到別人的伺服器 |
| 自己的私人測試伺服器 | 分享邀請連結 |
| 下載 `cards.cdb`、開發 `/ruling` | 在哪裡宣傳或列出它 |
| 開發裁定抓取器（那是 Konami 的資料，已查證） | Public Bot 開著 |

### `experimental` 是上游內建的隔離機制

`deploy-commands.js` 的規則是：

| 指令標記 | 註冊到哪 |
|---|---|
| （無） | **全域** —— 所有加了這個 bot 的伺服器 |
| `experimental: true` | **只有 `GUILD_ID`** 列出的伺服器 |

所以 `commands/ruling.js` 在開發期間一律掛 `experimental: true`。
它從結構上就不會外流，而之後要公開只是拿掉一行。

### 再加一個自己的伺服器

1. 邀請 bot 進去（scopes `bot` + `applications.commands`；Public Bot 維持
   關閉，只有你能加）。
2. `.env` 的 `GUILD_ID` 用逗號接上新的 ID，再 `up -d --build`。
3. 私訊 bot `deploy!`。

順序不能反：bot 還沒進那個伺服器就註冊會失敗（Missing Access）。從清單
拿掉某個 ID，那邊已經註冊的指令不會跟著消失。`/ask` 的每人每日次數和模型
額度是各伺服器共用的。

---

## 四、加新指令不需要改任何既有檔案

`bot.js` 用 `readdirSync` 掃 `commands/` 下的每個 `.js` 並動態 import。
所以：

```
commands/ruling.js     ← 新增
ygo-ruling.mjs         ← 新增
（裁定與別名的 SQLite 檔，獨立於 cards.cdb）
```

**零個既有檔案被修改。** 這正是 `../YGORuleData/架構決策.md` 第六節那四條 fork 規矩
想要的結果 —— diff 保持純新增，之後要向上游提 PR 時拿得出能 review
的東西。

⚠️ **但部署設定是例外**：`Dockerfile`、`docker-compose.pi.yml`、這份
文件都是我們自己的，**永遠不會進上游的 PR**。所以把它們跟 `/ruling`
的功能開發**分成不同的 commit**，之後挑 commit 就很輕鬆。

---

## 四之二、⚠️ 別名表要定期匯出

`db/ruling.db` 在 `.gitignore` 裡（裡面有快取的官方裁定，不能進版控），
而且只存在於那台機器的 SSD 上。**碟掛了，社群累積的俗稱就全沒了。**

別名表是架構決策第一節說的「唯一會隨時間增值的資產」，所以要定期撈回
可進版控的格式：

```bash
docker compose -f docker-compose.pi.yml exec -T bot node scripts/export-aliases.mjs > alias-seed.json
git add alias-seed.json && git commit -m "更新別名表"
```

⚠️ 只匯出俗稱，**不匯出快取的裁定** —— 那是別人的內容，我們承諾過不
轉散布。

核准幾筆新俗稱之後就跑一次。這是唯一會後悔沒做的維運工作。

---

## 四之三、⚠️ 卡表更新：每天重啟一次

**卡表只在啟動時下載**（`ygo-query.mjs` 的 `reload_db()`，上游標注
`//workaround`）。整個專案沒有任何排程 —— 不重啟就永遠停在部署那天的卡表，
而老手問的正是新卡。

### 為什麼不用「程式內定期重載」

`reload_db()` 有匯出，但它只更新 SQLite 檔與內部 statement。
autocomplete 與別名索引實際用的 `choice_table` 是 `refresh_choice_table()`
建的，**而那支沒有匯出**。只重載一半會造成不一致：卡表有新卡、名稱索引
沒有 —— 查得到 id 卻查不到名字，比不更新更糟。

要匯出它就得改 `common_all.js`，違反 fork 規矩 2。所以走重啟。

### 設定

```bash
crontab -e
```

```cron
# 每天 05:10 重啟 bot，順便更新卡表
10 5 * * * cd /home/<使用者>/query-bot && /usr/bin/docker compose -f docker-compose.pi.yml restart bot >> /tmp/ygo-restart.log 2>&1
```

⚠️ **這跟「部署腳本不要每次都 restart」不衝突。** Discord 的 identify
每日上限是千次等級，一天一次毫無影響；要避免的是「每次改程式碼就重啟」
那種頻率。

重啟會重新下載卡表、重建 `choice_table` 與別名索引。⚠️ 規則語料、裁定快取、
別名表都在 SQLite 裡，**不會因為重啟而遺失**。

### `data/` 過期：新卡整張查不到

重啟只更新卡表，**不會更新 `data/`**（官方編號、卡名表、禁限卡表）和
`pack/`，那些是倉庫裡的檔案。上游幾天改一次；沒同步的話，新發售的卡沒有
官方編號，`/card`、`/ask` 都查不到。啟動日誌出現這行就是該同步了：

```
[資料] N 張卡沒有官方編號、查不到（…）。data/ 可能過期了
```

在開發機上做（只取資料檔，不合併上游的程式）：

```bash
git fetch upstream
git restore --source=upstream/master --worktree -- data pack
docker compose -f docker-compose.dev.yml run --rm --no-deps -T bot node --test test/
```

commit、push 之後，Pi 上 `git pull` 再 `up -d --build` —— `data/` 是打包在
映像裡的，**只 restart 不會生效**。

GitHub Actions 每週一早上會檢查一次（「data 過期檢查」），紅燈就照上面做。
它只抓查不到的卡，禁限卡表更新不會讓它變紅。要手動檢查：

```bash
docker compose -f docker-compose.dev.yml run --rm --no-deps -T bot node scripts/check-data.mjs
```

### 規則語料要自己記得更新

`import-rules.mjs` 是手動的。OCG Rule 的維護者每週都在加 FAQ 引用，所以
大約每月跑一次：

```bash
docker compose -f docker-compose.pi.yml exec -T bot node scripts/import-rules.mjs
```

解析結果是 0 節，或節數、字數比現有的少兩成以上時，匯入會中止並保留原本
的語料（來源多半改版了）。確認過沒問題再加 `--force`。

（這支沒有排程是因為它只是一次 GitHub tarball 下載，不像 Konami 那邊有
使用條款的量的限制 —— 想排程也可以，只是沒必要。）

---

## 五、跟上游同步

只要新的卡片資料的話**不用合併**，照四之三的「`data/` 過期」只取資料檔。
以下是要拿上游程式修正時的做法。

⚠️ **直接 `git merge` 完 bot 起不來，而 git 只會提醒你一個衝突。** 上游把
`.mjs` 改名成 `.js`、`bot.js` 改成 `index.js`，我們自己新增的檔案還匯入舊
檔名；那些檔案上游沒碰過，git 不會報任何東西。

在分支上做，改完、測過才併回 `master`：

```bash
git fetch upstream
git switch -c merge-upstream
git merge upstream/master      # 上游的預設分支是 master，不是 main
```

2026-11-26 用 `upstream/master`（`71d2ffc`）試合併，需要改的地方：

| 檔案 | 改什麼 |
|---|---|
| `package.json` | 唯一的衝突。取上游版本，補回 `"scripts": { "test": "node --test test/" }` |
| `ygo-alias.mjs`、`ygo-answer.mjs`、`ygo-datacheck.mjs`、`ygo-ruling.mjs`、`commands/ask.js`、`commands/ruling.js`、`eval/run.mjs`、`scripts/check-data.mjs`、`test/ask.test.mjs` | 匯入路徑：`ygo-query`、`ygo-constant`、`ygo-utility` 的 `.mjs` 改 `.js`，`common_all.js` 改 `autocomplete.js` |
| `Dockerfile` | `CMD` 的 `bot.js` 改 `index.js` |
| `Dockerfile`、`.github/workflows/ci.yml` | 上游改用 pnpm 11，並多了 `pnpm-workspace.yaml`（安裝前要一起複製進映像）。現在釘的 `pnpm@9` 預期裝不起來 |
| 這份文件 | 提到 `bot.js`、`common_all.js`、`reload_db()` 的段落 |

那次試合併改完匯入路徑後，指令全部載入成功、132 個測試全過。**沒驗過的：**
用新的 pnpm 建映像、上游升級的 discord.js、實際連上 Discord。

⚠️ 他更新很勤（`cdb` 與 `query-bot` 都是幾天一次）。**放生幾個月就會
變成無法合併的分岔，那等於自己把提 PR 那條路關掉。**
