-- Auto Pilot captured replies: the full last assistant reply captured after a verified
-- completed cycle, linked to the exact orchestration unit/root/project/agent and prompt
-- hash that produced it. Content is NVARCHAR(MAX) — never silently truncated; a reply
-- that exceeds the capture safety bound is stored with Truncated=1 and logged.
IF OBJECT_ID('chat.CapturedReplies', 'U') IS NULL
BEGIN
  CREATE TABLE chat.CapturedReplies (
    ReplyId          BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_CapturedReplies PRIMARY KEY,
    AgentId          NVARCHAR(64)   NOT NULL,
    ConversationId   NVARCHAR(64)   NOT NULL,
    ProjectId        NVARCHAR(100)  NULL,
    RootId           NVARCHAR(150)  NULL,   -- orchestration root (mission) id
    UnitId           NVARCHAR(150)  NULL,   -- orchestration unit the reply answers
    TurnKey          NVARCHAR(200)  NOT NULL, -- opaque page turn identity (dedupe)
    InstructionHash  NVARCHAR(64)   NULL,   -- hash of the instruction this reply answers
    PacketStatus     NVARCHAR(30)   NULL,   -- parsed | invalid:<code> | not-a-packet | null (not attempted)
    FromAgentId      NVARCHAR(64)   NULL,   -- set when the reply was produced by a relayed/supervised send
    Content          NVARCHAR(MAX)  NOT NULL,
    ContentHash      BINARY(32)     NOT NULL,
    ContentLength    INT            NOT NULL,
    Truncated        BIT            NOT NULL CONSTRAINT DF_CapturedReplies_Truncated DEFAULT 0,
    CapturedAt       DATETIME2(3)   NOT NULL CONSTRAINT DF_CapturedReplies_CapturedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT UQ_CapturedReplies_Turn UNIQUE (ConversationId, TurnKey)
  );
  CREATE INDEX IX_CapturedReplies_Agent    ON chat.CapturedReplies (AgentId, CapturedAt DESC);
  CREATE INDEX IX_CapturedReplies_Unit     ON chat.CapturedReplies (UnitId, CapturedAt DESC);
  CREATE INDEX IX_CapturedReplies_Root     ON chat.CapturedReplies (RootId, CapturedAt DESC);
  CREATE INDEX IX_CapturedReplies_Project  ON chat.CapturedReplies (ProjectId, CapturedAt DESC);
END
GO
