<div align="center">

<a href="https://zline.vercel.app">
  <img src="./public/zline-animated.svg" alt="Zline - Private by Design. Secure by Default. AI-Supercharged." width="720" />
</a>

<br>

*A high-performance real-time messaging, WebRTC calling, and AI-grounded communication platform built with Next.js 14, Web Crypto E2EE, Socket.IO, WebRTC, Zino AI with Platform RAG, and Obscura Headless Browser.*

<br>

[![Live Demo](https://img.shields.io/badge/🚀_Live_Demo-Visit-2563EB?style=for-the-badge)](https://zline.vercel.app)
[![Version](https://img.shields.io/badge/Version-v4.0_Stable-blue?style=for-the-badge)]()
[![Privacy](https://img.shields.io/badge/Privacy-User_%26_Chat_Privacy_v4.0-purple?style=for-the-badge)]()
[![Security](https://img.shields.io/badge/E2EE-v3.0_Multi--Device_%2B_Media-green?style=for-the-badge)]()
[![Tests](https://img.shields.io/badge/Tests-109_Passing-10B981?style=for-the-badge)]()
[![License](https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge)](./LICENSE)

<br>

![Next.js](https://img.shields.io/badge/Next.js_14-000000?style=for-the-badge&logo=next.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS_v4-38BDF8?style=for-the-badge&logo=tailwindcss&logoColor=white)
![Socket.IO](https://img.shields.io/badge/Socket.IO-010101?style=for-the-badge&logo=socket.io&logoColor=white)
![WebRTC](https://img.shields.io/badge/WebRTC-333333?style=for-the-badge&logo=webrtc&logoColor=white)
![Zino AI](https://img.shields.io/badge/Zino_AI-Platform_RAG-6366F1?style=for-the-badge)
![MongoDB](https://img.shields.io/badge/MongoDB_Atlas-47A248?style=for-the-badge&logo=mongodb&logoColor=white)

</div>

---

## 🔒 What's New in v4.0: User Privacy & Chat Privacy Architecture

Zline v4.0 introduces an uncompromising **User & Chat Privacy Architecture** designed to eliminate contact harvesting, unsolicited spam, and identity exposure:

### 👤 1. Unique `@username` Handles
- **Mandatory Unique Handles**: Every user registers with a unique handle (e.g. `@alex_99`) adhering to `/^[a-z0-9_.]{3,30}$/` with reserved system handles (`admin`, `support`, `root`, `zline`, etc.) protected in `lib/username.ts`.
- **Case-Insensitive Uniqueness**: Database-level sparse unique indexing with case-insensitive MongoDB collation (`strength: 2`) and regex conflict checks guarantee no two users can claim the same handle across any casing.
- **Persistent Session Synchronization**: Claimed handles are permanently persisted in MongoDB and automatically synchronized with NextAuth JWT tokens (`lib/auth.ts` & `/api/users/settings`) so existing or OAuth users are never re-prompted after claiming a handle, while allowing updates anytime via **Settings → Handle**.
- **Dedicated Availability API**: Real-time availability checks via `GET /api/users/username/check?username=...` with instant UI debouncing.

### 🕵️ 2. Username-Only Private Discovery (Zero Contact Harvesting)
- **Email & Name Search Fully Removed**: Unlike conventional chat platforms that expose directories of users by email or full name, Zline will **NEVER** return a global user directory.
- **Handle-Only Lookup**: Users can only find someone if they know their exact or prefix `@username`.
- **Strict Data Redaction**: Search projections strictly emit `_id, name, username, image, isOnline, lastSeen`. User email addresses and sensitive credentials are completely omitted from public discovery responses.

### 📩 3. Chat Request & Acceptance Workflow ("Message Requests")
- **Pending Request State**: When User A initiates a 1-on-1 chat with User B, the conversation is marked as `status: "pending"` with `requestedBy: User A`.
- **Recipient Control**: User B receives a distinct **"Request"** badge in their sidebar and a prominent banner in the chat view:
  > *"User A wants to chat with you. Accept to reply and enable voice/video calls."*
- **Two-Way Consent**: User B must explicitly click **[Accept]** before User B can send messages or before WebRTC calls can be initiated.
- **Decline Protection**: If User B declines, the conversation is marked `status: "declined"` and messaging is locked.
- **Real-Time Signaling**: Instant Socket.IO event `chat_request_response` synchronizes acceptance and rejection across all active tabs and devices in real time.

### 📞 4. Calling Restrictions for Pending Requests
- WebRTC audio and video calls are disabled while a chat request is in `"pending"` or `"declined"` status, preventing unsolicited ringing or call spam.

### 🎨 5. Midnight Black Landing Page, Typewriter Hero & Streamlined Chat Header
- **Midnight Black Landing & Complete Dark App Theme**: Redesigned the public landing page (`app/page.tsx` & `components/landing/*`) with a unified `#000000` midnight black aesthetic, and added **Complete Dark** (`midnight`) as a selectable app theme (`Light`, `Dark`, `Complete Dark`, `System`) across Settings, Profile dropdown, chat views, and modals.
- **Typewriter Hero Heading**: Animated `TypewriterTitle` hero heading (`components/kokonutui/type-writer.tsx`) powered by `motion/react`, cycling Zline's privacy and speed pillars with reduced-motion support.
- **Consolidated Chat Options Dropdown**: Replaced the crowded row of chat header icons with quick Voice/Video call shortcuts and a clean **`⋮` (`MoreVertical`)** dropdown menu containing Search, Pinned Messages, Catch Me Up, Export Chat, Disappearing Messages Timer, Display & Sizing controls, and Block/Unblock contact actions.
- **In-App Version & About**: Added **Settings → About** (`components/SettingsPanel.tsx`) surfacing the running release (`Zline v4.0.0`), cryptographic engine (`E2EE v3.0`), and release highlights.

---

## ⚙️ Backend V2 Upgrades (Security, Reliability & Encrypted Media)

Zline's backend and real-time messaging pipeline have been upgraded across three production-hardening phases:

### 🔐 Phase 1: Backend & Socket.IO Security Hardening
- **Authenticated Socket.IO Handshakes & Events**: Standalone Socket.IO server (`socket-server/src/handlers.ts`) verifies short-lived HMAC-SHA256 auth tokens (`GET /api/auth/socket-token`), binds actions strictly to the authenticated `userId`, and ignores spoofed `senderId`, `userId`, or `callerId` fields.
- **Database-Verified Room & Key Access**: Group joins, message delivery, WebRTC call signaling, pairing room access, and `/api/devices/keys` strictly validate MongoDB `Chat` membership, `blockedUsers`, `verified`/`!isRevoked` device status, and valid RSA public JWKs (rejecting private key parameters).
- **QR Pairing & Push Privacy**: Dynamic challenge verification (`timingSafeEqualStrings`), single-use `transferToken` handoff, removed legacy unauthenticated `pages/api/socket/io.ts`, removed hardcoded secret fallbacks (`requireNextAuthSecret`), and privacy-preserving Web Push (`lib/push.ts`) that never forwards ciphertext or filenames to push providers.
- **Sliding-Window Rate Limiting**: Centralized IP & per-user sliding-window throttling (`lib/rateLimit.ts`) across messaging, pairing, auth, search, and media endpoints.

### 🔄 Phase 2: Messaging Reliability, Receipts & Offline Synchronization
- **Accurate Per-User & Group Read Receipts**: Prevents populated sender ObjectId mismatches, never marks a sender's own messages seen, respects `settings.readReceipts`, clears unread counts via private `Chat.lastReadAt`, and enforces strict monotonic status progression (`sent → delivered → seen`).
- **Cursor Pagination & Delta Recovery**: `GET /api/messages` loads the latest 50 messages with deterministic `(createdAt, _id)` cursor pagination for scrolling upward, excludes `deletedFor` messages, supports delta sync (`?since=`), and recovers missed messages, edits, reactions, and deletions across Socket.IO reconnects, `online` transitions, and tab `visibilitychange`.
- **IndexedDB Offline Outbox**: Queues failed or offline outbound messages in browser **IndexedDB** (`lib/offlineQueue.ts`) with exponential backoff + jitter and `clientMessageId` idempotency (`Message` partial unique index), preserving original E2EE `keyEnvelopes` across retries without duplicate persistence.
- **Multi-Device Key Refresh**: Automatically refreshes target device envelopes on `device_list_updated` and includes `keyEnvelopes` on `latestMessage` and `replyTo` projections.

### 📦 Phase 3: Zero-Knowledge Media Infrastructure, E2EE & Object Storage
- **Client-Side E2EE Media & Thumbnails (`lib/mediaCrypto.ts`)**: All images, voice notes, videos, and documents are encrypted in the browser **before upload** using a fresh 256-bit `AES-GCM` key wrapped into multi-device `RSA-OAEP-256` `keyEnvelopes`, alongside AES-GCM encrypted file metadata (`fileName`, `mimeType`, `originalSize`) and client-generated encrypted JPEG thumbnails.
- **Chunked & Resumable Multipart Uploads (`lib/mediaClient.ts`)**: Files `> 5 MiB` are split into `5 MiB` chunks encrypted with derived per-chunk IVs (`deriveChunkIv`) and `"ZLM1"` chunk-index AAD authentication (`buildChunkAad`), uploaded with `idempotencyKey` resume recovery and exponential-backoff chunk retries.
- **S3-Compatible Object Storage (`lib/storage.ts`)**: Replaced MongoDB Base64 storage (deprecated `/api/upload` returns `410 Gone`; `POST /api/messages` rejects `data:` payloads) with `S3StorageProvider` (AWS S3, Cloudflare R2, Backblaze B2, MinIO) supporting private buckets, short-lived SigV4 presigned PUT/GET URLs, and S3 multipart uploads, plus a private signed local-disk fallback (`LocalPrivateStorageProvider` outside `public/`).
- **Authenticated Streaming, Deletion & Expiration Lifecycle**: `/api/media/download` and `/api/media/blob` enforce session auth, chat membership, `deletedFor`/`deletedForEveryone`, and expiry before issuing short-lived URLs; `deleteForEveryone` and `POST /api/media/cleanup` purge expired and orphaned objects from storage while preserving peer access on `deleteForMe` and read compatibility for legacy Base64 attachments.

---

## 🛡️ What's New in v3.0: Multi-Device Cryptographic Messaging & Cross-Device E2EE

Zline v3.0 transforms the platform into an enterprise-grade, multi-device end-to-end encrypted communication system adhering to the core principle:
> **"One account. Multiple trusted devices. Independent cryptographic identities. End-to-end encrypted communication."**

### 🔑 Cryptographic Architecture Highlights
- 📱 **Independent Device Cryptographic Identities**: Every registered device (laptops, smartphones, tablets, browsers) generates and maintains its own isolated 2048-bit RSA-OAEP keypair. Private keys never leave the device, are never uploaded to MongoDB or WebSockets, and are stored securely using browser **IndexedDB** (`zline-crypto-store`).
- ✉️ **Multi-Recipient Key Envelopes (`keyEnvelopes`)**: Senders generate an ephemeral AES-256-GCM message key and wrap it separately for every authorized recipient device, plus the sender's own other devices. This enables seamless, instantaneous cross-device history synchronization without backend plaintext exposure.
- 📲 **Secure QR-Code Device Pairing**: Authenticate companion devices via dynamic QR codes with short-lived cryptographic nonces (5-minute TTL), single-use HMAC authorization tokens, and strict out-of-band SHA-256 fingerprint verification.
- ⚙️ **Linked Devices Management Dashboard**: Access `Settings → Security → Linked Devices` to view registered devices, inspect SHA-256 fingerprints, rename endpoints, approve companion link requests, and immediately revoke compromised devices.
- 🚫 **Real-Time Device Revocation**: Revoking a device instantly broadcasts a `device_revoked` event via Socket.IO, scrubs local cryptographic stores, logs out the revoked device, and permanently excludes its public key from future message-key distributions.
- 🔒 **Fail-Closed Security & Tamper Resistance**: Strict integrity checking prevents silent fallbacks. AES-GCM authentication tag verification rejects any tampered ciphertext, corrupted IV, or substituted key envelope.
- 🧪 **18-Scenario Automated Security Test Suite**: Comprehensive automated test script validating multi-device routing, offline queueing, key wrapping, tamper resistance, and zero-knowledge backend ciphertext storage. Run with `npm run test:crypto`.

---

## 🌟 Standout Features That Set Zline Apart

### ⚡ 1. "Catch Me Up" (Zero-Knowledge AI Conversation Briefing)
- **Instant Catch-Up**: Catch up on busy group chats or long threads in 3 seconds without scrolling through 50+ messages.
- **Client-Side Privacy Preserved**: Because messages are decrypted locally on the device, Zline securely packages recent plaintext client-side and prompts Zino AI for an executive summary:
  - **📌 Executive Summary**: 1–2 punchy sentences capturing what the discussion was about.
  - **💡 Key Takeaways**: Bulleted decisions, discussion topics, and updates.
  - **✅ Action Items & Tasks**: Actionable commitments and next steps agreed upon.
- Includes a 1-click **"Copy Briefing"** button for clipboard exporting.

### ⏳ 2. Disappearing Messages Lifecycle & Storage Management
- **Automatic Server Auto-Purge**: Messages automatically self-destruct after the chosen retention duration via MongoDB TTL indexing (`expireAfterSeconds: 0`), preventing server storage overload.
- **Configurable Per Chat**: Set retention timers for **1 hour**, **6 hours**, **12 hours**, **1 day**, **3 days**, or **7 days** (maximum retention policy).
- **Client-Side Query Filtering**: Expired messages vanish immediately from the UI, even before MongoDB's background purge thread triggers.
- **Plaintext History Export**: Users can export their full decrypted conversation history at any time before expiry as a cleanly formatted `.txt` archive via the header download button.

### 🔗 3. Rich OpenGraph Link Previews & Clickable Hyperlinks
- **Automatic Metadata Unfurling**: Shared URLs automatically render responsive OpenGraph preview cards showing the website thumbnail, title, description snippet, site name, and favicon.
- **SSRF Protection & Safe Browsing**: Backend endpoint `/api/link-preview` strictly blocks internal/private IP ranges (`localhost`, `127.0.0.1`, `10.x.x.x`, `192.168.x.x`, `::1`) with a 4-second timeout.
- **In-Memory Caching**: Link previews are cached in memory to eliminate redundant fetches during chat navigation and scrolling.

### ⏩ 4. Variable Playback Speed for Voice Messages
- **1x / 1.5x / 2x Speed**: Built-in voice player supports instant speed switching with a single tap.
- **Visual Waveform**: Audio messages render animated waveforms with seekable progress bars and exact playback timers.

### 📁 5. Multi-File Encrypted Attachments & Resumable Uploads
- **Multi-File Selection & Drag-and-Drop**: Stage and send multiple images, videos, documents, audio clips, archives, and code files simultaneously.
- **Interactive Staging Strip**: Preview staged files with individual removal (`✕`), batch clearing, size usage counters, and optional E2EE captions.
- **50MB Selection & 100MB Per-Chat Quotas**: Frontend and backend enforce configurable per-file upload limits (`MAX_UPLOAD_SIZE_MB`, default 50MB) alongside a 100MB active per-chat media cap.
- **Client-Side E2EE & Chunked Resume**: Every attachment, thumbnail, and metadata payload is AES-256-GCM encrypted client-side before uploading via presigned S3 / authenticated streaming endpoints with `idempotencyKey` multipart resume and live progress indicators (`Uploading file X of Y (Z%)`).

### 🌐 6. Inline On-Demand Message Translation
- **Instant Translation**: Tap the `...` menu on any message to translate it on the fly into English or Spanish using Zino AI.
- **Integrated Display**: Translations appear directly under the message bubble with an easy "Dismiss" toggle.

### 📐 7. Fluid UI & Sizing Customization
- **Draggable Sidebar**: Drag the vertical divider to adjust the chat list width from **260px** up to **650px** with localStorage persistence.
- **Chat Font Sizing**: Choose from **Small (12px)**, **Medium (14px)**, **Large (16px)**, or **Extra Large (18px)**.
- **Contact Density**: Toggle between **Compact**, **Normal**, and **Spacious** chat list row heights.

---

## 🚀 Core Features

### 🤖 Intelligent AI (Zino) & Autonomous Web Research
- **Zino Platform Assistant**: Custom AI assistant with built-in Platform RAG (Retrieval-Augmented Generation) providing verified answers on Zline features, cryptography, and user FAQs.
- **Low-Latency Streaming**: Real-time token streaming with server-sent events (SSE).
- **Obscura Headless Browser Engine**: Rust-based headless browser running via Chrome DevTools Protocol (CDP) in Docker to scrape and render dynamic JavaScript web pages.
- **Tavily Search Discovery**: Autonomous classification of queries requiring real-time web intelligence.
- **Interactive Source Citations**: Verified citations with titles, favicons, URLs, and snippets rendered below AI responses.
- **Multi-Stage Reasoning Indicator**: Real-time status badges (*Searching*, *Browsing*, *Extracting*, *Analyzing*, *Reasoning*, *Generating*).
- **Floating AI Launcher**: Dedicated bottom-right floating action button inside the chat list for 1-click access.

### 💬 Rich Real-Time Messaging
- **Instant Messaging**: Sub-10ms delivery latency via WebSockets (Socket.IO).
- **Live Receipts**: Typing indicators, sent (`✓`), delivered (`✓✓`), and seen (`✓✓` blue) status receipts.
- **Interactive Polls**: Create customizable multiple-choice polls with live voting tallies.
- **Emoji Reactions**: Express reactions with quick emoji pickers (👍, ❤️, 😂, 😮, 😢, 🔥).
- **Voice Messaging**: Crisp in-browser voice note recording and custom player with 1x/1.5x/2x speed controls.
- **Message Controls**: Edit sent messages with visual edit tags, pin critical messages to the chat header, or star important notes.
- **In-Chat & Global Search**: Filter messages locally within a thread or search across all chats and contacts.

### 📞 HD Audio & Video Calling
- **WebRTC Peer-to-Peer**: Direct peer connection for low-latency, crystal-clear 1-on-1 audio and video calls.
- **Mesh Group Calling**: Multi-user voice and video conferences directly inside group rooms.
- **Call Controls**: Real-time mute, camera toggling, screen sharing, and call duration logs.
- **Call History**: Dedicated calls tab with incoming, outgoing, and missed call logs.

---

## 🏗 Architecture

```
                       ┌────────────────────────────────────────────────────────────────┐
                       │                         CLIENT BROWSER                         │
                       │ Next.js 14 • React 18 • Web Crypto E2EE • IndexedDB Outbox     │
                       └───────┬──────────────────────────┬─────────────────────┬───────┘
                               │ HTTPS / REST             │ Presigned PUT/GET   │ WSS + HMAC
                               ▼                          ▼                     ▼
                 ┌───────────────────────────┐  ┌───────────────────┐  ┌──────────────────┐
                 │     Next.js API Routes    │  │  S3-Compatible    │  │ Socket.IO Server │
                 │ (Auth, Messages, Media,   │  │  Object Storage   │  │ (Auth, Rooms &   │
                 │  Cleanup & Zino AI SSE)   │  │ (Private Bucket)  │  │  WebRTC Signal)  │
                 └─────┬───────────────┬─────┘  └───────────────────┘  └──────────────────┘
                       │               │
          ┌────────────┴──────┐        ▼
          ▼                   ▼    Zino AI Engine + Tavily + Obscura CDP Browser
   MongoDB Atlas         NextAuth.js
 (Encrypted Envelopes  (JWT / OAuth / QR)
  & MediaObject Meta)
```

---

## 💻 Tech Stack

| Domain | Technology |
|---|---|
| **Framework** | [Next.js 14](https://nextjs.org/) (App Router, Server Actions, Route Handlers) |
| **Language** | [TypeScript](https://www.typescriptlang.org/) (Strict Mode) |
| **Styling** | [Tailwind CSS v4](https://tailwindcss.com/) with custom `@theme` tokens |
| **AI Intelligence** | **Zino (Zline AI)** with Built-in Platform RAG & Web Grounding |
| **Web Scraping** | [Obscura](https://github.com/h4ckf0r0day/obscura) (Rust-based CDP Headless Browser Engine) |
| **Search Engine** | [Tavily Search API](https://tavily.com/) |
| **Real-Time** | [Socket.IO](https://socket.io/) (WebSockets with HMAC handshake & DB authorization) |
| **Object Storage** | S3-Compatible (`@aws-sdk/client-s3` + presigner: AWS S3, Cloudflare R2, Backblaze B2, MinIO, or private local fallback) |
| **VoIP / Media** | [WebRTC](https://webrtc.org/) (P2P audio/video) + Chunked AES-GCM Encrypted Media Delivery |
| **Database** | [MongoDB Atlas](https://www.mongodb.com/) via Mongoose ODM (with TTL auto-purge & compound indexes) |
| **Cryptography** | Native [Web Crypto API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API) (RSA-OAEP-256 + AES-256-GCM) & IndexedDB Key/Outbox Storage |
| **Authentication** | [Auth.js / NextAuth](https://authjs.dev/) (Credentials, Google OAuth, QR Device Pairing, JWT) |
| **Components** | [Kokonut UI](https://kokonutui.com/) (TypewriterTitle, SwitchButton & Procedural Avatars), [Originkit](https://originkit.dev/) (Particle Winding Canvas), [Motion](https://motion.dev/) |

---

## 📁 Project Structure

```
zline/
├── app/
│   ├── (auth)/                  # Login, Register, OTP verification routes
│   ├── api/
│   │   ├── ai/chat/             # Zino AI streaming, Platform RAG & Obscura orchestration
│   │   ├── auth/                # NextAuth credential, session & socket-token routes
│   │   ├── calls/               # Call history & WebRTC call logging
│   │   ├── chats/               # Conversations list & Chat Request accept/decline route
│   │   ├── devices/             # Multi-device key distribution & QR pairing routes
│   │   ├── link-preview/        # OpenGraph metadata parser with SSRF protection
│   │   ├── media/               # E2EE upload (init/chunk/complete/abort), signed download, blob & cleanup
│   │   ├── messages/            # Message persistence, cursor pagination, delta sync & E2EE envelopes
│   │   ├── reactions/           # Emoji reaction handling
│   │   ├── users/               # Profile, username availability, avatar, settings & block routes
│   │   └── upload/              # Deprecated plaintext Base64 upload endpoint (410 Gone)
│   ├── chat/                    # Core responsive messaging & calling dashboard
│   ├── globals.css              # Tailwind v4 styles, custom tokens & animations
│   ├── layout.tsx               # Root layout with ThemeProvider, Auth & SEO Schema
│   ├── loading.tsx              # Originkit Particle Winding global loading stage
│   └── page.tsx                 # Midnight black product landing page
├── components/
│   ├── kokonutui/               # TypewriterTitle hero heading component
│   ├── landing/                 # Navbar, Hero, Features, Showcase, Security, About, CTA, Footer
│   ├── originkit/ui/            # Particle Winding 3D canvas engine
│   ├── AiIcon.tsx               # Brand AI Platform vector component
│   ├── CallModal.tsx            # 1-on-1 WebRTC audio/video call modal
│   ├── DevicePairingModal.tsx   # QR code companion pairing modal
│   ├── EncryptedMediaView.tsx   # Client-side E2EE media decryptor/viewer + legacy Base64 compat
│   ├── GroupCallModal.tsx       # Multi-peer group WebRTC call modal
│   ├── LinkPreviewCard.tsx      # OpenGraph rich link card with in-memory caching
│   ├── LoadingAnimation.tsx     # Reusable full-screen and inline loading states
│   ├── MessageActions.tsx       # Context actions (Reply, Copy, Translate, Pin, Star, Delete)
│   ├── SettingsPanel.tsx        # Settings (Privacy, Appearance, Security, Linked Devices, About)
│   ├── SwitchButton.tsx         # Kokonut UI animated circular theme switcher
│   ├── UserAvatar.tsx           # Multi-provider avatar renderer (URL, Kokonut, SVG)
│   ├── UsernameModal.tsx        # @username onboarding & handle editor modal
│   ├── VoicePlayer.tsx          # Waveform audio player with 1x/1.5x/2x speed controls
│   └── VoiceRecorder.tsx        # In-browser audio note recorder
├── docker-compose.obscura.yml   # Obscura Rust Headless Browser container
├── lib/
│   ├── ai/                      # AI prompts, streaming parsers, and knowledge base
│   ├── crypto.ts                # Client-side RSA-OAEP & AES-GCM multi-device cryptography
│   ├── db.ts                    # MongoDB connection pooling
│   ├── mediaAccess.ts           # Media chat-membership, block & quota guards
│   ├── mediaCleanup.ts          # Storage object deletion & expired/orphan cleanup
│   ├── mediaClient.ts           # Resumable encrypted upload & download orchestrator
│   ├── mediaCrypto.ts           # AES-256-GCM chunk/metadata E2EE & client thumbnailing
│   ├── messageSync.ts           # Monotonic receipt status, cursors & deterministic merge helpers
│   ├── models/                  # Mongoose models (User, Chat, Message, MediaObject, Device, DevicePairing)
│   ├── obscura/                 # CDP client & DOM content extractor
│   ├── offlineQueue.ts          # IndexedDB outbound message queue with exponential backoff
│   ├── push.ts                  # Privacy-preserving Web Push notifications
│   ├── rateLimit.ts             # Sliding-window IP & user rate limiter
│   ├── searchClassifier.ts      # Heuristic query intent detector
│   ├── security.ts              # Secret enforcement, HMAC signing, JWK & SSRF validation
│   ├── storage.ts               # S3-compatible & private local signed storage abstraction
│   ├── tavily.ts                # Tavily search discovery integration
│   └── username.ts              # Username normalization, regex & reserved handle rules
├── scripts/
│   ├── test-crypto-v3.ts        # 18-scenario E2EE cryptographic test suite
│   ├── test-phase1-security.ts  # 45-scenario backend & Socket.IO security test suite
│   ├── test-phase2-reliability.ts # 35-scenario messaging reliability & sync test suite
│   └── test-phase3-media.ts     # 11-scenario media encryption, S3 & cleanup test suite
├── socket-server/               # Standalone Node.js / Socket.IO signaling server
└── public/                      # Static assets, SVG logos, AI icons, service worker
```

---

## ⚙️ Environment Configuration

Copy `.env.example` to create your `.env` file:

```bash
cp .env.example .env
```

Key environment variables:

```env
# ==========================================
# Database & Core URLs
# ==========================================
MONGODB_URI=mongodb+srv://<username>:<password>@cluster.mongodb.net/zline
NEXT_PUBLIC_APP_URL=http://localhost:3000
NEXT_PUBLIC_SOCKET_URL=http://localhost:3000

# ==========================================
# Authentication (NextAuth.js)
# ==========================================
NEXTAUTH_SECRET=your-random-nextauth-secret-key-32-chars-min
NEXTAUTH_URL=http://localhost:3000

# Google OAuth (Optional)
AUTH_GOOGLE_ID=your-google-client-id.apps.googleusercontent.com
AUTH_GOOGLE_SECRET=your-google-client-secret

# ==========================================
# Zline AI (Zino)
# ==========================================
NVIDIA_API_KEY=your-nvidia-nim-api-key
NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1
NVIDIA_MODEL=nvidia/nemotron-3.5-bolt-e4b

# ==========================================
# Real-Time Search & Browser Automation
# ==========================================
TAVILY_API_KEY=your-tavily-api-key
OBSCURA_CDP_URL=http://127.0.0.1:9222

# ==========================================
# Encrypted Media Object Storage (Phase 3)
# ==========================================
# "s3" (AWS S3 / Cloudflare R2 / Backblaze B2 / MinIO) or "local" (signed private disk)
STORAGE_PROVIDER=s3
STORAGE_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
STORAGE_REGION=auto
STORAGE_BUCKET=zline-private-media
STORAGE_ACCESS_KEY_ID=your-s3-access-key
STORAGE_SECRET_ACCESS_KEY=your-s3-secret-key
STORAGE_FORCE_PATH_STYLE=false
STORAGE_SIGNED_URL_TTL_SECONDS=60
MAX_UPLOAD_SIZE_MB=50
CRON_SECRET=your-random-cron-secret-32-chars-min
```

---

## 🚀 Getting Started

### 1. Clone & Install Dependencies
```bash
git clone https://github.com/mhdsahil1/zline.git
cd zline
npm install
```

### 2. Run Verification Suites
Verify cryptography, backend/socket security, messaging reliability, and encrypted media delivery:
```bash
npm run test:crypto
npx tsx scripts/test-phase1-security.ts
npx tsx scripts/test-phase2-reliability.ts
npx tsx scripts/test-phase3-media.ts
```
*Expected: 18/18 crypto, 45/45 Phase 1, 35/35 Phase 2, and 11/11 Phase 3 passing.*

### 3. Start the Next.js Development Server
```bash
npm run dev
```
Open [http://localhost:3000](http://localhost:3000) in your browser.

### 4. Build for Production
```bash
npm run build
npm run start
```

---

## 🧪 Security & Verification Testing

Zline includes four automated verification suites covering cryptography, backend authorization, messaging reliability, and encrypted media storage:

| Suite | Command | Coverage | Result |
|---|---|---|---|
| **E2EE v3.0 Crypto** | `npm run test:crypto` | Key wrapping, companion pairing, revocation, tamper detection, v2 compat | **18 passed** |
| **Phase 1 Security** | `npx tsx scripts/test-phase1-security.ts` | Socket.IO HMAC auth, room/key access control, QR pairing, push privacy, WebRTC auth | **45 passed** |
| **Phase 2 Reliability** | `npx tsx scripts/test-phase2-reliability.ts` | Group/private receipts, cursor pagination, delta sync, IndexedDB outbox & idempotency | **35 passed** |
| **Phase 3 Media** | `npx tsx scripts/test-phase3-media.ts` | Client media/chunk E2EE, S3 & private disk storage, multipart resume, deletion/expiry cleanup | **11 passed** |

---

## 📜 License

Distributed under the **MIT License**. See [`LICENSE`](./LICENSE) for more information.

---

<div align="center">

**Zline • Private by Design. Secure by Default.**

Made with ❤️ by [Muhammed Sahil](https://github.com/mhdsahil1) and contributors.

</div>
