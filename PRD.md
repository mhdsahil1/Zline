# Product Requirements Document (PRD) — Zline

**Product Name:** Zline  
**Version:** v4.0 (Production Release)  
**Author:** Muhammed Sahil  
**Date:** November 2026  
**Status:** Approved / Released  

---

## 1. Executive Summary & Product Vision

### 1.1 The Problem Statement
Contemporary instant messaging systems force users to compromise between **security** and **intelligence**:
1. **Privacy-Centric Messengers (Signal, WhatsApp):** Provide end-to-end encryption (E2EE) but lack intelligent in-chat assistance. Catching up on long threads or missed group conversations requires tedious manual scrolling. Multi-device support often depends on phone number identities and complex desktop bridges.
2. **Feature-Rich Collaboration Hubs (Telegram, Discord, Slack):** Offer robust bot ecosystems and rich media tools, but store conversations in server-side plaintext, leaving user communications vulnerable to database intrusions, insider threats, and surveillance.

### 1.2 The Zline Solution
**Zline** is a modern, web-first, high-performance real-time messaging, WebRTC calling, and AI-grounded communication platform built upon a foundational tenet:
> **"Private by Design. Secure by Default. AI-Supercharged."**

Zline pairs enterprise-grade **v3.0 Multi-Device End-to-End Encryption (RSA-OAEP 2048-bit + AES-256-GCM)** with **Zino**, a built-in intelligent AI assistant powered by Platform Retrieval-Augmented Generation (RAG) and an autonomous dual-layer web research engine (**Tavily + Obscura Rust Headless Browser**). Crucially, Zline preserves zero-knowledge privacy: the central server never possesses private cryptographic keys, message plaintext, or unencrypted attachments.

---

## 2. Target Audience & User Personas

| Persona | Role / Description | Primary Needs | Key Zline Feature |
| :--- | :--- | :--- | :--- |
| **Alex — The Privacy Advocate** | Security engineer, journalist, or privacy-conscious professional | Zero-trust encryption, hardware-isolated device keys, verifiable fingerprints, self-destructing messages. | v3.0 Multi-Device E2EE, Instant Device Revocation, MongoDB TTL auto-purge. |
| **Samantha — The Engineering Lead** | Distributed team lead managing fast-paced product development | Quick summaries of missed group discussions, action item extraction, sharing code and rich documentation. | "Catch Me Up" AI Briefings, Rich OpenGraph Link Previews, 50MB Multi-File Staging. |
| **David — The Power Communicator** | Professional working across laptop, phone, and tablet | Instant cross-device message sync without re-login or plaintext compromises, fast voice note review. | QR Companion Device Pairing, 1x/1.5x/2x Variable Speed Voice Player, Mesh Group Calling. |

---

## 3. Core Functional Requirements (FR)

### FR-1: User Identity & Multi-Factor Authentication
- **1.1 Credentials Authentication:** Email and password registration with bcrypt password hashing (10 salt rounds) and account verification.
- **1.2 Social Authentication:** 1-click Google OAuth via Auth.js (NextAuth.js v4).
- **1.3 Passwordless Email OTP:** Single-use 6-digit cryptographic verification code sent via Nodemailer/SMTP with 10-minute expiry and rate-limiting.
- **1.4 QR-Code Companion Device Authentication:** Dedicated zero-password pairing flow for secondary laptops, tablets, and phones.
- **1.5 Session Management:** Secure JWT session tokens with HTTPS-only cookies and automatic renewal.

### FR-2: Cryptographic Multi-Device Messaging Engine (v3.0 E2EE)
- **2.1 Independent Device Keypairs:** Every authorized device generates an isolated 2048-bit RSA-OAEP keypair client-side via the browser's native `window.crypto.subtle` API upon first launch.
- **2.2 Local Storage Isolation:** Private keys are stored strictly in client-side **IndexedDB** (`zline-crypto-store`) and never transmitted across REST APIs or WebSockets.
- **2.3 Ephemeral Symmetric Keys:** For every message (text, media, or poll), the sender generates an ephemeral 256-bit AES-GCM session key and a unique 12-byte initialization vector (IV).
- **2.4 Multi-Recipient Key Envelopes (`keyEnvelopes`):** The ephemeral AES key is individually wrapped using RSA-OAEP with SHA-256 for:
  1. Every active, non-revoked device belonging to the recipient(s).
  2. Every other companion device belonging to the sender (ensuring instantaneous cross-device history synchronization).
