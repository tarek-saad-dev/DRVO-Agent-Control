-- DRVO_AgentControl - migration 001: phase-1 tables (agents, projects, conversations, messages,
-- execution runs and cycles, commands, runtime state, tasks, decisions, summaries, checkpoints,
-- attachments, activity events, settings, sync receipts).
-- Times are UTC (DATETIME2(3)). External ids from the extension / ChatGPT are kept as NVARCHAR keys.
-- Batches are separated by lines that contain only GO.

IF SCHEMA_ID('core') IS NULL EXEC('CREATE SCHEMA core');
IF SCHEMA_ID('chat') IS NULL EXEC('CREATE SCHEMA chat');
IF SCHEMA_ID('work') IS NULL EXEC('CREATE SCHEMA work');
IF SCHEMA_ID('memory') IS NULL EXEC('CREATE SCHEMA memory');
IF SCHEMA_ID('audit') IS NULL EXEC('CREATE SCHEMA audit');
GO

CREATE TABLE core.Organizations (
  OrganizationId UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_Organizations PRIMARY KEY,
  Name           NVARCHAR(200)    NOT NULL,
  Status         TINYINT          NOT NULL CONSTRAINT DF_Organizations_Status DEFAULT 1,
  CreatedAt      DATETIME2(3)     NOT NULL CONSTRAINT DF_Organizations_CreatedAt DEFAULT SYSUTCDATETIME()
);
INSERT core.Organizations (OrganizationId, Name) VALUES ('00000000-0000-0000-0000-000000000001', N'DRVO Tech');

CREATE TABLE core.Users (
  UserId         UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_Users PRIMARY KEY CONSTRAINT DF_Users_Id DEFAULT NEWID(),
  OrganizationId UNIQUEIDENTIFIER NOT NULL CONSTRAINT FK_Users_Org REFERENCES core.Organizations (OrganizationId),
  Name           NVARCHAR(200)    NOT NULL,
  Email          NVARCHAR(256)    NULL,
  Status         TINYINT          NOT NULL CONSTRAINT DF_Users_Status DEFAULT 1,
  CreatedAt      DATETIME2(3)     NOT NULL CONSTRAINT DF_Users_CreatedAt DEFAULT SYSUTCDATETIME()
);
INSERT core.Users (OrganizationId, Name) VALUES ('00000000-0000-0000-0000-000000000001', N'Local operator');

CREATE TABLE core.Projects (
  ProjectId      NVARCHAR(100)    NOT NULL CONSTRAINT PK_Projects PRIMARY KEY,
  OrganizationId UNIQUEIDENTIFIER NOT NULL CONSTRAINT FK_Projects_Org REFERENCES core.Organizations (OrganizationId)
                                  CONSTRAINT DF_Projects_Org DEFAULT '00000000-0000-0000-0000-000000000001',
  Name           NVARCHAR(200)    NOT NULL,
  Description    NVARCHAR(MAX)    NULL,
  Instructions   NVARCHAR(MAX)    NULL,
  Status         NVARCHAR(30)     NOT NULL CONSTRAINT DF_Projects_Status DEFAULT N'active',
  Priority       TINYINT          NULL,
  IsMock         BIT              NOT NULL CONSTRAINT DF_Projects_IsMock DEFAULT 0,
  CreatedAt      DATETIME2(3)     NOT NULL CONSTRAINT DF_Projects_CreatedAt DEFAULT SYSUTCDATETIME(),
  UpdatedAt      DATETIME2(3)     NOT NULL CONSTRAINT DF_Projects_UpdatedAt DEFAULT SYSUTCDATETIME(),
  RowVersion     ROWVERSION
);

CREATE TABLE core.Agents (
  AgentId           NVARCHAR(64)  NOT NULL CONSTRAINT PK_Agents PRIMARY KEY,
  ProjectId         NVARCHAR(100) NOT NULL CONSTRAINT FK_Agents_Project REFERENCES core.Projects (ProjectId),
  SupervisorId      NVARCHAR(64)  NULL,
  Name              NVARCHAR(200) NOT NULL,
  Role              NVARCHAR(30)  NULL,
  Instructions      NVARCHAR(MAX) NULL,
  Provider          NVARCHAR(30)  NOT NULL CONSTRAINT DF_Agents_Provider DEFAULT N'chatgpt',
  Model             NVARCHAR(100) NULL,
  Environment       NVARCHAR(20)  NULL,
  Status            NVARCHAR(30)  NULL,
  ReviewReason      NVARCHAR(500) NULL,
  ConversationId    NVARCHAR(64)  NULL,
  ProfileInstanceId NVARCHAR(64)  NULL,
  IsDeleted         BIT           NOT NULL CONSTRAINT DF_Agents_IsDeleted DEFAULT 0,
  CreatedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_Agents_CreatedAt DEFAULT SYSUTCDATETIME(),
  UpdatedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_Agents_UpdatedAt DEFAULT SYSUTCDATETIME(),
  RowVersion        ROWVERSION
);
CREATE INDEX IX_Agents_Project ON core.Agents (ProjectId, IsDeleted);

