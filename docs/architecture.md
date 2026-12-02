# System Architecture — Advanced Agentic Text-based RAG

> **Phase 1 Status:** This document defines the foundational architecture established in Phase 1 and explains how future phases (PDF ingestion, embeddings, LangChain/LangGraph agentic RAG, and authentication) will plug into it.

---

## 1. Overall Architecture

The system follows a clean, layered client–server architecture with strict separation between:
1. **Presentation Layer** (`frontend/`): React + Vite + Tailwind CSS single-page application.
2. **API & Orchestration Layer** (`backend/`): FastAPI REST backend with separated routes, schemas, services, models, and repositories.
3. **Storage & Data Layer**:
   - **PostgreSQL**: Relational application data and document metadata.
   - **Qdrant**: High-dimensional vector storage and semantic similarity search.
   - **Local File Storage** (`storage/documents/`): Raw uploaded PDF files.

```mermaid
flowchart TD
    User["Normal User & Admin (Browser)"]
    FE["React + Vite + Tailwind Frontend"]
    API["FastAPI Backend (HTTP REST API)"]
    PG["PostgreSQL (Application & Document Metadata)"]
    QD["Qdrant (Vector Embeddings & Payload Metadata)"]
    FS["Local File Storage (Original PDF Files)"]
    AI["Future Phase: LangChain + LangGraph + Gemini LLM & Embeddings"]

    User --> FE
    FE -->|"HTTP / JSON REST API"| API
    API -->|"SQLAlchemy / Alembic"| PG
    API -->|"qdrant-client"| QD
    API -->|"File I/O"| FS
    API -.->|"Phase 2+ RAG & Agentic Workflows"| AI
    AI -.->|"Semantic Search"| QD
```

---

## 2. Technology Stack & Responsibilities

### Frontend
- **React + JavaScript**: Component-based UI for Home, User Chat, and Admin Dashboard views.
- **Vite**: Fast local development server and optimized production bundler.
- **Tailwind CSS**: Utility-first styling for a clean, responsive AI application interface.
- **React Router**: Clean client-side navigation (`/`, `/chat`, `/admin`).

### Backend
- **Python 3.12 + FastAPI**: High-performance REST API framework with automatic OpenAPI docs (`/docs`) and async/sync route support.
- **Pydantic & pydantic-settings**: Strict request/response validation and `.env` configuration management.
- **SQLAlchemy**: ORM and database session management for PostgreSQL.
- **Alembic**: Schema migration tool for versioning PostgreSQL tables across phases.

### Databases & Storage
- **PostgreSQL**: Stores structured application state (users/roles, uploaded document records, processing status, chat sessions/messages in future phases).
- **Qdrant**: Stores vector embeddings of document text chunks alongside payload metadata (such as `document_id`, `file_name`, `page_number`, and `chunk_index`) for fast similarity retrieval.
- **Local File Storage (`storage/documents/`)**: Stores the original uploaded PDF files on disk.

### Planned AI/ML Stack (Phase 2+)
- **Gemini Embedding Model**: Converts document chunks and user queries into dense vector representations.
- **Gemini LLM**: Generates grounded answers from retrieved document context.
- **LangChain**: Document loading, text splitting, prompt templates, and vector store/LLM integrations.
- **LangGraph**: Stateful agentic RAG orchestration (query rewriting, retrieval grading, multi-step tool routing, fallback handling, and citation assembly).

---

## 3. Frontend–Backend Communication

- The React frontend communicates exclusively with the FastAPI backend over **HTTP REST APIs** using JSON payloads.
- During local development, the frontend runs on `http://localhost:5173` and sends requests to the backend on `http://127.0.0.1:8000` (configured via `VITE_API_BASE_URL` and allowed by FastAPI CORS middleware).
- **Phase 1 Endpoint:**
  - `GET /api/health` — Returns independent status checks for the FastAPI backend, PostgreSQL, and Qdrant without failing if an external database is offline.

---

## 4. Role of PostgreSQL vs. Qdrant

Keeping relational data in PostgreSQL and vector data in Qdrant ensures each database handles what it is best at:

| Concern | PostgreSQL | Qdrant |
|---|---|---|
| **Primary Purpose** | Source of truth for structured app data | Fast vector similarity search |
| **Stored Data** | Document metadata (filename, size, upload status, timestamps), future user accounts & chat logs | Chunk embeddings + lightweight filterable payloads (`document_id`, `page_number`, `chunk_text`) |
| **Cascade Deletion** | Deletes parent document & chunk records transactionally | Deletes all vector points matching `document_id` |
| **Migrations** | Managed via Alembic | Collection schemas managed via `qdrant-client` |

---

## 5. Future RAG Workflow Overview (Phase 2+)

1. **Query Input:** A Normal User submits a question through the React chat interface.
2. **Agentic Routing (LangGraph):** The agent analyzes the query (e.g., whether retrieval is needed, or if query reformulation improves recall).
3. **Query Embedding:** The query is converted into a vector using the Gemini Embedding Model.
4. **Vector Retrieval:** Qdrant returns the top-$k$ most relevant text chunks along with their `document_id`, document title, and `page_number`.
5. **Context Grading & Synthesis:** LangGraph checks relevance and passes verified context chunks to the Gemini LLM to generate a grounded answer.
6. **Cited Response:** The backend returns the answer together with source document names and page references for display in the UI.

---

## 6. Future User & Admin Workflows

### Admin Workflow (Knowledge Base Management)
- **Upload PDF:** Admin uploads a PDF through the Admin Dashboard -> FastAPI validates and saves the file to `storage/documents/` -> creates a record in PostgreSQL -> triggers the `ingestion/` pipeline to extract text by page, chunk it, generate Gemini embeddings, and upsert vectors to Qdrant -> updates document status in PostgreSQL.
- **View Documents:** Admin views all uploaded documents and their indexing status from PostgreSQL.
- **Delete Document:** Admin deletes a PDF -> FastAPI removes the vectors from Qdrant (filtered by `document_id`), deletes the PDF file from `storage/documents/`, and deletes the metadata record from PostgreSQL.

### Normal User Workflow (Q&A with Citations)
- **Ask Questions:** Normal users interact only with the User Chat interface (they cannot upload or delete documents).
- **View Cited Answers:** Users receive answers strictly grounded in the admin-managed knowledge base, accompanied by exact source document names and page numbers.
