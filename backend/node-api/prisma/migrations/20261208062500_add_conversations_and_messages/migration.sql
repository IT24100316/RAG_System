-- CreateTable
CREATE TABLE "conversations" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" VARCHAR(255) NOT NULL,
    "summary_text" TEXT,
    "summarized_until_message_id" UUID,
    "active_request_id" UUID,
    "processing_heartbeat_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "role" VARCHAR(16) NOT NULL,
    "content" TEXT NOT NULL,
    "citations_json" JSONB,
    "status" VARCHAR(32),
    "sequence_number" INTEGER NOT NULL,
    "turn_status" VARCHAR(32) NOT NULL,
    "request_id" UUID,
    "reply_to_message_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ix_conversations_user_id" ON "conversations"("user_id");

-- CreateIndex
CREATE INDEX "ix_conversations_user_id_updated_at" ON "conversations"("user_id", "updated_at");

-- CreateIndex
CREATE INDEX "ix_messages_conversation_id" ON "messages"("conversation_id");

-- CreateIndex
CREATE INDEX "ix_messages_request_id" ON "messages"("request_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_messages_conversation_id_sequence_number" ON "messages"("conversation_id", "sequence_number");

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