CREATE TABLE core.Settings (
  SettingKey NVARCHAR(100) NOT NULL CONSTRAINT PK_Settings PRIMARY KEY,
  Value      NVARCHAR(MAX) NOT NULL,
  UpdatedAt  DATETIME2(3)  NOT NULL CONSTRAINT DF_Settings_UpdatedAt DEFAULT SYSUTCDATETIME()
);
GO

CREATE TABLE chat.Conversations (
  ConversationId         NVARCHAR(64)  NOT NULL CONSTRAINT PK_Conversations PRIMARY KEY,
  Provider               NVARCHAR(30)  NOT NULL CONSTRAINT DF_Conversations_Provider DEFAULT N'chatgpt',
  AgentId                NVARCHAR(64)  NOT NULL CONSTRAINT FK_Conversations_Agent REFERENCES core.Agents (AgentId),
  ProjectId              NVARCHAR(100) NULL CONSTRAINT FK_Conversations_Project REFERENCES core.Projects (ProjectId),
  PreviousConversationId NVARCHAR(64)  NULL CONSTRAINT FK_Conversations_Previous REFERENCES chat.Conversations (ConversationId),
  Title                  NVARCHAR(300) NULL,
  Url                    NVARCHAR(400) NOT NULL,
  Status                 NVARCHAR(20)  NOT NULL CONSTRAINT DF_Conversations_Status DEFAULT N'active',
  EndedReason            NVARCHAR(40)  NULL,
  CreatedAt              DATETIME2(3)  NOT NULL CONSTRAINT DF_Conversations_CreatedAt DEFAULT SYSUTCDATETIME(),
  LastActivityAt         DATETIME2(3)  NULL,
  EndedAt                DATETIME2(3)  NULL
);
CREATE INDEX IX_Conversations_Agent ON chat.Conversations (AgentId, Status);

CREATE TABLE chat.Messages (
  MessageId         BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Messages PRIMARY KEY,
  ConversationId    NVARCHAR(64)  NOT NULL CONSTRAINT FK_Messages_Conversation REFERENCES chat.Conversations (ConversationId),
  AgentId           NVARCHAR(64)  NOT NULL CONSTRAINT FK_Messages_Agent REFERENCES core.Agents (AgentId),
  ClientKey         NVARCHAR(200) NOT NULL,
  ExternalMessageId NVARCHAR(100) NULL,
  SequenceNumber    INT           NOT NULL,
  Role              TINYINT       NOT NULL, -- 1 user, 2 assistant, 3 system
  Content           NVARCHAR(MAX) NOT NULL,
  ContentHash       BINARY(32)    NOT NULL,
  ContentLength     INT           NOT NULL,
  Source            NVARCHAR(20)  NOT NULL, -- drvo-send | cycle | rollover | manual | import
  CreatedAt         DATETIME2(3)  NOT NULL,
  ImportedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_Messages_ImportedAt DEFAULT SYSUTCDATETIME(),
  CONSTRAINT UQ_Messages_ClientKey UNIQUE (ConversationId, ClientKey),
  CONSTRAINT UQ_Messages_Sequence UNIQUE (ConversationId, SequenceNumber)
);
CREATE UNIQUE INDEX UX_Messages_External ON chat.Messages (ConversationId, ExternalMessageId) WHERE ExternalMessageId IS NOT NULL;
CREATE INDEX IX_Messages_Agent ON chat.Messages (AgentId, MessageId DESC) INCLUDE (Role, ConversationId);

CREATE TABLE chat.Attachments (
  AttachmentId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Attachments PRIMARY KEY,
  MessageId    BIGINT        NULL CONSTRAINT FK_Attachments_Message REFERENCES chat.Messages (MessageId),
  AgentId      NVARCHAR(64)  NULL CONSTRAINT FK_Attachments_Agent REFERENCES core.Agents (AgentId),
  FileName     NVARCHAR(260) NOT NULL,
  MimeType     NVARCHAR(100) NULL,
  SizeBytes    BIGINT        NOT NULL,
  StorageKey   NVARCHAR(300) NOT NULL,
  ContentHash  BINARY(32)    NOT NULL,
  CreatedAt    DATETIME2(3)  NOT NULL CONSTRAINT DF_Attachments_CreatedAt DEFAULT SYSUTCDATETIME()
);
CREATE INDEX IX_Attachments_Hash ON chat.Attachments (ContentHash);
GO

