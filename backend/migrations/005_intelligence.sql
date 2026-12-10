-- Intelligence layer (provider-optional), notification state, test-project flag, execution trail.
IF SCHEMA_ID('ai') IS NULL EXEC('CREATE SCHEMA ai');
GO
CREATE TABLE ai.Providers (
  ProviderId INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AiProviders PRIMARY KEY,
  Name       NVARCHAR(100) NOT NULL,
  BaseUrl    NVARCHAR(300) NOT NULL,       -- OpenAI-compatible base, e.g. http://127.0.0.1:11434/v1 (local) 
  Model      NVARCHAR(100) NOT NULL,
  KeyEnv     NVARCHAR(100) NULL,           -- NAME of an environment variable holding the key; the key itself is never stored
  IsLocal    BIT NOT NULL,
  Enabled    BIT NOT NULL CONSTRAINT DF_AiProv_En DEFAULT 1,
  CreatedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_AiProv_Cr DEFAULT SYSUTCDATETIME()
);
CREATE TABLE ai.Calls (
  CallId      BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AiCalls PRIMARY KEY,
  Purpose     NVARCHAR(40) NOT NULL,
  ProviderId  INT NULL,
  Model       NVARCHAR(100) NULL,
  IsLocal     BIT NULL,
  SentChars   INT NOT NULL,
  SentText    NVARCHAR(MAX) NULL,          -- exactly what was sent to the provider (disclosure record)
  Ok          BIT NOT NULL,
  Error       NVARCHAR(500) NULL,
  DurationMs  INT NULL,
  CreatedAt   DATETIME2(3) NOT NULL CONSTRAINT DF_AiCalls_Cr DEFAULT SYSUTCDATETIME()
);
CREATE TABLE ai.Plans (
  PlanId     BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AiPlans PRIMARY KEY,
  ProjectId  NVARCHAR(100) NOT NULL,
  Goal       NVARCHAR(MAX) NOT NULL,
  Status     NVARCHAR(20) NOT NULL CONSTRAINT DF_AiPlans_St DEFAULT N'draft',   -- draft | approved | applied | rejected
  PlanJson   NVARCHAR(MAX) NOT NULL,
  Warnings   NVARCHAR(MAX) NULL,
  Model      NVARCHAR(100) NULL,
  CreatedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_AiPlans_Cr DEFAULT SYSUTCDATETIME(),
  DecidedAt  DATETIME2(3) NULL,
  AppliedAt  DATETIME2(3) NULL
);
CREATE TABLE ai.Analyses (
  AnalysisId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AiAnalyses PRIMARY KEY,
  Kind       NVARCHAR(20) NOT NULL,        -- review | advice | extract
  ProjectId  NVARCHAR(100) NOT NULL,
  TaskId     NVARCHAR(150) NULL,
  Status     NVARCHAR(20) NOT NULL CONSTRAINT DF_AiAn_St DEFAULT N'proposed',   -- proposed | accepted | dismissed
  ResultJson NVARCHAR(MAX) NOT NULL,
  Summary    NVARCHAR(1000) NULL,
  Model      NVARCHAR(100) NULL,
  SourceRef  NVARCHAR(300) NULL,
  CreatedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_AiAn_Cr DEFAULT SYSUTCDATETIME(),
  DecidedAt  DATETIME2(3) NULL
);
CREATE INDEX IX_AiAn_Project ON ai.Analyses (ProjectId, Status);
GO
CREATE TABLE collab.NotificationState (
  NKey      NVARCHAR(200) NOT NULL CONSTRAINT PK_NotificationState PRIMARY KEY,
  Status    NVARCHAR(20) NOT NULL,
  UpdatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_NS_Up DEFAULT SYSUTCDATETIME()
);
GO
ALTER TABLE core.Projects ADD IsTest BIT NOT NULL CONSTRAINT DF_Projects_IsTest DEFAULT 0;
ALTER TABLE work.Tasks ADD PlanId BIGINT NULL;
ALTER TABLE work.ExecutionRequests ADD ConversationId NVARCHAR(150) NULL, ResultSummary NVARCHAR(MAX) NULL, ResultAt DATETIME2(3) NULL;
ALTER TABLE memory.KnowledgeRecords ADD SourceRef NVARCHAR(300) NULL;
GO