- **2.5 Backward Compatibility:** Seamless automated fallback to v2.0 key unwrapping (`encAesKey` / `encAesKeyForSender`) when decrypting legacy message documents.
- **2.6 Public Key Fingerprints:** Cryptographic SHA-256 fingerprints formatted into 8 blocks of 4 hex characters displayed in settings to prevent man-in-the-middle (MITM) attacks.

### FR-3: Companion Device Onboarding & Revocation
- **3.1 Dynamic QR-Code Challenge:** Primary device renders an animated QR code containing an ephemeral pairing ID, target public key, and a 5-minute TTL challenge nonce.
- **3.2 Bi-directional Authorization:** Scanning companion signs the challenge using HMAC-SHA256 authorization tokens. The primary device reviews and approves the endpoint.
- **3.3 Real-Time Revocation:** Revoking any linked device instantly emits a `device_revoked` WebSocket signal, purges the target device's IndexedDB cryptographic store, terminates its session, and excludes its public key from future message distribution.

### FR-4: Zino AI & Platform RAG Intelligence
- **4.1 Always-Available Assistant:** Pinned Zino AI companion thread and floating launcher inside the conversation list.
- **4.2 Platform Knowledge Base (RAG):** Context-aware question answering explaining Zline's v3.0 cryptography, device linking, disappearing messages, calling, and privacy architecture.
- **4.3 Real-Time Token Streaming:** Low-latency token generation via Server-Sent Events (SSE) with support for non-streaming structured fallbacks.
- **4.4 Reasoning & Coding Capabilities:** Multi-step logical problem solving, code debugging, and syntax-highlighted responses.

### FR-5: Autonomous Real-Time Web Research
- **5.1 Intent Classification:** Autonomous query classifier detecting queries requiring live web grounding (finance, current events, research papers, weather, documentation).
- **5.2 Dual-Layer Research Engine:**
  - *Layer 1 (Tavily Discovery):* Fast search queries yielding verified URLs, domains, and semantic snippets.
  - *Layer 2 (Obscura CDP Browser):* Rust-based headless Chrome DevTools Protocol engine executing in Docker to load dynamic client-rendered JavaScript pages and extract cleaned text.
- **5.3 Transparent Source Citations:** AI responses render clickable interactive citation pills showing domain favicons, source titles, and direct URLs.
- **5.4 Multi-Stage Visual Status:** Real-time feedback indicators (*Searching*, *Browsing*, *Extracting*, *Analyzing*, *Reasoning*, *Generating*).

### FR-6: "Catch Me Up" (Zero-Knowledge AI Conversation Briefing)
- **6.1 One-Click Header Action:** An intelligent `Sparkles` action displayed in chat headers when conversations have active message history.
- **6.2 Client-Side Decrypted Context:** Recent messages are compiled client-side from already-decrypted memory, preserving server-side zero-knowledge E2EE.
- **6.3 Structured Executive Briefing:**
  - **📌 Executive Summary:** 1–2 punchy sentences summarizing the core topic.
  - **💡 Key Takeaways:** Decisions, points agreed upon, and discussion highlights.
  - **✅ Action Items & Tasks:** Identified tasks, deliverables, and assignments.
- **6.4 One-Click Export:** "Copy Briefing" button for quick clipboard sharing.

### FR-7: Disappearing Messages Lifecycle & Storage Management
- **7.1 Automated Server Auto-Purge:** Messages automatically self-destruct via MongoDB TTL index (`expireAfterSeconds: 0`), preventing indefinite storage accumulation.
- **7.2 Configurable Retention Intervals:** User-selectable per chat: **1 hour**, **6 hours**, **12 hours**, **24 hours**, **3 days**, and **7 days** (maximum retention policy).
- **7.3 Real-Time Timer Sync:** Updating disappearing timer updates both participants' interfaces in real time via Socket.IO (`timer_updated`).
- **7.4 Instant Client Query Filtering:** Expired messages are excluded immediately from query results on both frontend and backend APIs, even before MongoDB's 60-second background purge cycle executes.

