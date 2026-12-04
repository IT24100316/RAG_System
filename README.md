# Advanced Agentic Text-based RAG System

> **Current Stage:** Phase 1 — Foundation and Project Setup.
> Core RAG pipelines, PDF ingestion, embeddings, and authentication will be implemented in later phases.

---

## 1. Project Overview

This project is an **Advanced Agentic Text-based Retrieval-Augmented Generation (RAG) System** built around a shared knowledge base:

- **Admin Users** manage the shared knowledge base (uploading, viewing, and deleting PDF documents, including cascading cleanup across file storage, Qdrant, and PostgreSQL).
- **Normal Users** ask questions through a chat interface and receive grounded answers with exact source document and page number references.

---

## 2. Main Features Planned

- **Phase 1 (Current):** FastAPI backend foundation, React + Vite + Tailwind + React Router frontend shell, PostgreSQL/Alembic connection setup, Qdrant client/collection configuration, health check endpoint, unit & integration test separation, and architecture documentation.
- **Later Phases:**
  - Role-based authentication (Admin & Normal User)
  - PDF upload, page-level text extraction, and semantic chunking (`ingestion/`)
  - Vector embeddings using Gemini Embedding Model stored in Qdrant
  - Agentic RAG workflows powered by LangChain, LangGraph, and Gemini LLM
  - Document and page-level source citations in the chat UI
  - Automated RAG evaluation (`evaluation/`)

---

## 3. Technology Stack

| Layer | Technologies |
|---|---|
| **Backend** | Python 3.12, FastAPI, Pydantic / pydantic-settings, SQLAlchemy, Alembic |
| **Frontend** | React, Vite, JavaScript, Tailwind CSS, React Router |
| **Databases & Storage** | PostgreSQL (app data), Qdrant (vector DB), Local File Storage (`storage/documents/`) |
| **Planned AI/ML** | Gemini LLM, Gemini Embedding Model, LangChain, LangGraph |
| **Testing & Tooling** | Pytest, HTTPX, Git & GitHub |

---

## 4. Project Structure

```text
RAG_System/
├── backend/
│   ├── alembic/                  # Alembic migration environment
│   ├── alembic.ini
│   ├── app/
│   │   ├── api/routes/health.py  # GET /api/health endpoint
│   │   ├── core/                 # Settings (config.py) and logging (logging.py)
│   │   ├── database/             # SQLAlchemy engine, SessionLocal, Base, get_db()
│   │   ├── models/               # Phase 2+ ORM models placeholder
│   │   ├── schemas/              # Pydantic response/error schemas
│   │   ├── services/             # health_service.py, qdrant_service.py
│   │   ├── repositories/         # Phase 2+ DB repositories placeholder
│   │   └── main.py               # FastAPI app entry point & CORS/error handlers
│   ├── tests/
│   │   ├── unit/                 # Fast unit tests (no DB/Qdrant needed)
│   │   └── integration/          # Optional live PostgreSQL & Qdrant connection tests
│   ├── pytest.ini
│   ├── requirements.txt
│   └── .env.example
├── frontend/                     # React + Vite (JS) + Tailwind CSS + React Router
├── ingestion/                    # Planned Phase 2 PDF parsing & chunking
├── evaluation/                   # Planned RAG evaluation scripts
├── storage/documents/            # Local storage for uploaded PDFs
├── docs/
│   ├── architecture.md           # System architecture & Mermaid diagram
│   └── database-design.md        # Planned schema roadmap
├── .env.example
├── .gitignore
└── README.md
```

---

## 5. Prerequisites (Windows)

Make sure you have the following installed:
- **Python 3.12+** (`python --version`)
- **Node.js 20+ & npm** (`node --version`, `npm --version`)
- **Git** (`git --version`)
- **PostgreSQL** (local Windows installer — see Section 8)
- **Qdrant** standalone Windows binary (no Docker required — see Section 9)

---

## 6. Environment Variable Setup (Windows PowerShell)

Never commit real `.env` files or credentials to Git. Create local `.env` files from the provided templates:

