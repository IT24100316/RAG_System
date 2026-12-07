from contextlib import asynccontextmanager
import logging
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.routes.agent import router as agent_router
from app.api.routes.auth import router as auth_router
from app.api.routes.chat import router as chat_router
from app.api.routes.documents import router as documents_router
from app.api.routes.health import router as health_router
from app.api.routes.internal_ai import router as internal_ai_router
from app.api.routes.internal_documents import router as internal_documents_router
from app.core.config import get_settings
from app.core.logging import setup_logging
from app.database.session import SessionLocal
from app.repositories.document_repository import DocumentRepository

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(_: FastAPI):
    """Ensure storage directory exists, recover stale uploads/processing jobs, and log startup."""
    settings = get_settings()
    Path(settings.STORAGE_DIR).mkdir(parents=True, exist_ok=True)
    logger.info("Starting %s (%s)", settings.APP_NAME, settings.APP_ENV)

    db = SessionLocal()
    try:
        stale_uploading = DocumentRepository.mark_stale_uploading_as_failed(
            db,
            timeout_minutes=settings.STALE_UPLOADING_TIMEOUT_MINUTES,
        )
        stale_processing = DocumentRepository.mark_stale_processing_as_failed(
            db,
            timeout_minutes=settings.STALE_PROCESSING_TIMEOUT_MINUTES,
        )
        if stale_uploading or stale_processing:
            logger.warning(
                "Startup recovery marked %d stale uploading and %d stale processing document(s) as failed.",
                len(stale_uploading),
                len(stale_processing),
            )
    except Exception as exc:
        logger.warning("Startup stale-document recovery skipped (DB unreachable): %s", exc)
    finally:
        db.close()

    yield
    logger.info("Shutting down %s", settings.APP_NAME)


def create_app() -> FastAPI:
    """Create and configure the FastAPI application instance."""
    settings = get_settings()
    setup_logging(settings.LOG_LEVEL)

    app = FastAPI(
        title=settings.APP_NAME,
        version=settings.APP_VERSION,
        debug=settings.DEBUG,
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.BACKEND_CORS_ORIGINS,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.exception_handler(HTTPException)
    async def http_exception_handler(_: Request, exc: HTTPException) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={"detail": exc.detail, "status_code": exc.status_code},
            headers=exc.headers,
        )

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(_: Request, exc: Exception) -> JSONResponse:
        logger.exception("Unhandled application error: %s", exc)
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content={
                "detail": "An internal server error occurred.",
                "status_code": status.HTTP_500_INTERNAL_SERVER_ERROR,
            },
        )

    app.include_router(health_router, prefix="/api")
    app.include_router(auth_router, prefix="/api")
    app.include_router(documents_router, prefix="/api")
    app.include_router(chat_router, prefix="/api")
    app.include_router(agent_router, prefix="/api")
    app.include_router(internal_documents_router)
    app.include_router(internal_ai_router)

    return app


app = create_app()
