# Panduan Setup Google Flow MCP di Windows (Antigravity Desktop & Gemini Web App)

Panduan ini disiapkan khusus untuk instalasi pada PC Windows 10/11 dengan lokasi:

- **Repositori:** `D:\Tools\flow-mcp`
- **Folder Output Media:** `D:\Projects\flow-mcp-out\<project>`
- **HTTPS Tunnel (Remote):** **Tailscale Funnel** (`https://<nama-pc>.<tailnet>.ts.net/mcp`)

---

## Prasyarat di Windows

1. **Node.js 22 LTS** atau lebih baru (`node --version`)
2. **Git for Windows** & **Google Chrome**
3. **Tailscale untuk Windows** (khusus jika ingin menghubungkan ke **Gemini Web App** atau **Antigravity Cloud/Remote**) — pastikan **Funnel** diaktifkan di [Tailscale Admin Console → Access Controls](https://login.tailscale.com/admin/acls).
4. *(Opsional)* **FFmpeg** (`winget install Gyan.FFmpeg`) hanya jika ingin menggabungkan klip video atau menambahkan narasi/musik.

---

## Tahap 1 — Instalasi di `D:\Tools\flow-mcp`

Buka **PowerShell** dan jalankan:

```powershell
mkdir D:\Tools -Force | Out-Null
cd D:\Tools
git clone https://github.com/pensilcoid/flow-mcp.git
cd D:\Tools\flow-mcp
powershell -ExecutionPolicy Bypass -File .\scripts\setup-antigravity-windows.ps1
```

Skrip di atas secara otomatis:
- Memeriksa Node.js, Chrome, dan Tailscale.
- Membuat folder output `D:\Projects\flow-mcp-out` dan menyetel `FLOW_MCP_OUTPUT`.
- Menjalankan `npm install` dan `npm run build`.
- Menambahkan server `"google-flow"` ke `%USERPROFILE%\.gemini\config\mcp_config.json` tanpa menimpa server MCP lain yang sudah terpasang.

---

## Tahap 2 — Login ke Google Flow (Sekali Saja)

1. Buka folder `D:\Tools\flow-mcp` di File Explorer.
2. Klik dua kali **`Flow Login.cmd`** (atau jalankan `npm run login`).
3. Jendela Chrome khusus akan terbuka (profil terpisah di `%USERPROFILE%\.flow-mcp\chrome-profile`, tidak menyentuh Chrome harian Anda).
4. Login secara manual ke akun Google Anda, buka atau buat satu project di `flow.google.com`, lalu **biarkan jendela Chrome tetap terbuka** (jangan tutup atau sleep PC saat dipakai).

---

## Tahap 3 — Menghubungkan ke Antigravity Desktop App (Lokal `stdio`)

1. Buka **Antigravity Desktop App** (restart jika sebelumnya sudah berjalan).
2. Pastikan **Settings → General → Interface Layout** disetel ke **Software Engineering**.
3. Buka sidebar **Plugins → Installed → MCP Servers** — pastikan `google-flow` terdaftar dan aktif.
4. Uji di chat baru dengan mengetik:
   > *"Check my Flow session"*
5. Agen akan memanggil `flow_status`, menampilkan paket & sisa kredit Google Flow Anda, dan setiap gambar/video yang dihasilkan akan tersimpan otomatis di `D:\Projects\flow-mcp-out\<project>\`.

---

## Tahap 4 — Menghubungkan ke Gemini Web App & Antigravity Cloud (Remote `Streamable HTTP` + OAuth 2.1)

Panel lokal *Flow Studio* (`127.0.0.1:8787`) **tetap privat** di PC Anda. Untuk akses jarak jauh yang aman, gunakan gateway MCP khusus pada port **`8788`** yang sudah dilengkapi autentikasi **OAuth 2.1 + PKCE + Dynamic Client Registration (DCR)** serta tautan unduhan media bertanda tangan (`/files/<token>`).

### 4.1 Jalankan Gateway & Tailscale Funnel

1. Klik dua kali **`Flow HTTP Gateway.cmd`** di `D:\Tools\flow-mcp`.
2. Terminal akan otomatis menjalankan `tailscale funnel --bg 8788` dan menampilkan:
   - **Local MCP Endpoint:** `http://127.0.0.1:8788/mcp`
   - **OAuth Gateway PIN:** (8 karakter, disimpan di `%USERPROFILE%\.flow-mcp\gateway-pin.txt`)
   - **URL Publik Tailscale Funnel:** `https://<nama-pc>.<tailnet>.ts.net/mcp`

> **Catatan keamanan:** Jangan bagikan OAuth Gateway PIN maupun file `%USERPROFILE%\.flow-mcp\bearer-token.txt` kepada orang lain. Untuk mematikan akses publik kapan saja, jalankan `tailscale funnel off`.

### 4.2 Sambungkan ke Gemini Web App (`gemini.google.com`)

1. Buka [gemini.google.com](https://gemini.google.com) di browser (akun Google Personal, *Keep Activity / History* aktif, bahasa Inggris — fitur Custom Connected Apps bergantung ketersediaan akun/region Google).
2. Masuk ke **Settings → Connected Apps** (atau **Customize → Connectors** / **Personal Intelligence → Connected Apps**).
3. Di bagian **Custom apps**, klik **Add a custom app** (atau **`+ Custom`**).
4. Masukkan **MCP Server URL**:
   ```text
   https://<nama-pc>.<tailnet>.ts.net/mcp
   ```
5. Biarkan *Advanced features* kosong (gateway sudah mendukung *Dynamic Client Registration*), lalu klik **Next**.
6. Browser akan diarahkan ke halaman persetujuan **Authorize Google Flow MCP** — masukkan **OAuth Gateway PIN** yang tampil di terminal Windows, lalu klik **Approve Access**.
7. Di chat biasa (bukan *Temporary Chat*), ketik `@` lalu pilih aplikasi Google Flow MCP Anda dan coba perintah:
   > *"@Google Flow check my Flow session"*

Saat gambar atau video selesai dibuat, respons tool akan menyertakan **path lokal Windows** (`D:\Projects\flow-mcp-out\<project>\...`) sekaligus **`download_url` HTTPS bertanda tangan** (berlaku 24 jam) agar Anda dapat langsung melihat atau mengunduh hasilnya dari browser maupun HP.

### 4.3 Sambungkan ke Antigravity Web / Remote (Opsional)

Di **Plugins → Add → Add MCP server → `+ Custom`** (atau `mcp_config.json`), tambahkan URL yang sama:

```json
{
  "mcpServers": {
    "google-flow-remote": {
      "url": "https://<nama-pc>.<tailnet>.ts.net/mcp"
    }
  }
}
```

Lalu klik **Authenticate** pada daftar MCP Servers dan masukkan **OAuth Gateway PIN** Anda.

---

## Ringkasan Port & Environment Variables

| Variabel / Port | Default | Fungsi |
| :--- | :--- | :--- |
| `FLOW_MCP_OUTPUT` | `D:\Projects\flow-mcp-out` (via skrip Windows) | Folder penyimpanan hasil gambar/video |
| `FLOW_MCP_CDP_PORT` | `9333` | Port lokal Chrome DevTools Protocol (hanya `127.0.0.1`) |
| `FLOW_MCP_PORT` | `8787` | Port lokal Flow Studio & Owner Core (hanya `127.0.0.1`, **jangan diekspos**) |
| `FLOW_MCP_HTTP_PORT` | `8788` | Port gateway Streamable HTTP + OAuth 2.1 (diteruskan oleh Tailscale Funnel) |
| `FLOW_MCP_PIN` | Auto-generated di `%USERPROFILE%\.flow-mcp\gateway-pin.txt` | PIN persetujuan saat login OAuth 2.1 |
| `FLOW_MCP_PUBLIC_URL` | Otomatis dari header Tailscale (`Host` / `X-Forwarded-Proto`) | Override URL publik jika memakai reverse proxy lain |
