# 🚀 Bắt đầu trong vài phút — Cài đặt ACE theo từng Client (Local vs Cloud)

Tài liệu này cung cấp cấu hình MCP **đã kiểm thử tự động** cho **Claude Code**, **OpenAI Codex**, **Cursor** và **Windsurf** (kèm **Claude Desktop**), tách rõ hai chế độ vận hành:

- **Chế độ Local (`stdio`)**: Chạy `ace mcp` ngay trên máy, dữ liệu lưu tại `~/.ace/` (LanceDB + SQLite FTS5), không cần mở cổng mạng.
- **Chế độ Cloud / Remote HTTP (`Streamable HTTP`)**: Kết nối tới Vercel Serverless (`https://<app>.vercel.app/api/mcp`) hoặc máy chủ tự host (`http://127.0.0.1:3000/mcp`) kèm xác thực `Authorization: Bearer <token>` và tùy chọn BYOK headers.

> **Mẹo nhanh bằng CLI**: Bạn có thể tự động sinh hoặc merge không phá hủy (giữ nguyên các MCP server khác) cho bất kỳ client nào bằng một lệnh:
> ```bash
> # Xem toàn bộ cấu hình Local cho 4 clients
> ace mcp-config all --mode local
>
> # Tự động ghi/merge vào .cursor/mcp.json (hoặc claude-code, codex, windsurf)
> ace mcp-config cursor --mode local --write
>
> # Sinh cấu hình Cloud kèm BYOK headers
> ace mcp-config windsurf --mode cloud --url https://your-ace-app.vercel.app/api/mcp --token ace_xxx --byok
> ```

---

## Phần 1 — Chuẩn bị trong 3 phút (chọn Local hoặc Cloud)

### Lộ trình A: Local (`stdio`) — Khuyên dùng cho cá nhân

```bash
# 1. Cài đặt & build (Node.js 20-24 + pnpm)
git clone https://github.com/ndnhatvien/Awesome-Context-Engineering.git
cd Awesome-Context-Engineering
pnpm install && pnpm build && pnpm link --global

# 2. Khởi tạo ~/.ace/.env
ace init
```

Chọn **một trong hai** nguồn Embedding cho máy local:
1. **Không cần API key (CPU ONNX nội bộ)** *(lưu ý: `codebase-retrieval` hiện vẫn kiểm tra cấu hình Reranker — bạn có thể trỏ `RERANK_BASE_URL` về loopback MLX/llama.cpp miễn key hoặc điền `RERANK_API_KEYS`)*:
   ```bash
   ace model install qwen3-embedding-0.6b
   ace model use qwen3-embedding-0.6b
   ```
2. **Dùng API từ xa hoặc GPU tự host (SiliconFlow / OpenAI / MLX loopback)**: Mở `~/.ace/.env`, điền `EMBEDDINGS_API_KEYS` + `RERANK_API_KEYS` (nếu dùng `http://127.0.0.1:18080/...` loopback thì miễn API key).

Index dự án của bạn lần đầu:
```bash
ace index /path/to/your/repo
```

### Lộ trình B: Cloud / Remote HTTP — Khuyên dùng cho nhóm hoặc đa thiết bị

1. Triển khai ACE lên Vercel + Supabase + Upstash Redis theo [DEPLOYMENT_VERCEL_SUPABASE.md](./DEPLOYMENT_VERCEL_SUPABASE.md), hoặc chạy self-hosted HTTP server:
   ```bash
   ace mcp-http --port 3000
   ```
2. Tạo Bearer token xác thực (mọi request `POST /api/mcp` hoặc `POST /mcp` **bắt buộc** gửi header `Authorization: Bearer <token>`, query string `?token=...` bị từ chối để bảo mật):
   ```bash
   ace token create dev-user --description "IDE MCP Token" --expires-in 90
   ```

---

## Phần 2 — Cấu hình theo từng Client

> **Lưu ý quan trọng cho Windows (`stdio` Local)**: Trên Windows, `pnpm link --global` tạo shim `ace.cmd`. Các client gọi tiến trình trực tiếp không qua shell cần khai báo `"command": "cmd", "args": ["/c", "ace", "mcp"]`. Lệnh `ace mcp-config <client> --write` tự động nhận diện hệ điều hành và ghi đúng định dạng này.

---

### 1. Claude Code

- **File cấu hình**: `.mcp.json` (tại thư mục gốc dự án để chia sẻ cho nhóm) hoặc `~/.claude.json`

#### Local (`stdio`)

Cách 1 — Lệnh 1 dòng:
```bash
# macOS / Linux
claude mcp add ace -- ace mcp

# Windows
claude mcp add ace -- cmd /c ace mcp
```

Cách 2 — File `.mcp.json` (macOS / Linux):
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

File `.mcp.json` (Windows):
```json
{
  "mcpServers": {
    "ace": {
      "command": "cmd",
      "args": ["/c", "ace", "mcp"]
    }
  }
}
```

#### Cloud (`Streamable HTTP`)

Cách 1 — Lệnh 1 dòng:
```bash
claude mcp add --transport http ace-cloud https://your-ace-app.vercel.app/api/mcp \
  --header "Authorization: Bearer ace_your_api_token_here"
```

Cách 2 — File `.mcp.json`:
```json
{
  "mcpServers": {
    "ace-cloud": {
      "type": "http",
      "url": "https://your-ace-app.vercel.app/api/mcp",
      "headers": {
        "Authorization": "Bearer ace_your_api_token_here"
      }
    }
  }
}
```

---

### 2. OpenAI Codex (CLI & Desktop/IDE)

