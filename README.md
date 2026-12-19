# 🧠 Awesome Context Engineering (ACE)

> **ACE** là một semantic retrieval engine thế hệ mới được thiết kế đặc biệt cho AI Code Assistants. Kết hợp Vector Search và AST-based Lexical Search, ACE xây dựng context packages chính xác cao, tối ưu token để tăng cường quy trình phát triển AI.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-20%E2%80%9324-brightgreen)](https://nodejs.org/)
[![pnpm](https://img.shields.io/badge/pnpm-workspace-orange)](https://pnpm.io/)

---

## 📖 Mục lục
- [🚀 Bắt đầu nhanh](#-bắt-đầu-nhanh)
- [☁️ Triển khai Vercel + Supabase & Web Dashboard](#️-triển-khai-vercel--supabase--web-dashboard)
- [✨ Tính năng chính](#-tính-năng-chính)
- [🛠️ Lệnh CLI](#️-lệnh-cli)
- [🔌 Tích hợp Model Context Protocol (MCP)](#-tích-hợp-model-context-protocol-mcp)
- [🏗️ Kiến trúc Pipeline](#️-kiến-trúc-pipeline)
- [🔧 Cấu hình & Biến môi trường](#-cấu-hình--biến-môi-trường)
- [🧪 Development & Testing](#-development--testing)
- [📄 License](#-license)

---

## 🚀 Bắt đầu nhanh

> ⚡ **Cấu hình sẵn trong vài phút cho từng IDE/Agent**: Xem ngay [**`docs/QUICKSTART_CLIENTS.md`**](docs/QUICKSTART_CLIENTS.md) để lấy cấu hình **Local (`stdio`)** và **Cloud (`HTTP + Bearer + BYOK`)** đã kiểm thử cho **Claude Code**, **OpenAI Codex**, **Cursor** và **Windsurf**, hoặc chạy trực tiếp `ace mcp-config <client> --write`.

### 1. Clone & Cài đặt
```bash
git clone https://github.com/ndnhatvien/Awesome-Context-Engineering.git
cd Awesome-Context-Engineering
pnpm install
```

### 2. Build dự án
```bash
pnpm build
```

### 3. Link CLI (optional - để sử dụng global)
```bash
pnpm link --global
```

### 4. Khởi tạo cấu hình
```bash
ace init
```
Tạo file cấu hình tại `~/.ace/.env`. (Hỗ trợ cả cloud API, self-hosted GPU MLX/llama.cpp không cần API key trên loopback, và local CPU ONNX qua `ace model list` / `ace model install` / `ace model use`).

### 5. Cấu hình API Keys
Mở `~/.ace/.env` và thêm API keys:
```env
EMBEDDINGS_API_KEYS=your-embedding-key-1,your-embedding-key-2
RERANK_API_KEYS=your-reranker-key
ACE_PROFILE=balanced  # quality | balanced | performance
LOG_LEVEL=info        # debug | info | warn | error
```

### 6. Index codebase
```bash
ace index .
# hoặc force rebuild
ace index . -f
```

### 7. Khởi động MCP Server
```bash
# Stdio mode (cho Claude Desktop)
ace mcp

# HTTP mode (cho web clients, mặc định port 3000)
ace mcp-http --port 3000
```

---

## ☁️ Triển khai Vercel + Supabase & Web Dashboard

ACE hỗ trợ kiến trúc **Cloud Serverless** hoàn chỉnh trên **Vercel** kết hợp **Supabase PostgreSQL (`pgvector`)**, đi kèm **Giao diện Web Dashboard trực quan** và **Playground** ngay trên trình duyệt.

### 🌟 Điểm nổi bật trên Cloud
- **Interactive Web Dashboard & Playground**: Truy cập trực tiếp URL Vercel trên trình duyệt (`https://your-ace.vercel.app`) để thử nghiệm tìm kiếm ngữ nghĩa theo 3 mode (`overview`, `skeleton`, `raw`), xem token savings và độ liên quan.
- **BYOK (Bring Your Own Key) Settings**: Nhập API Keys và Models trực tiếp từ trình duyệt hoặc truyền qua headers (`x-embeddings-api-key`, `x-embeddings-model`, `x-rerank-api-key`, `x-rerank-model`). Hỗ trợ Presets 1-click cho **SiliconFlow**, **OpenAI + Cohere**, **Jina AI**.
- **Remote Streamable HTTP MCP Server**: Endpoint `/api/mcp` tương thích hoàn toàn với Cursor, Windsurf, Claude Desktop và Antigravity. Tích hợp keep-alive heartbeat chống timeout 300s.
- **Zero-Dependency Supabase Client**: Sử dụng PostgREST client thuần với native `fetch`, tương thích 100% với Vercel Serverless/Edge Runtime.

### 🚀 Hướng dẫn triển khai nhanh (3 bước)
Chi tiết từng bước có tại [docs/DEPLOYMENT_VERCEL_SUPABASE.md](docs/DEPLOYMENT_VERCEL_SUPABASE.md).

#### 1. Khởi tạo CSDL Supabase
1. Vào [Supabase Dashboard](https://supabase.com/dashboard) ➔ Tạo Project mới.
2. Mở **SQL Editor** ➔ Chạy file script [`supabase/migrations/20261003_init_ace_schema.sql`](supabase/migrations/20261003_init_ace_schema.sql) để kích hoạt `pgvector`, `pg_trgm`, tạo các bảng `code_chunks`, `agent_memories`, `token_savings_ledger`.
3. Lấy `Project URL` và `service_role secret key` từ **Project Settings ➔ API**.

#### 2. Deploy lên Vercel
1. Truy cập [Vercel](https://vercel.com/dashboard) ➔ Import repository `Awesome-Context-Engineering`.
2. Trong phần **Environment Variables**, cấu hình:
   ```env
   SUPABASE_URL=https://your-project.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=eyJh...

   # Required for protected serverless APIs (/api/search, /api/mcp POST, /api/tokens)
   # Create an Upstash Redis database and configure its REST credentials.
   UPSTASH_REDIS_REST_URL=https://your-database.upstash.io
   UPSTASH_REDIS_REST_TOKEN=your-upstash-rest-token

# Optional: explicitly allow additional custom HTTPS provider hostnames (comma-separated)
ACE_ALLOWED_PROVIDER_HOSTS=embeddings.example.com,reranker.example.com
   ```
   *(Các biến `EMBEDDINGS_*` và `RERANK_*` có thể điền trước hoặc cấu hình sau trong Dashboard / BYOK Settings).*
3. Nhấn **Deploy**.

#### 3. Kết nối với Claude Code / Codex / Cursor / Windsurf
Tạo một API token xác thực (`ace token create <userId>`) hoặc lấy token từ Dashboard, sau đó kết nối kèm header `Authorization: Bearer` (xem đủ mẫu từng client tại [`docs/QUICKSTART_CLIENTS.md`](docs/QUICKSTART_CLIENTS.md)):
```json
{
  "mcpServers": {
    "ace-cloud": {
      "url": "https://your-ace-app.vercel.app/api/mcp",
      "headers": {
        "Authorization": "Bearer ace_your_api_token_here"
      }
    }
  }
}
```

---

## ✨ Tính năng chính

### 🔍 1. Hybrid Retrieval & RRF Fusion
Kết hợp **Dense Vector Embeddings** với **FTS5 Lexical Search (BM25)** và **Path Recall** theo **RetrievalPlan** sử dụng **Reciprocal Rank Fusion (RRF)**. Xử lý đồng thời semantic intent, exact keyword matching và tìm kiếm theo đường dẫn file.

### 📊 2. AST-Based Semantic Chunking
Sử dụng **Tree-sitter** để parse file thành các semantic nodes cho 13 ngôn ngữ lập trình. Tôn trọng logical scopes (classes, functions, methods) và tự động cắt các chunk quá dài để tránh vượt ngưỡng token API.

### 🧠 3. Smart Context Expansion (E1/E2/E3)
- **E1 (Neighbor Hops)**: Lấy các chunks liền kề trong cùng file
- **E2 (Breadcrumbs)**: Khôi phục parent context scopes (namespace, class declarations)
- **E3 (Import Resolution)**: Parse dependencies và references qua TypeScript, Python, Go, Rust, Java, Kotlin, PHP, Ruby, Swift, Dart, C/C++

### 🎯 4. Impact Graph Analysis
Phân tích ảnh hưởng của code changes với dependency graph:
- **Upstream Impact**: Tìm các functions/modules bị ảnh hưởng khi thay đổi một symbol
- **Downstream Dependencies**: Trace dependencies của một function
- **Change Impact Score**: Đánh giá mức độ ảnh hưởng dựa trên fan-out và coupling
- **MCP Tool Integration**: Truy vấn impact graph qua MCP protocol

### 🔧 5. Language Runtime Plugin System
Kiến trúc plugin linh hoạt với pnpm workspace monorepo:
- **Built-in Runtime**: JS, Python, Go (tree-sitter 25)
- **Optional Plugin Packages (10 ngôn ngữ)**: TypeScript, Kotlin, Java, Rust, C, C++, C#, PHP, Ruby, Swift tự động cài qua `optionalDependencies`
- **Registry System**: Tự động fallback sang plain-text splitting khi plugin không khả dụng

### 🛡️ 6. Self-Healing Index
Cơ chế tự động phát hiện và sửa lỗi index:
- **Hash-based Change Detection**: Phát hiện file changes qua xxhash
- **Monotonic Updates**: Thêm version mới trước khi xóa cũ (kèm pending-deletion crash recovery)
- **Doctor Command**: `ace doctor . --repair` sửa orphaned chunks
- **Feedback Loop**: `ace feedback .` phân tích implicit feedback

### 📦 7. Smart TopK với Multi-Guard Strategy
Ngăn chặn low-score results tràn vào context:
- **Anchor & Floor**: Dual threshold protection
- **Delta Guard**: Tránh outlier Top1 scenarios
- **Safe Harbor**: Đảm bảo minimum recall
- **Hard Cap**: Token budget protection

### ⚡ 8. AST Progressive Skeletonizer & Token Savings Ledger **[NEW]**
- Nén code blocks lũy tiến bằng cách gập (fold) thân hàm/method thành placeholder `// ... expand-chunk <file> <start> <end>`, giữ nguyên chữ ký (signature) và comment.
- Giúp AI Agent đọc hiểu toàn bộ cấu trúc dự án và **tiết kiệm tới 89% Token**.
- Tự động ghi chép chi phí và token tiết kiệm được vào bảng `token_savings_ledger`.

### 🧠 9. Persistent 4-Layer Agent Memory (Mnemosyne-inspired) **[NEW]**
Lưu trữ và đồng bộ hóa tri thức giữa các phiên làm việc của AI Agent theo 4 nhóm:
- `failures`: Các lỗi từng gặp phải để phòng tránh lặp lại.
- `constraints`: Ràng buộc kiến trúc bắt buộc (ví dụ: cấm đọc trực tiếp `process.env`).
- `strategies`: Chiến lược triển khai tối ưu đã được chứng minh hiệu quả.
- `decisions`: Lý do đưa ra quyết định kỹ thuật quan trọng.

### ☁️ 10. Dual Storage Engine (LanceDB + Supabase pgvector) **[NEW]**
- **Local Mode**: LanceDB + SQLite (nhanh, nhẹ, không phụ thuộc mạng).
- **Cloud Mode**: Supabase PostgreSQL 15+ (`pgvector` & `pg_trgm`) cho môi trường serverless và đội nhóm đa thiết bị. Tự động chuyển đổi mượt mà dựa trên biến môi trường.

### 🖥️ 11. Local Embedding & Self-Hosted GPU (MLX / llama.cpp / ONNX CPU)
- **Self-Hosted GPU**: Hỗ trợ `scripts/local-server/mlx_embedding_server.py` & `mlx_rerank_server.py` (Apple Silicon) hoặc `llama-server`, miễn API key với loopback URL, hỗ trợ `EMBEDDINGS_RATE_PROFILE=local` và `EMBEDDINGS_QUERY_PREFIX=auto`.
- **Built-in CPU ONNX**: Hỗ trợ offline fallback qua `EMBEDDINGS_PROVIDER=local` (`qwen3-embedding-0.6b`, `embeddinggemma-300m`, `jina-embeddings-v2-base-code`).

### 🧭 12. Domain Terms Gate, Verified Business Flows, Guard Hooks & Live Watcher **[NEW]**
- **Domain Terms Gate (`.ace/terms.json`)**: Map thuật ngữ nghiệp vụ (hỗ trợ tiếng Việt không dấu/có dấu) sang symbol/file chính xác và tự động inject vào truy vấn `codebase-retrieval`; kiểm tra drift trong CI bằng `ace terms check`.
- **Verified Business Flows (`.ace/flows/*.json`)**: Khai báo luồng nghiệp vụ đầu-cuối (kèm guardrail `note`) quản lý trong Git, tự động hiển thị trước code snippets khi truy vấn trúng, hỗ trợ `ace flows check` và `ace flows touched --base origin/main`.
- **Project-Local Agent Guard Hooks**: `ace memory setup-hooks . --guards` cài 2 hook `PreToolUse` cục bộ (`large-read-guard.mjs`, `search-method-guard.mjs`) ngăn agent đọc file >250 dòng hoặc quét `rg`/`grep` toàn repo.
- **Live Incremental Watcher (`ace watch`) & ACE1 Compact Wire**: Theo dõi thay đổi file theo thời gian thực (`fs.watch` + debounce) và hỗ trợ định dạng `ACE1` nhỏ gọn, round-trippable; mở rộng `ace mcp-config` cho 9 clients (`claude-code`, `codex`, `cursor`, `windsurf`, `claude-desktop`, `vscode`, `cline`, `zed`, `opencode`).

---

## 🛠️ Lệnh CLI

| Lệnh | Mô tả |
|------|-------|
| `ace init` | Tạo file `.env` template tại `~/.ace/.env` |
| `ace index [path]` | Index codebase (dùng `-f` để force rebuild) |
| `ace search` | Interactive command-line search |
| `ace model` | Quản lý built-in CPU ONNX models (`list`, `install`, `use`, `remove`) |
| `ace mcp` | Khởi động MCP Server (stdio mode) cho IDE clients |
| `ace mcp-http` | Khởi động MCP HTTP Server (default port 3000) |
| `ace mcp-config [client]` | Sinh hoặc merge cấu hình MCP cho `claude-code`, `codex`, `cursor`, `windsurf`, `claude-desktop`, `vscode`, `cline`, `zed`, `opencode` (`--mode local\|cloud --write`) |
| `ace terms [list\|check]` | Liệt kê hoặc kiểm tra drift cho bảng thuật ngữ `.ace/terms.json` |
| `ace flows [list\|check\|touched]` | Liệt kê, kiểm tra drift hoặc xem luồng nghiệp vụ bị ảnh hưởng theo `git diff` |
| `ace watch [path]` | Theo dõi thay đổi file và tự động incremental index (`--debounce 500`) |
| `ace memory setup-hooks [path]` | Cài đặt Claude Code lifecycle hooks (`--pre-compact`, `--guards`) |
| `ace doctor [path]` | Kiểm tra tính nhất quán index, dùng `--repair` để tự động sửa |
| `ace feedback [path]` | Phân tích implicit feedback (`--days 7 --top 10`) |
| `ace tune <dataset>` | Offline auto-tuning (`--target mrr --k 1,3,5`) |

---

## 🔌 Tích hợp Model Context Protocol (MCP)

> 📖 **Hướng dẫn chi tiết theo từng Client (Local vs Cloud)**: Xem [`docs/QUICKSTART_CLIENTS.md`](docs/QUICKSTART_CLIENTS.md) cho **Claude Code**, **OpenAI Codex** (`config.toml`), **Cursor** (`.cursor/mcp.json`) và **Windsurf** (`mcp_config.json` với `serverUrl`), hoặc chạy `ace mcp-config all`.

### Cấu hình cho Claude Desktop

**Windows**: `%APPDATA%\Claude\claude_desktop_config.json`  
**macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`

Thêm cấu hình sau (trên Windows dùng `"command": "cmd", "args": ["/c", "ace", "mcp"]`):
```json
{
  "mcpServers": {
    "ace": {
      "command": "ace",
      "args": ["mcp"]
    }
  }
}
```

### MCP Tools có sẵn (Unified Slim Registry — 6 tools, ~819 tokens)

1. **`codebase-retrieval`**: Hybrid semantic + lexical retrieval với context packing
   - Kết hợp Vector + FTS5 BM25 + PathRecall qua RRF Fusion & Value-per-token ranking
   - 3 chế độ phản hồi: `overview` (mặc định), `skeleton` (AST folding tiết kiệm ~90% token), `raw`
   - Trả đồng thời văn bản và `structuredContent` gọn nhẹ (file, dải dòng, `chunkId`, `tokenMetrics`)

2. **`expand-chunk`**: Mở rộng mã nguồn chi tiết theo nhu cầu
   - Giải mã trực tiếp `chunk_id` dạng `src/file.ts#L10-25` hoặc theo `file_path`, `start_line`, `end_line`
   - Tự động scrub secret và chống path traversal

3. **`codebase-impact`**: Phân tích đồ thị ảnh hưởng thay đổi (TS/JS)
   - Dự đoán danh sách file và bài test trực tiếp / gián tiếp bị ảnh hưởng khi sửa file hoặc symbol (`mode`: `affected` | `impact`)

4. **`agent-memory`**: Bộ nhớ 4 tầng cho AI Agent
   - Hành động: `record_failure`, `record_strategy`, `record_constraint`, `record_decision`, `query`, `compile_context`, `setup_hooks`

5. **`detect-tasks`**: Phát hiện tác vụ chạy được trong dự án
   - Tự động quét scripts/targets từ `package.json`, `Makefile`, `Justfile`, `deno.json`, `Cargo.toml`

6. **`generate-commit-message`**: Sinh thông điệp Git commit từ staged changes
   - Hỗ trợ các định dạng `conventional` (mặc định), `simple`, `detailed`

### MCP HTTP Server & Agent Routes **[NEW]**

Khởi động HTTP server để expose RESTful API:
```bash
ace mcp-http --port 3000
```

**Agent Routes** (`/api/agents/*`):
- `POST /api/agents/research`: Research agent với web search + synthesis
- `POST /api/agents/code-review`: Code review agent
- `POST /api/agents/architecture`: Architecture design agent

Example request:
```bash
curl -X POST http://localhost:3000/api/agents/research \
  -H "Content-Type: application/json" \
  -d '{
    "query": "How does RRF fusion work?",
    "projectPath": "/path/to/project"
  }'
```

---

## 🏗️ Kiến trúc Pipeline

### Index Pipeline
```
Crawler (gitignore-aware) 
  → Filter (extension whitelist + IGNORE_PATTERNS)
  → Processor (xxhash fingerprint + change detection)
  → SemanticSplitter (AST-based chunking với Tree-sitter)
  → Embeddings Generator (batch + rate limiting + key rotation)
  → LanceDB (vector store) + SQLite (FTS5 + metadata)
```

### Search Pipeline
```
User Query
  → Hybrid Recall (Vector Search + BM25 FTS)
  → RRF Fusion (reciprocal rank fusion)
  → Reranker (cross-encoder reranking)
  → GraphExpander (E1: neighbors, E2: breadcrumbs, E3: imports)
  → SmartTopK (multi-guard quality filtering)
  → ContextPacker (same-file merging + token budget)
  → Packaged Context Output
```

### Impact Graph Pipeline **[NEW]**
```
Source Files
  → Language Extractors (TS/JS, Python, Go, etc.)
  → Symbol Extractor (functions, classes, imports)
  → Graph Builder (nodes: symbols, edges: dependencies)
  → Graph Indexer (SQLite storage)
  → Impact Analyzer (upstream/downstream traversal)
  → Change Impact Score Calculation
```

### Monorepo Structure
```
packages/
├── lang-typescript/    # TypeScript/JavaScript plugin
├── lang-rust/          # Rust plugin
├── lang-kotlin/        # Kotlin plugin
└── lang-java/          # Java plugin

src/
├── config.ts           # Environment config loader (phải import đầu tiên!)
├── search/             # Search service + GraphExpander + ContextPacker
├── chunking/           # SemanticSplitter + runtime registry
├── graph/              # Impact graph service + extractors **[NEW]**
├── mcp/                # MCP servers (stdio + HTTP) + agent routes **[NEW]**
├── api/                # Embedding/Reranker clients với rate limiting
├── vectorStore/        # LanceDB adapter
├── db/                 # SQLite + FTS5
└── scanner/            # File crawler + filter + processor
```

---

## 🔧 Cấu hình & Biến môi trường

File cấu hình: `~/.ace/.env`

### Cloud Storage (Supabase pgvector)
```env
# Kích hoạt Cloud Mode (tùy chọn, để trống sẽ dùng local LanceDB + SQLite)
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJh...
```

### Security Audit Logging Governance

Protected Search, MCP, and token-management APIs emit versioned structured security events for authentication denials, authorization failures, rate-limit decisions, provider-URL validation failures, and token create/list/revoke operations. Events use a bounded allowlist: schema version, generated event ID, UTC timestamp, API surface, action, outcome, reason code, and an optional keyed HMAC-SHA-256 pseudonymous actor reference. Set `ACE_AUDIT_ACTOR_HMAC_KEY` to a random secret of at least 32 characters to enable actor correlation; without it, actor references are omitted.

Audit events deliberately exclude raw Bearer tokens, API keys, token IDs, request/response bodies, user-supplied descriptions, prompts, provider URLs, client IP addresses, and user-agent strings. Reason codes and route/action values are fixed enums rather than request-controlled strings. Tests verify that unexpected credential-like fields are not copied into the event.

**Persistence and integrity:** when `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are configured, audit events are appended through the `append_security_audit_event` PostgreSQL RPC. The migration `supabase/migrations/20261207_security_audit_ledger.sql` creates an append-only ledger, a transactionally locked chain head, SHA-256 hash chaining, and `verify_security_audit_chain` integrity verification. Direct table access is revoked from `PUBLIC`, `anon`, and `authenticated`; only the service role can execute the RPCs. The application never writes audit rows directly. Configure `ACE_AUDIT_PERSISTENCE_REQUIRED=true` to make missing persistence configuration observable as a persistence error (the request decision remains unchanged). **Operational limitation:** the application deliberately treats audit persistence as best-effort telemetry so an audit outage does not silently rewrite an authentication decision. A successful append RPC is durable in PostgreSQL, but hash chaining alone is not protection against a privileged database administrator rewriting both data and chain metadata. For stronger assurance, export signed checkpoints to an independently administered immutable/WORM destination, restrict service-role access, configure backups/retention, and monitor persistence failures. Run the verification RPC regularly; it checks sequence continuity, previous hashes, entry hashes, and the chain head.

### SSRF Protection for BYOK Provider URLs

Request-supplied Embedding, Reranker, and Supabase URLs must use HTTPS, must not include credentials/query/fragment or non-standard ports, and must match a built-in provider hostname or an explicit `ACE_ALLOWED_PROVIDER_HOSTS` deployment allowlist. Hostnames are resolved before accepting the override; the request is rejected if DNS fails, returns no addresses, or any returned address is private, loopback, link-local, multicast, reserved, or otherwise special-use. IP-literal destinations are rejected. Custom self-hosted providers must be explicitly allowlisted by the deployment operator. The allowlist is exact-host by default; use `*.example.com` only when the operator intentionally trusts that entire subdomain namespace. This validation is paired with the DNS-pinned outbound HTTPS transport for the server-side provider, Supabase, audit, rate-limit, commit-message, and remote-agent clients. Network egress controls remain required defense in depth.

### Rate Limiting & Abuse Protection

Protected serverless endpoints use a shared Upstash Redis REST counter with an atomic Lua fixed-window operation. Configure `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in the deployment environment. Requests are partitioned by authenticated user and endpoint class; raw bearer credentials are never used as Redis keys. Defaults: Search 30/minute, MCP POST 60/minute, Token API 10/minute. Exceeded requests receive HTTP `429` and `Retry-After`. If Redis is missing or unavailable, protected requests fail closed with HTTP `503`; configure Redis before deploying these endpoints. Public MCP GET discovery and CORS preflight are not charged to authenticated request buckets.

### Embedding Configuration
```env
# Multi-key rotation (khuyến nghị)
EMBEDDINGS_API_KEYS=key1,key2,key3
EMBEDDINGS_BASE_URL=https://api.siliconflow.cn/v1/embeddings
EMBEDDINGS_MODEL=BAAI/bge-m3
EMBEDDINGS_DIMENSIONS=1024
EMBEDDINGS_MAX_CONCURRENCY=5
EMBEDDINGS_RATE_PROFILE=balanced   # safe | balanced | fast | local
EMBEDDINGS_QUERY_PREFIX=auto       # Tự động thêm query prefix cho Qwen3-Embedding / EmbeddingGemma

# Local CPU ONNX fallback
# EMBEDDINGS_PROVIDER=local

# Legacy single-key (vẫn được hỗ trợ)
EMBEDDINGS_API_KEY=single-key
```

### Reranker Configuration
```env
# Multi-key rotation (khuyến nghị)
RERANK_API_KEYS=key1,key2,key3
RERANK_BASE_URL=https://api.jina.ai/v1
RERANK_MODEL=jina-reranker-v2-base-multilingual
RERANK_TOP_N=10

# Legacy single-key
RERANK_API_KEY=single-key
```

### Profile & Logging
```env
# Profile: quality (chất lượng cao) | balanced (cân bằng) | performance (nhanh)
ACE_PROFILE=balanced
CODE_RECALL_PROFILE=balanced  # Tên cũ, vẫn được hỗ trợ

# Logging
LOG_LEVEL=info  # debug | info | warn | error
# Debug logs → ~/.ace/logs/app.YYYY-MM-DD.log
```

### File Filtering
```env
# Thêm patterns để ignore
IGNORE_PATTERNS=*.log,*.tmp,node_modules

# Thêm patterns để include
INCLUDE_PATTERNS=*.config.js,*.config.ts
```

### Config Loading Priority
1. **Development mode** (`NODE_ENV=development/dev`): `cwd/.env` → `~/.ace/.env`
2. **Production mode** (default): chỉ load `~/.ace/.env`
3. **MCP mode**: auto-detect qua `process.argv[2] === 'mcp'`

⚠️ **Quan trọng**: `src/config.ts` phải được import đầu tiên (xem `src/index.ts` line 3). Tất cả modules đọc config qua getter functions (`getEmbeddingConfig()`, `getRerankerConfig()`), **cấm trực tiếp đọc `process.env`**.

---

## 🧪 Development & Testing

### Build Commands
```bash
pnpm build                # Compile với sourcemap (development)
pnpm build:release        # Compile không có sourcemap (production)
pnpm dev                  # Watch mode development
```

### Code Quality
```bash
pnpm fmt                           # Biome format + auto-fix
pnpm exec -- biome check ./src     # Check only (CI)
pnpm tsc --noEmit                  # Type check (CI)
```

### Testing
```bash
# Toàn bộ tests
pnpm test                          # Language parsers + runtime tests
pnpm test:unit:all                 # test + benchmark tests

# Runtime tests
pnpm test:runtime                  # Chạy registry.test.ts
tsx tests/runtime/graph-service.test.ts   # Chạy test cụ thể

# E2E & Benchmark
pnpm test:e2e:mcp                  # MCP end-to-end smoke test
pnpm test:benchmark                # Offline benchmark + auto-tuning
```

### Benchmark & Tuning
```bash
pnpm benchmark:repro      # Benchmark thực tế 24 truy vấn trên commit cố định vs rg baseline (100% offline)
pnpm benchmark:repro -- --hybrid  # Chạy thêm full Vector + Reranker hybrid khi đã cấu hình key/local model
pnpm benchmark:offline    # Đánh giá Recall@K / MRR / nDCG trên tập kết quả tĩnh
pnpm benchmark:tune       # Auto-tuning trọng số RRF
```

Kết quả tái chạy trên tập [`benchmarks/ace-self-benchmark.v1.json`](benchmarks/ace-self-benchmark.v1.json) (24 tác vụ thực trên snapshot commit `1e1a568` — 322 files, 2.752 AST chunks; báo cáo đầy đủ tại [`docs/benchmarks/ace-repro-benchmark.md`](docs/benchmarks/ace-repro-benchmark.md)):

| Engine | MRR | Recall@3 | Recall@5 | nDCG@5 | TaskReady@4000t | Mean Tokens | Query p50 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `rg-baseline` (đọc top-5 full files) | 0.518 | 0.389 | 0.542 | 0.430 | **37.5%** | 28,529 | ~197 |
| `ace-lexical-packer` (offline AST + FTS5 + Packer) | 0.655 | 0.667 | 0.764 | 0.640 | **83.3%** | 3,761 (-86.8%) | ~116 |
| `ace-skeleton` (offline + AST Skeleton folding) | 0.655 | 0.667 | 0.764 | 0.640 | **79.2%** | 2,519 (-91.2%) | ~117 |

### Local Development Setup
```bash
# 1. Clone repo
git clone https://github.com/ndnhatvien/Awesome-Context-Engineering.git
cd Awesome-Context-Engineering

# 2. Install dependencies (Node.js 22 + pnpm)
pnpm install

# 3. Build packages
pnpm build

# 4. Link CLI globally (optional)
pnpm link --global

# 5. Run tests
pnpm test

# 6. Start development
pnpm dev
```

### CI Pipeline
```bash
biome check → tsc --noEmit → pnpm build → pnpm test
```

Node version được cố định bởi `.node-version` (22, hỗ trợ cài đặt Node 20–24).  
CI sử dụng `pnpm install --frozen-lockfile`.

---

## 📄 License

Distributed under the **MIT License**. See [LICENSE](LICENSE) for details.

Extended and rebranded from original **CodeRecall** by `alistar.max`.  
Built with TypeScript, Tree-sitter, LanceDB, and Model Context Protocol.

---

**Created with ❤️ by Awesome Context Engineering team**

### Phase 1 — Audit Ledger Operations & Governance

Apply migrations in order: `20261207_security_audit_ledger.sql`, `20261208_security_audit_idempotency.sql`, then `20261209_security_audit_governance.sql`. The primary ledger is append-only. The default policy retains source records for at least 365 days and expects archival after 90 days; **no automatic deletion is implemented**. Retention-policy changes require a reviewed migration. Archive receipts record only an opaque destination reference; never store credentials or signed URLs there.

Export uses `exportSecurityAuditEvents({ afterSequenceId, throughSequenceId, limit })` with a hard maximum page size of 500. Pin `throughSequenceId` on the first page and reuse it on later pages; advance the cursor only after the destination durably accepts a page. Exports contain security events and chain hashes, so treat them as restricted security data. The export RPC is service-role-only and has no ordinary-user HTTP route.

Signed checkpoints use a separate HMAC key, independent of actor pseudonymization:

```env
ACE_AUDIT_CHECKPOINT_HMAC_KEY=<random-secret-at-least-32-characters>
ACE_AUDIT_CHECKPOINT_KEY_ID=checkpoint-key-v1
```

Call `createAndPersistSecurityAuditCheckpoint()` only after a successful full-chain verification. Export each checkpoint to an independently administered immutable destination; storing the signature only in the same Supabase project does not provide independent tamper resistance. Keep old verification keys available for checkpoints signed by them and rotate by changing the key ID. Never log or commit signing keys.

`monitorSecurityAuditIntegrity(onAlert)` reports invalid-chain and verifier-unavailable conditions using fixed alert types/reasons. A deployment scheduler/monitoring system must invoke it periodically and deliver alerts with its own retry/dead-letter controls; this repository does not claim to provision a scheduler or external alert channel. Direct table access is revoked from application roles including service_role; SECURITY DEFINER RPCs are the only application interface. PostgreSQL triggers prevent row mutation and ledger truncation, but cannot protect against a privileged database owner or infrastructure administrator.

Before production: apply all migrations; set Supabase service-role credentials and the two distinct HMAC secrets; schedule verification/checkpoint export; configure independent encrypted archive storage and backups; test restore and checkpoint verification; alert on persistence/verification failures. Do not enable `ACE_AUDIT_PERSISTENCE_REQUIRED=true` until migrations and service credentials are confirmed in the target environment.


### Phase 2 — Runtime Request Boundary Hardening

The serverless Search and MCP POST handlers parse request bodies through a shared bounded JSON parser. The maximum decoded JSON body is 1 MiB for both streamed and framework-preparsed bodies. The parser rejects oversized `Content-Length` before buffering, enforces the same byte ceiling while streaming (including chunked requests), rejects malformed JSON and non-object roots, and returns stable 413/400 errors without echoing request content. MCP additionally validates the JSON-RPC 2.0 envelope before dispatch. The token endpoint retains its stricter 16 KiB body limit.

The limit is an application-level guard; configure the hosting platform's request/body limits as an additional outer boundary. Do not raise this ceiling without reviewing memory pressure and tool argument limits. Search and MCP use the shared 1 MiB parser; the token API enforces a separate 16 KiB ceiling for both streamed and framework-preparsed bodies. Listed server-side outbound clients also use DNS-pinned HTTPS; platform-level egress controls remain required defense in depth.


### SSRF Egress Status — DNS pinning

The server-side Embedding, Reranker, Supabase REST, audit RPC, Upstash limiter, commit-message, and remote-agent clients use the pinned HTTPS transport. It validates every DNS answer, pins a checked public IP to the actual TLS socket lookup, retains the hostname for SNI/Host, rejects redirects, and rejects private/special-use destinations. Network egress restrictions remain required defense in depth; other clients must not bypass this transport.



### Phase 2 — DNS-pinned outbound HTTPS transport

Embedding, Reranker, Supabase REST, and security-audit RPC requests use a dedicated HTTPS transport. For each request it resolves the approved hostname once, rejects the entire answer set if any address is non-public or has a family mismatch, selects a validated address, and supplies that address through the actual TLS socket's DNS lookup callback. TLS SNI and the HTTP Host header remain bound to the approved hostname. Each request uses a fresh socket, does not follow redirects, and caps buffered response bodies at 32 MiB. Plain allowlist entries match exact hostnames; subdomains require an explicit `*.` entry.

This is application-level DNS pinning for the listed outbound clients. Network egress policy remains required defense in depth, especially for deployment-specific routes, runtime-level proxies, and any outbound client not routed through `fetchPinnedHttps`. The transport accepts string/byte request bodies only; callers needing streaming uploads require a separately reviewed implementation.


### Phase 2 — API response headers and CORS

Vercel responses receive `nosniff`, clickjacking protection, a restrictive referrer policy, a permissions policy, HSTS, and a minimal CSP (`frame-ancestors 'none'; object-src 'none'; base-uri 'self'`). API handlers also set `Cache-Control: no-store`. Cross-origin browser access is disabled by default; configure `ACE_CORS_ALLOWED_ORIGINS` as a comma-separated list of exact HTTPS origins (HTTP localhost is accepted for development). Wildcards and credentialed CORS are not supported. Direct non-browser API clients are unaffected by CORS.


### Phase 3 — Security Verification & Continuous Assurance

For the local checkout commands, verification sequence, current PR dependency, and merge order, see [Local Development Handoff](docs/LOCAL_HANDOFF_PHASE2_PHASE3.md).

Phase 3 adds a documented STRIDE threat model, trust-boundary and asset inventory, repeatable adversarial verification plan, and incident response/recovery runbook. Run the focused security suite with `pnpm run test:security`; release candidates must also pass the full `pnpm test`, lint, type check, and build.

- [Threat Model](docs/THREAT_MODEL.md)
- [Security Testing & Evidence Plan](docs/SECURITY_TESTING.md)
- [Incident Response & Recovery](docs/INCIDENT_RESPONSE.md)
- [Security Operations](docs/SECURITY_OPERATIONS.md)

Automated tests do not verify live Supabase RLS, production egress controls, Upstash multi-instance behavior, external checkpoint archival, or backup restoration. Those require a controlled staging/production verification record before release.

### Phase 2 — Production Security Operations

Configure ACE_CORS_ALLOWED_ORIGINS as exact HTTPS origins (comma-separated); cross-origin browser access is disabled when unset. Configure ACE_ALLOWED_PROVIDER_HOSTS only for trusted custom provider or remote-agent hosts. Exact host entries do not permit subdomains; use an explicit wildcard entry only when the entire subdomain namespace is trusted. Upstash REST hosts under *.upstash.io and *.upstash.com are built in.

See docs/SECURITY_OPERATIONS.md for token/provider/audit-key rotation, deployment prerequisites, backup/restore checks, and incident response. Automated dependency review, dependency audit, CodeQL, and Dependabot configuration are included; review scanner findings and update dependencies before release.