### FR-8: Decrypted Plaintext Conversation History Export
- **8.1 One-Click Archive:** Dedicated download button in chat header allowing users to export their decrypted chat history.
- **8.2 Structured Plaintext Format:** Standardized `.txt` document with header metadata, ISO timestamps, participant labels, message types, and formatted text body.

### FR-9: Real-Time WebRTC Calling (Audio & Video)
- **9.1 Peer-to-Peer 1-on-1 Calling:** Low-latency WebRTC media stream traversal via STUN/TURN servers.
- **9.2 Mesh Group Calling:** Multi-participant audio and video conferencing in group chat channels.
- **9.3 In-Call Controls:** Mute microphone, disable video camera, screen sharing, and full-screen expansion.
- **9.4 Persistent Call Logs:** Call history panel tracking incoming, outgoing, and missed calls with exact duration metrics.

### FR-10: Multi-File Staging & Attachment Pipeline
- **10.1 Multi-File Selection:** Batch file selection via system file dialog or drag-and-drop.
- **10.2 Interactive Staging Bar:** Thumbnail previews for images, file-type icons for documents, audio, video, code, and archives with individual removal (`✕`) and batch clear.
- **10.3 Strict 50MB Selection Quota:** Frontend and backend validation enforcing a hard 50MB limit per selection batch with real-time feedback.
- **10.4 Granular Batch Upload Progress:** Sequential uploading with dynamic status (`Uploading file X of Y (Z%)`) and automatic client-side AES-GCM encryption before transmission.

### FR-11: Rich OpenGraph Link Previews & Clickable Hyperlinks
- **11.1 Automated URL Detection:** Plaintext messages automatically detect and convert URLs into secure clickable hyperlinks (`target="_blank" rel="noopener noreferrer"`).
- **11.2 OpenGraph Card Unfurling:** Backend endpoint `/api/link-preview` extracts website thumbnail, title, description, domain name, and favicon.
- **11.3 SSRF Defense & Rate-Limiting:** Strict validation blocking private IP ranges (`127.0.0.1`, `localhost`, `10.x.x.x`, `192.168.x.x`, `::1`) with a 4-second timeout.
- **11.4 In-Memory Client Cache:** Caches fetched previews in a client-side `Map` to prevent redundant network requests on re-render.

### FR-12: Variable Playback Speed Audio Notes
- **12.1 Interactive Waveform Player:** Animated 28-bar canvas waveform with real-time playback position tracking and click-to-seek functionality.
- **12.2 Dynamic Speed Toggle:** Integrated 1-tap pill button toggling between **1x**, **1.5x**, and **2x** playback rates with immediate `audio.playbackRate` adjustment.

### FR-13: Inline On-Demand AI Translation
- **13.1 Context Menu Action:** "Translate" option in message context action popup.
- **13.2 Automated Language Translation:** Instant client-side translation into English or Spanish via Zino AI.
- **13.3 Inline Rendering:** Translated text renders directly underneath the original message bubble with a "Dismiss" toggle.

### FR-14: Rich Messaging Controls & Collaboration
- **14.1 Interactive Polls:** Create multiple-choice polls with live percentage bars and single/multi-vote support.
- **14.2 Message Editing & Deletion:** 15-minute edit window for text messages; soft-delete ("Delete for everyone") with UI tombstone.
- **14.3 Pinning & Starring:** Pin essential messages to the conversation header; star messages for quick retrieval in the starred messages drawer.
- **14.4 Emoji Reactions:** Instant reactions (👍, ❤️, 😂, 😮, 😢, 🔥) with optimistic socket dispatch.

### FR-15: Fluid UI Customization & Accessibility
- **15.1 Draggable Sidebar:** Custom resizer handle allowing continuous width adjustment from **260px to 650px** with localStorage persistence.
- **15.2 Chat Typography Scaling:** Selectable font sizes: **Small (12px)**, **Medium (14px)**, **Large (16px)**, **Extra Large (18px)**.
- **15.3 Contact Density:** Toggles for **Compact**, **Normal**, and **Spacious** chat row heights.
- **15.4 Theme Switcher:** Animated circular theme transitions between Light and Dark mode using the View Transitions API.