```powershell
# From the repository root (RAG_System\)
Copy-Item .env.example .env
Copy-Item backend\.env.example backend\.env
Copy-Item frontend\.env.example frontend\.env
```

Key variables to review in `backend\.env`:
- `DATABASE_URL` — PostgreSQL connection string, e.g. `postgresql+psycopg://postgres:YOUR_PASSWORD@localhost:5432/rag_system`
- `QDRANT_HOST` / `QDRANT_PORT` — Local Qdrant address (default `localhost` and `6333`)
- `QDRANT_COLLECTION_NAME` — Planned collection name (`document_chunks`)
- `BACKEND_CORS_ORIGINS` — Allowed frontend origins (`http://localhost:5173,http://127.0.0.1:5173`)

Key variable in `frontend\.env`:
- `VITE_API_BASE_URL` — Backend URL (default `http://127.0.0.1:8000`)

---

## 7. Local Setup & Running the Application (Windows PowerShell)

### A. Backend Setup & Run

```powershell
# 1. Open PowerShell in the backend directory
cd backend

# 2. Create a Python virtual environment
python -m venv .venv

# 3. Activate the virtual environment
.\.venv\Scripts\Activate.ps1

# 4. Install dependencies
pip install -r requirements.txt

# 5. Start the FastAPI development server
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

Once running, open:
- Health Check: `http://127.0.0.1:8000/api/health`
- Interactive API Docs (Swagger UI): `http://127.0.0.1:8000/docs`

> Note: If PowerShell blocks script execution on `Activate.ps1`, run:
> `Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser`

### B. Frontend Setup & Run

Open a **second** PowerShell terminal:

```powershell
# 1. Navigate to the frontend directory
cd frontend

# 2. Install npm packages
npm install

# 3. Start the Vite dev server
npm run dev
```

Open `http://localhost:5173` in your browser. The top bar displays live backend connectivity, and the Home page shows individual status cards for **FastAPI Backend**, **PostgreSQL**, and **Qdrant**.

---

## 8. How to Configure PostgreSQL on Windows (No Docker)

1. Download and install PostgreSQL for Windows from the official PostgreSQL installer (EnterpriseDB).
2. Remember the password you set for the `postgres` superuser during installation (default port: `5432`).
3. Create the database `rag_system` using **pgAdmin 4** or **SQL Shell (psql)**:
   ```sql
   CREATE DATABASE rag_system;
   ```
4. Update `DATABASE_URL` in `backend\.env` with your actual PostgreSQL password:
   ```env
   DATABASE_URL=postgresql+psycopg://postgres:YOUR_PASSWORD@localhost:5432/rag_system
   ```

---

## 9. How to Run Qdrant Locally on Windows (No Docker)

1. Download the latest Windows release zip (`qdrant-x86_64-pc-windows-msvc.zip`) from the official Qdrant GitHub Releases page:
   `https://github.com/qdrant/qdrant/releases`
2. Extract `qdrant.exe` to a local folder (for example, `C:\tools\qdrant\`).
3. Run Qdrant in a PowerShell window:
   ```powershell
   cd C:\tools\qdrant
   .\qdrant.exe
   ```
4. Qdrant will start locally on:
   - REST API & Dashboard: `http://localhost:6333/dashboard`
   - gRPC: `localhost:6334`

---

## 10. How to Run Tests

From `backend\` (with `.venv` activated):

```powershell
# Run unit tests only (works WITHOUT PostgreSQL or Qdrant running)
pytest tests/unit
# Or using pytest markers:
pytest -m "not integration"

# Run optional integration tests (requires PostgreSQL & Qdrant running locally)
pytest tests/integration
```

To verify the frontend production bundle:

```powershell
cd frontend
npm run build
```

---

## 11. Architecture & Phase Documentation

- [docs/architecture.md](docs/architecture.md) — System architecture, Mermaid diagram, and future workflows
- [docs/database-design.md](docs/database-design.md) — Planned PostgreSQL & Qdrant schema design
- [docs/PHASE_1_README.md](docs/PHASE_1_README.md) — Complete summary of everything implemented, fixed, and verified in Phase 1 (Phase 2 handoff guide)