CREATE TABLE work.ExecutionRuns (
  RunId           NVARCHAR(120) NOT NULL CONSTRAINT PK_ExecutionRuns PRIMARY KEY,
  AgentId         NVARCHAR(64)  NOT NULL CONSTRAINT FK_Runs_Agent REFERENCES core.Agents (AgentId),
  ConversationId  NVARCHAR(64)  NULL,
  Mode            NVARCHAR(20)  NULL,
  Prompt          NVARCHAR(4000) NULL,
  MaxCycles       INT           NULL,
  CompletedCycles INT           NOT NULL CONSTRAINT DF_Runs_Cycles DEFAULT 0,
  Continuations   INT           NOT NULL CONSTRAINT DF_Runs_Continuations DEFAULT 0,
  Rollovers       INT           NOT NULL CONSTRAINT DF_Runs_Rollovers DEFAULT 0,
  Status          NVARCHAR(20)  NOT NULL,
  Phase           NVARCHAR(30)  NULL,
  StopReason      NVARCHAR(40)  NULL,
  StartedAt       DATETIME2(3)  NOT NULL,
  FinishedAt      DATETIME2(3)  NULL,
  UpdatedAt       DATETIME2(3)  NOT NULL CONSTRAINT DF_Runs_UpdatedAt DEFAULT SYSUTCDATETIME(),
  RowVersion      ROWVERSION
);
CREATE INDEX IX_Runs_Agent ON work.ExecutionRuns (AgentId, StartedAt DESC);

CREATE TABLE work.ExecutionCycles (
  CycleId        BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ExecutionCycles PRIMARY KEY,
  RunId          NVARCHAR(120) NOT NULL CONSTRAINT FK_Cycles_Run REFERENCES work.ExecutionRuns (RunId),
  CycleNumber    INT           NOT NULL,
  ConversationId NVARCHAR(64)  NULL,
  Status         NVARCHAR(20)  NOT NULL,
  StartedAt      DATETIME2(3)  NULL,
  CompletedAt    DATETIME2(3)  NULL,
  CONSTRAINT UQ_Cycles_RunNumber UNIQUE (RunId, CycleNumber)
);

CREATE TABLE work.Commands (
  CommandId        BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Commands PRIMARY KEY,
  IdempotencyKey   NVARCHAR(200) NOT NULL CONSTRAINT UQ_Commands_Key UNIQUE,
  AgentId          NVARCHAR(64)  NOT NULL CONSTRAINT FK_Commands_Agent REFERENCES core.Agents (AgentId),
  ConversationId   NVARCHAR(64)  NULL,
  RunId            NVARCHAR(120) NULL,
  Kind             NVARCHAR(20)  NOT NULL, -- prompt | handover
  Source           NVARCHAR(20)  NULL,     -- operator | auto | rollover
  MessageId        BIGINT        NULL CONSTRAINT FK_Commands_Message REFERENCES chat.Messages (MessageId),
  SubmissionStatus NVARCHAR(20)  NOT NULL, -- verified | failed | unknown
  ErrorCode        NVARCHAR(60)  NULL,
  Evidence         NVARCHAR(MAX) NULL,
  AttemptedAt      DATETIME2(3)  NOT NULL,
  VerifiedAt       DATETIME2(3)  NULL
);
CREATE INDEX IX_Commands_Agent ON work.Commands (AgentId, AttemptedAt DESC);

CREATE TABLE work.AgentRuntimeState (
  AgentId          NVARCHAR(64)  NOT NULL CONSTRAINT PK_AgentRuntimeState PRIMARY KEY
                                 CONSTRAINT FK_RuntimeState_Agent REFERENCES core.Agents (AgentId),
  ConversationId   NVARCHAR(64)  NULL,
  ActiveRunId      NVARCHAR(120) NULL,
  ConnectionStatus NVARCHAR(30)  NULL,
  ReadinessStatus  NVARCHAR(20)  NULL,
  ReadinessReason  NVARCHAR(60)  NULL,
  ExecutionStatus  NVARCHAR(30)  NULL,
  LastObservedAt   DATETIME2(3)  NULL,
  StateRevision    INT           NOT NULL CONSTRAINT DF_RuntimeState_Revision DEFAULT 0,
  UpdatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_RuntimeState_UpdatedAt DEFAULT SYSUTCDATETIME(),
  RowVersion       ROWVERSION
);

