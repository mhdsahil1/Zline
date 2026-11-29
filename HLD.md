# High-Level Design (HLD) — Zline

**System Name:** Zline Communication Platform  
**Architecture Version:** v4.0  
**Author:** Muhammed Sahil  
**Date:** November 2026  
**Status:** Approved / Active Architecture  

---

## 1. System Overview & Architectural Topology

Zline is designed as a distributed, high-concurrency, zero-knowledge communication platform. The system decouples **real-time bidirectional signaling (WebSockets)**, **stateless application APIs (HTTP/REST)**, **peer-to-peer media streaming (WebRTC)**, and **autonomous AI research microservices (CDP/RAG)**.

```mermaid
flowchart TD
    subgraph ClientTier ["Client Browser Tier"]
        UI["React 18 / Next.js 14 UI"]
        CryptoSubsystem["Web Crypto Engine (RSA-OAEP + AES-GCM)"]
        LocalStore[("IndexedDB: zline-crypto-store")]
        SocketClient["Socket.IO Client"]
        WebRTCClient["WebRTC PeerConnection Manager"]
        
        UI <--> CryptoSubsystem
        CryptoSubsystem <--> LocalStore
        UI <--> SocketClient
        UI <--> WebRTCClient
    end

    subgraph EdgeGateway ["Edge / Network Ingress Tier"]
        ReverseProxy["Next.js Edge Middleware / Cloudflare CDN"]
    end

    subgraph AppTier ["Application & Signaling Tier"]
        APIServer["Next.js 14 App Router API Handlers"]
        NextAuth["NextAuth.js (JWT Session Manager)"]
        SocketServer["Socket.IO Signaling Server (Node.js)"]
        
        APIServer <--> NextAuth
    end

    subgraph DataTier ["Persistence Tier"]
        MongoDB[("MongoDB Atlas (Ciphertext Envelopes + TTL Index)")]
        FileStorage["Ephemeral Media / Attachment Storage"]
    end

    subgraph AITier ["AI Intelligence & Research Tier"]
        ZinoEngine["Zino AI Orchestration Controller"]
        PlatformRAG["Platform Knowledge Base (Embeddings / RAG)"]
        NvidiaNIM["NVIDIA NIM / DeepSeek LLM Inference"]
        TavilyAPI["Tavily Search Discovery API"]
        ObscuraCDP["Obscura Rust Headless Browser (Docker CDP)"]

        ZinoEngine <--> PlatformRAG
        ZinoEngine <--> NvidiaNIM
        ZinoEngine <--> TavilyAPI
        TavilyAPI --> ObscuraCDP
    end

    %% Inter-tier connections
    ClientTier <== "HTTPS / REST" ==> EdgeGateway
    EdgeGateway <==> APIServer
    ClientTier <== "WSS (WebSockets)" ==> SocketServer
    ClientTier <== "P2P WebRTC (SRTP/DTLS)" ==> ClientTier
    
    APIServer <--> MongoDB
    APIServer <--> FileStorage
    SocketServer <--> MongoDB
    APIServer <--> ZinoEngine
```

---

## 2. Core Subsystems

### 2.1 Subsystem 1: Cryptographic Engine (v3.0 Multi-Device Key Envelopes)
The v3.0 cryptographic subsystem operates on the principle that **each physical device possesses its own cryptographic identity**. 

```mermaid
sequenceDiagram
    autonumber
    actor Alice as Alice (Sender Device A1)
    participant ClientCrypto as Web Crypto Engine
    participant IDB as IndexedDB (Private Key)
    participant API as /api/messages
    participant DB as MongoDB Atlas
    actor Bob1 as Bob (Phone B1)
    actor Bob2 as Bob (Laptop B2)
    actor Alice2 as Alice (Tablet A2)

    Note over Alice,ClientCrypto: 1. Message Preparation & Encryption
    Alice->>ClientCrypto: Input plaintext message
    ClientCrypto->>ClientCrypto: Generate ephemeral AES-256-GCM Session Key & IV
    ClientCrypto->>ClientCrypto: Encrypt payload with AES Session Key
    
    Note over Alice,API: 2. Multi-Recipient Key Wrapping
    Alice->>API: Fetch active device public keys for Bob & Alice
    API-->>Alice: Public Keys [Bob-B1, Bob-B2, Alice-A2]
    
    ClientCrypto->>ClientCrypto: Wrap AES Key with Bob-B1 RSA-OAEP Public Key
    ClientCrypto->>ClientCrypto: Wrap AES Key with Bob-B2 RSA-OAEP Public Key
    ClientCrypto->>ClientCrypto: Wrap AES Key with Alice-A2 RSA-OAEP Public Key
    
    Note over Alice,DB: 3. Dispatch Ciphertext Envelope
    Alice->>API: POST /api/messages { ciphertext, IV, keyEnvelopes: [B1, B2, A2] }
    API->>DB: Persist ciphertext envelope document
    API->>Bob1: Socket emit: receive_message
    API->>Bob2: Socket emit: receive_message
    API->>Alice2: Socket emit: receive_message
    
    Note over Bob1,IDB: 4. Independent Zero-Knowledge Decryption
    Bob1->>IDB: Retrieve local RSA-OAEP Private Key for B1
    Bob1->>ClientCrypto: Unwrap B1 KeyEnvelope using local Private Key
    ClientCrypto-->>Bob1: Recovered AES-256 Session Key
    ClientCrypto->>Bob1: Decrypt ciphertext & render plaintext
```