- **File cấu hình**: `~/.codex/config.toml` (hoặc `.codex/config.toml` trong dự án)

#### Local (`stdio`)

macOS / Linux (`~/.codex/config.toml`):
```toml
[mcp_servers.ace]
command = "ace"
args = ["mcp"]
```

Windows (`~/.codex/config.toml`):
```toml
[mcp_servers.ace]
command = "cmd"
args = ["/c", "ace", "mcp"]
```

#### Cloud (`Streamable HTTP` + biến môi trường Bearer & BYOK)

Đặt biến môi trường `ACE_API_TOKEN` trên shell trước khi mở Codex, sau đó thêm vào `~/.codex/config.toml`:
```toml
[mcp_servers.ace_cloud]
url = "https://your-ace-app.vercel.app/api/mcp"
bearer_token_env_var = "ACE_API_TOKEN"
env_http_headers = { "x-embeddings-api-key" = "EMBEDDINGS_API_KEY", "x-rerank-api-key" = "RERANK_API_KEY" }
```

---

### 3. Cursor

- **File cấu hình**: `.cursor/mcp.json` (theo dự án) hoặc `~/.cursor/mcp.json` (toàn cục)

#### Local (`stdio`)

macOS / Linux:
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

Windows:
```json
{
  "mcpServers": {
    "ace": {
      "command": "cmd",
      "args": ["/c", "ace", "mcp"]
    }
  }
}
```

#### Cloud (`Streamable HTTP` + tùy chọn BYOK)

```json
{
  "mcpServers": {
    "ace-cloud": {
      "url": "https://your-ace-app.vercel.app/api/mcp",
      "headers": {
        "Authorization": "Bearer ace_your_api_token_here",
        "x-embeddings-api-key": "your-embedding-api-key",
        "x-rerank-api-key": "your-reranker-api-key"
      }
    }
  }
}
```

---

### 4. Windsurf (Cascade)

- **File cấu hình**: `~/.codeium/windsurf/mcp_config.json` (Windows: `%USERPROFILE%\.codeium\windsurf\mcp_config.json`)
- **Khác biệt quan trọng**: Với remote HTTP MCP, Windsurf Cascade yêu cầu tên trường **`serverUrl`** (không phải `url`).

#### Local (`stdio`)

macOS / Linux:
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

Windows:
```json
{
  "mcpServers": {
    "ace": {
      "command": "cmd",
      "args": ["/c", "ace", "mcp"]
    }
  }
}
```

#### Cloud (`Streamable HTTP`)

```json
{
  "mcpServers": {
    "ace-cloud": {
      "serverUrl": "https://your-ace-app.vercel.app/api/mcp",
      "headers": {
        "Authorization": "Bearer ace_your_api_token_here"
      }
    }
  }
}
```

---

## Phần 3 — Bảng đối chiếu nhanh & Kiểm tra sau cài đặt

| Client | Đường dẫn cấu hình mặc định | Trường Local (`stdio`) | Trường Cloud (`HTTP`) |
|---|---|---|---|
| **Claude Code** | `.mcp.json` / `~/.claude.json` | `command`, `args` | `type: "http"`, `url`, `headers.Authorization` |
| **Codex** | `~/.codex/config.toml` | `command`, `args` (TOML) | `url`, `bearer_token_env_var` (TOML) |
| **Cursor** | `.cursor/mcp.json` / `~/.cursor/mcp.json` | `command`, `args` | `url`, `headers.Authorization` |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` | `command`, `args` | `serverUrl`, `headers.Authorization` |

### Kiểm tra nhanh trong 30 giây

1. Mở client của bạn và kiểm tra danh sách MCP tools đã hiện đủ **6 tools**: `codebase-retrieval`, `expand-chunk`, `codebase-impact`, `agent-memory`, `detect-tasks`, `generate-commit-message` (~819 tokens cho toàn bộ `tools/list`).
2. Gửi thử một câu hỏi trong khung chat của agent:
   > *"Dùng `detect-tasks` liệt kê các lệnh chạy được trong repo này, sau đó dùng `codebase-retrieval` với `response_mode: \"skeleton\"` tìm luồng xử lý cấu hình."*
3. **Xử lý sự cố thường gặp**:
   - **`401 Unauthorized` trên Cloud/HTTP**: Kiểm tra header `Authorization: Bearer ace_...` (endpoint `/api/mcp` và `/mcp` từ chối token truyền qua query string `?token=`).
   - **`spawn ace ENOENT` trên Windows**: Đổi sang `"command": "cmd", "args": ["/c", "ace", "mcp"]` bằng lệnh `ace mcp-config <client> --platform win32 --write`.
   - **Thiếu kết quả mới sửa**: Chạy `ace doctor . --repair` hoặc `ace index .` để đồng bộ FTS5 và LanceDB.

---

## Phần 4 — Tự động đưa Context vào phiên làm việc (Lifecycle Hooks cho Claude Code)

ACE hỗ trợ cài đặt hook vòng đời phiên chạy trực tiếp qua `node` (không qua `npx`, tương thích Windows / macOS / Linux):

```bash
# 1. Cài hook SessionStart mặc định (tự bơm Working Context khi mở phiên; 0 token nếu chưa có memory)
ace memory setup-hooks .

# 2. (Tùy chọn / Opt-in) Bật thêm PreCompact để lưu rolling snapshot (git dirty files + mục tiêu gần nhất, đã scrub secret) trước khi /compact
ace memory setup-hooks . --pre-compact

# 3. Đo thực tế độ trễ (p50/p95 ms) và lượng token bơm vào phiên trước khi bật rộng rãi
ace memory benchmark-hooks . --iterations 5
```