CREATE TABLE work.Tasks (
  TaskId          NVARCHAR(150) NOT NULL CONSTRAINT PK_Tasks PRIMARY KEY,
  ProjectId       NVARCHAR(100) NULL,
  ParentTaskId    NVARCHAR(150) NULL,
  AssignedAgentId NVARCHAR(64)  NULL,
  SupervisorId    NVARCHAR(64)  NULL,
  Kind            NVARCHAR(20)  NULL,
  Title           NVARCHAR(400) NULL,
  Status          NVARCHAR(40)  NULL,
  Criteria        NVARCHAR(MAX) NULL, -- JSON
  Data            NVARCHAR(MAX) NULL, -- JSON: requirements, refs, tests, blockers
  CreatedAt       DATETIME2(3)  NULL,
  UpdatedAt       DATETIME2(3)  NOT NULL CONSTRAINT DF_Tasks_UpdatedAt DEFAULT SYSUTCDATETIME()
);
CREATE INDEX IX_Tasks_Project ON work.Tasks (ProjectId, Status);
GO

CREATE TABLE memory.AgentCheckpoints (
  CheckpointId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AgentCheckpoints PRIMARY KEY,
  CheckpointKey  NVARCHAR(200) NOT NULL CONSTRAINT UQ_Checkpoints_Key UNIQUE,
  AgentId        NVARCHAR(64)  NOT NULL,
  ConversationId NVARCHAR(64)  NULL,
  RunId          NVARCHAR(120) NULL,
  Reason         NVARCHAR(60)  NULL,
  Summary        NVARCHAR(MAX) NULL,
  NextAction     NVARCHAR(MAX) NULL,
  Data           NVARCHAR(MAX) NULL, -- JSON
  CreatedAt      DATETIME2(3)  NOT NULL
);
CREATE INDEX IX_Checkpoints_Agent ON memory.AgentCheckpoints (AgentId, CreatedAt DESC);

CREATE TABLE memory.Decisions (
  DecisionId NVARCHAR(150) NOT NULL CONSTRAINT PK_Decisions PRIMARY KEY,
  ProjectId  NVARCHAR(100) NULL,
  TaskId     NVARCHAR(150) NULL,
  AgentId    NVARCHAR(64)  NULL,
  Decision   NVARCHAR(MAX) NOT NULL,
  CreatedAt  DATETIME2(3)  NULL
);
CREATE INDEX IX_Decisions_Project ON memory.Decisions (ProjectId, CreatedAt DESC);

CREATE TABLE memory.ConversationSummaries (
  SummaryId      BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ConversationSummaries PRIMARY KEY,
  SummaryKey     NVARCHAR(200) NOT NULL CONSTRAINT UQ_Summaries_Key UNIQUE,
  ConversationId NVARCHAR(64)  NOT NULL CONSTRAINT FK_Summaries_Conversation REFERENCES chat.Conversations (ConversationId),
  AgentId        NVARCHAR(64)  NOT NULL,
  Summary        NVARCHAR(MAX) NOT NULL,
  ToMessageId    BIGINT        NULL,
  Source         NVARCHAR(20)  NOT NULL, -- rollover-handover | manual
  CreatedAt      DATETIME2(3)  NOT NULL
);
GO

CREATE TABLE audit.ActivityEvents (
  EventId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ActivityEvents PRIMARY KEY,
  ClientKey NVARCHAR(200) NOT NULL CONSTRAINT UQ_Events_ClientKey UNIQUE,
  AgentId   NVARCHAR(64)  NULL,
  ProjectId NVARCHAR(100) NULL,
  TaskId    NVARCHAR(150) NULL,
  EventType NVARCHAR(80)  NOT NULL,
  Severity  NVARCHAR(10)  NOT NULL,
  IsAudit   BIT           NOT NULL,
  Message   NVARCHAR(1000) NULL,
  Metadata  NVARCHAR(MAX) NULL,
  CreatedAt DATETIME2(3)  NOT NULL
);
CREATE INDEX IX_Events_Agent ON audit.ActivityEvents (AgentId, CreatedAt DESC);
CREATE INDEX IX_Events_Retention ON audit.ActivityEvents (IsAudit, CreatedAt);

CREATE TABLE audit.SyncReceipts (
  IdempotencyKey NVARCHAR(200) NOT NULL CONSTRAINT PK_SyncReceipts PRIMARY KEY,
  EventType      NVARCHAR(60)  NOT NULL,
  ReceivedAt     DATETIME2(3)  NOT NULL CONSTRAINT DF_SyncReceipts_At DEFAULT SYSUTCDATETIME()
);