### 2.2 Subsystem 2: Real-Time Signaling & Presence Architecture
The real-time layer is powered by **Socket.IO** utilizing a multi-room architecture:
1. **User Room (`userId`):** Broadcasts global account events, incoming calls, unread counters, and device pairing approvals.
2. **Device Room (`deviceId`):** Routes device-specific events, such as immediate revocation commands (`device_revoked`) and companion link notifications.
3. **Chat Room (`chatId`):** Broadcasts in-conversation typing indicators, read receipts (`✓✓`), ephemeral timer updates, and live poll vote updates.
4. **Pairing Room (`pairingId`):** Short-lived room coordinating the dynamic QR code handshake between primary and companion devices.

### 2.3 Subsystem 3: WebRTC Peer-to-Peer Calling Architecture
Audio and video calling utilize **WebRTC 1.0** with peer-to-peer media transmission secured via DTLS/SRTP:

```mermaid
sequenceDiagram
    autonumber
    actor Caller as Caller (Alice)
    participant Socket as Socket.IO Signaling Server
    actor Callee as Callee (Bob)

    Caller->>Socket: emit: call_user { calleeId, offer, callType }
    Socket->>Callee: emit: incoming_call { callerId, callerName, offer }
    
    alt Bob Answers Call
        Callee->>Socket: emit: answer_call { callerId, answer }
        Socket->>Caller: emit: call_answered { answer }
        
        Caller->>Socket: emit: ice_candidate { targetId, candidate }
        Socket->>Callee: emit: ice_candidate { candidate }
        Callee->>Socket: emit: ice_candidate { targetId, candidate }
        Socket->>Caller: emit: ice_candidate { candidate }
        
        Note over Caller,Callee: Direct P2P Media Stream (DTLS / SRTP)
        Caller<== "Encrypted Audio / Video" ==>Callee
    else Bob Rejects / Misses
        Callee->>Socket: emit: reject_call { callerId }
        Socket->>Caller: emit: call_rejected
    end
```

### 2.4 Subsystem 4: Zino AI & Autonomous Research Engine
Zino provides real-time intelligent assistance using a dual-engine architecture:

```mermaid
flowchart TD
    UserQuery["User Message in Chat"] --> Classifier{"Search Intent Classifier"}
    
    Classifier -->|"Conversational / Coding / Math"| DirectLLM["Direct NVIDIA NIM Inference (Nemotron 3.5 Bolt)"]
    Classifier -->|"Platform Inquiry"| RAGLookup["Platform Knowledge Base (RAG)"]
    Classifier -->|"Real-Time Web Intelligence"| TavilySearch["Tavily Search API"]
    
    RAGLookup --> PromptAssembler["Prompt & Context Assembler"]
    DirectLLM --> PromptAssembler
    
    TavilySearch --> ResultCheck{"Dynamic Content Required?"}
    ResultCheck -->|"Static / Snippet Sufficient"| PromptAssembler
    ResultCheck -->|"Dynamic JS / Full DOM Needed"| Obscura["Obscura Rust Headless Browser (Docker CDP)"]
    
    Obscura --> CleanText["DOM Clean & Text Extractor"]
    CleanText --> PromptAssembler
    
    PromptAssembler --> LLMStream["NVIDIA NIM Streaming Inference"]
    LLMStream --> SSE["Server-Sent Events (SSE) Stream to Client"]
    SSE --> UI["Render Markdown + Source Citation Badges"]
```

### 2.5 Subsystem 5: Ephemeral Storage & Disappearing Messages Lifecycle
To prevent server storage bloat and enforce user privacy, Zline operates a strict ephemeral retention lifecycle:

```mermaid
flowchart LR
    MsgPost["Message Created in Chat"] --> TimerEval{"Evaluate Retention"}
    TimerEval -->|"User Configured (1h - 7d)"| SetTTL["Set expiresAt = now + chatTimer"]
    TimerEval -->|"Default Lifecycle"| SetMaxTTL["Set expiresAt = now + 7 days"]
    
    SetTTL --> MongoStore[("MongoDB Document Insert")]
    SetMaxTTL --> MongoStore
    
    MongoStore --> TTLIndex["MongoDB TTL Background Thread (expireAfterSeconds: 0)"]
    TTLIndex --> AutoPurge["Document Permanently Purged from Disk"]
    
    ClientQuery["Client Fetches Messages"] --> QueryFilter["Filter: expiresAt > now"]
    QueryFilter --> ClientRender["Render Active Messages Only"]
```

---

## 3. Data Models & Entity Relationship (ERD)

```mermaid
erDiagram
    User ||--o{ Device : owns
    User ||--o{ DevicePairing : initiates
    User ||--o{ Chat : participates
    User ||--o{ Message : authors
    Chat ||--o{ Message : contains
    Message ||--o{ KeyEnvelope : wraps
    User ||--o{ Call : conducts

    User {
        ObjectId _id PK
        string name
        string email
        string password
        string image
        string publicKey
        boolean isOnline
        Date lastSeen
        ObjectId[] blockedUsers
    }

    Device {
        ObjectId _id PK
        ObjectId userId FK
        string deviceId
        string deviceName
        string deviceType
        string publicKey
        string fingerprint
        boolean isVerified
        Date lastActiveAt
    }

    DevicePairing {
        ObjectId _id PK
        string pairingId
        ObjectId initiatingUserId FK
        string targetDeviceId
        string challengeNonce
        string status
        Date expiresAt
    }

    Chat {
        ObjectId _id PK
        string chatName
        boolean isGroup
        ObjectId[] users FK
        ObjectId groupAdmin FK
        ObjectId latestMessage FK
        ObjectId[] pinnedMessages FK
        int disappearingTimer
    }

    Message {
        ObjectId _id PK
        ObjectId chat FK
        ObjectId sender FK
        string type
        string content
        string fileUrl
        string fileName
        int fileSize
        string iv
        string senderDeviceId
        string cryptographicVersion
        KeyEnvelope[] keyEnvelopes
        Date expiresAt
    }

    KeyEnvelope {
        string deviceId
        ObjectId userId
        string algorithm
        string encryptedKey
    }

    Call {
        ObjectId _id PK
        ObjectId caller FK
        ObjectId[] participants FK
        string type
        string status
        int duration
        Date startedAt
    }
```

---

## 4. Scalability, Resilience & Network Boundaries

### 4.1 Horizontal Scaling of Real-Time Layer
- The Socket.IO server is stateless with respect to long-lived connections.
- Horizontal scaling across multi-node clusters is achieved using a **Redis Pub/Sub Adapter** (`@socket.io/redis-adapter`), ensuring messages emitted on Node A reach clients connected to Node B.

### 4.2 Security & Network Isolation
- **SSRF Defense:** The `/api/link-preview` route isolates the server from internal network introspection by running strict IP checks against RFC 1918 private subnets, loopback interfaces (`127.0.0.1`), and link-local addresses (`169.254.169.254`).
- **Fail-Closed Decryption:** If an AES-GCM tag or IV is tampered with, decryption fails cleanly with a cryptographic error without attempting insecure fallbacks.

---

## 5. User & Chat Privacy Architecture (v4.0)

### 5.1 Privacy Discovery State Machine

```mermaid
flowchart TD
    A["User A types search"] --> B{"Is query empty or < 2 chars?"}
    B -- Yes --> C["Return empty list (Zero directory exposure)"]
    B -- No --> D["Clean handle: strip @, lowercase, trim"]
    D --> E["Regex prefix search on username ONLY"]
    E --> F["Project: _id, name, username, image, isOnline, lastSeen"]
    F --> G["Suppress: email, password, blockedUsers, settings"]
```

### 5.2 Chat Request & Acceptance State Machine

```mermaid
stateDiagram-v2
    [*] --> Pending: User A sends first message to User B
    Pending --> Accepted: User B clicks [Accept Request]
    Pending --> Declined: User B clicks [Decline Request]
    
    state Pending {
        [*] --> RequesterPermitted
        RequesterPermitted: User A can send initial messages
        RequesterPermitted: User B message input locked
        RequesterPermitted: WebRTC audio/video calls blocked
    }
    
    state Accepted {
        [*] --> FullAccess
        FullAccess: Both users can message freely
        FullAccess: WebRTC audio/video calls enabled
    }
    
    state Declined {
        [*] --> Locked
        Locked: Both users blocked from messaging
        Locked: WebRTC calls blocked
    }
```
