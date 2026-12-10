-- Phase 09-11, 15: agent collaboration, meetings, task transfers, GitHub (read-only) cache, file links.
IF SCHEMA_ID('collab') IS NULL EXEC('CREATE SCHEMA collab');
GO
IF SCHEMA_ID('integ') IS NULL EXEC('CREATE SCHEMA integ');
GO
CREATE TABLE collab.AgentMessages (
  MessageId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AgentMessages PRIMARY KEY,
  ProjectId   NVARCHAR(100) NOT NULL,
  FromAgentId NVARCHAR(64) NULL,          -- NULL = the owner (human)
  ToAgentId   NVARCHAR(64) NULL,          -- NULL = the owner (human)
  TaskId      NVARCHAR(150) NULL,
  Kind        NVARCHAR(20) NOT NULL CONSTRAINT DF_AM_Kind DEFAULT N'message',
  Body        NVARCHAR(MAX) NOT NULL,
  Status      NVARCHAR(20) NOT NULL CONSTRAINT DF_AM_Status DEFAULT N'open',
  Auto        BIT NOT NULL CONSTRAINT DF_AM_Auto DEFAULT 0,
  CreatedAt   DATETIME2(3) NOT NULL CONSTRAINT DF_AM_Created DEFAULT SYSUTCDATETIME(),
  ResolvedAt  DATETIME2(3) NULL
);
CREATE INDEX IX_AM_To ON collab.AgentMessages (ToAgentId, Status);
CREATE INDEX IX_AM_Project ON collab.AgentMessages (ProjectId, CreatedAt DESC);
GO
CREATE TABLE collab.Meetings (
  MeetingId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Meetings PRIMARY KEY,
  ProjectId   NVARCHAR(100) NOT NULL,
  Title       NVARCHAR(300) NOT NULL,
  Agenda      NVARCHAR(MAX) NULL,
  Status      NVARCHAR(20) NOT NULL CONSTRAINT DF_Meet_Status DEFAULT N'planned',
  ScheduledAt DATETIME2(3) NULL,
  HeldAt      DATETIME2(3) NULL,
  Summary     NVARCHAR(MAX) NULL,
  CreatedAt   DATETIME2(3) NOT NULL CONSTRAINT DF_Meet_Created DEFAULT SYSUTCDATETIME()
);
CREATE TABLE collab.MeetingParticipants (
  MeetingId BIGINT NOT NULL CONSTRAINT FK_MP_Meeting REFERENCES collab.Meetings (MeetingId),
  AgentId   NVARCHAR(64) NOT NULL,
  CONSTRAINT PK_MeetingParticipants PRIMARY KEY (MeetingId, AgentId)
);
CREATE TABLE collab.MeetingItems (
  ItemId     BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_MeetingItems PRIMARY KEY,
  MeetingId  BIGINT NOT NULL CONSTRAINT FK_MI_Meeting REFERENCES collab.Meetings (MeetingId),
  Kind       NVARCHAR(20) NOT NULL,       -- note | decision | action
  Body       NVARCHAR(MAX) NOT NULL,
  TaskId     NVARCHAR(150) NULL,
  DecisionId NVARCHAR(150) NULL,
  CreatedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_MI_Created DEFAULT SYSUTCDATETIME()
);
GO
CREATE TABLE work.TaskTransfers (
  TransferId  BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_TaskTransfers PRIMARY KEY,
  TaskId      NVARCHAR(150) NOT NULL,
  FromAgentId NVARCHAR(64) NULL,
  ToAgentId   NVARCHAR(64) NOT NULL,
  Reason      NVARCHAR(1000) NULL,
  Handoff     NVARCHAR(MAX) NULL,
  CreatedAt   DATETIME2(3) NOT NULL CONSTRAINT DF_TT_Created DEFAULT SYSUTCDATETIME()
);
GO
CREATE TABLE integ.Repositories (
  RepoId     BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Repositories PRIMARY KEY,
  ProjectId  NVARCHAR(100) NOT NULL,
  FullName   NVARCHAR(200) NOT NULL,       -- owner/repo (public, read-only, no token stored)
  DefaultBranch NVARCHAR(100) NULL,
  LastSyncAt DATETIME2(3) NULL,
  LastError  NVARCHAR(500) NULL,
  CONSTRAINT UQ_Repo UNIQUE (ProjectId, FullName)
);
CREATE TABLE integ.Commits (
  RepoId      BIGINT NOT NULL CONSTRAINT FK_Commits_Repo REFERENCES integ.Repositories (RepoId),
  Sha         NVARCHAR(64) NOT NULL,
  Message     NVARCHAR(1000) NULL,
  Author      NVARCHAR(200) NULL,
  CommittedAt DATETIME2(3) NULL,
  Url         NVARCHAR(400) NULL,
  CONSTRAINT PK_Commits PRIMARY KEY (RepoId, Sha)
);
CREATE TABLE integ.PullRequests (
  RepoId    BIGINT NOT NULL CONSTRAINT FK_PR_Repo REFERENCES integ.Repositories (RepoId),
  Number    INT NOT NULL,
  Title     NVARCHAR(500) NULL,
  State     NVARCHAR(20) NULL,
  Merged    BIT NOT NULL CONSTRAINT DF_PR_Merged DEFAULT 0,
  Author    NVARCHAR(200) NULL,
  UpdatedAt DATETIME2(3) NULL,
  Url       NVARCHAR(400) NULL,
  CONSTRAINT PK_PullRequests PRIMARY KEY (RepoId, Number)
);
GO
ALTER TABLE chat.Attachments ADD ProjectId NVARCHAR(100) NULL, TaskId NVARCHAR(150) NULL, Note NVARCHAR(500) NULL;
GO