### FR-16: User & Chat Privacy Architecture (v4.0)
- **16.1 Unique `@username` Handles:** Every user selects an immutable unique handle (`/^[a-z0-9_.]{3,30}$/`) used as their sole public discovery identity.
- **16.2 Username-Only Discovery:** Strict suppression of email and name searches. Public discovery queries only match `@username` handles, and search projections omit email addresses.
- **16.3 Message Requests & Acceptance:** 1-to-1 conversations initiate in `status: "pending"`. The recipient must explicitly accept the request before replying or before WebRTC calls can be initiated.
- **16.4 Call Gatekeeping:** Voice and video calls are disabled while a conversation is in `"pending"` or `"declined"` status, preventing unsolicited audio/video ringing.

---

## 4. Non-Functional Requirements (NFR)

### NFR-1: Cryptographic Zero-Knowledge Guarantee
- The server database must store strictly ciphertext blobs (`content`, `encAesKey`, `keyEnvelopes`, `iv`).
- Private keys must never be serialized or transmitted across the network under any circumstance.
- AES-GCM 128-bit authentication tags must be validated before parsing; tampering must cause hard decryption failure (fail-closed).

### NFR-2: Performance & Latency Budgets
- **WebSocket Message Latency:** < 50ms round-trip delivery for online clients.
- **WebRTC Connection Setup:** < 800ms ICE candidate exchange and media negotiation.
- **E2EE Key Generation:** < 150ms client-side RSA-OAEP 2048-bit keypair generation.
- **Initial App Load (FCP):** < 1.2s on standard broadband; Lighthouse performance score ≥ 90.

### NFR-3: Scalability & Storage Optimization
- Ephemeral media storage enforces mandatory auto-deletion at or before 7 days.
- Zero server-side accumulation of expired voice notes, images, or documents.
- WebSocket rooms sharded by unique `userId`, `chatId`, and `deviceId`.

### NFR-4: Browser Compatibility & Standards
- Fully compliant with modern Evergreen browsers (Chrome, Edge, Firefox, Safari, Brave, Arc).
- Utilizes standard W3C Web Crypto API, WebRTC 1.0, IndexedDB 3.0, and HTML5 Audio APIs.

---

## 5. Security & Threat Model

| Threat | Attack Vector | Zline Mitigation |
| :--- | :--- | :--- |
| **Database Breach** | Attacker dumps MongoDB database | Zero plaintext: all messages, media URLs, and symmetric keys are encrypted with AES-256-GCM and RSA-OAEP. Stolen data is mathematically indecipherable without local client private keys. |
| **Man-in-the-Middle (MITM)** | Intercepting proxy tampers with public keys | Public keys are bound to cryptographic SHA-256 fingerprints displayed in user settings. Users can verify out-of-band fingerprint equality. |
| **Replay Attacks** | Attacker replays expired QR pairing request | Nonces expire within 5 minutes (TTL). Server invalidates pairing IDs after single authorization attempt. |
| **SSRF via Link Preview** | Attacker sends internal/cloud metadata URLs (`http://169.254.169.254`) | Strict IP parser rejects loopback, private RFC-1918, RFC-3927, and non-HTTP/HTTPS protocols with 4s timeout. |
| **Unauthorized Device Injection** | Malicious device attempts to unwrap messages | Decryption strictly verifies that the device ID matches an authorized envelope wrapped with that device's RSA public key. |

---

## 6. Success Metrics & KPIs

1. **Decryption Reliability:** 99.99% successful client-side decryption rate across registered companion devices.
2. **AI Response Latency:** < 1.5s time-to-first-token for streamed Zino AI responses.
3. **Storage Sustainability:** 100% adherence to the 7-day maximum retention lifecycle with zero orphaned media files.
4. **Automated Test Coverage:** 100% pass rate across the 18-scenario cryptographic security test suite (`npm run test:crypto`).
