-- Phase 03-07 foundation: project management, agent profiles, tasks, knowledge.
ALTER TABLE core.Projects ADD Objective NVARCHAR(MAX) NULL, Rules NVARCHAR(MAX) NULL, Technologies NVARCHAR(MAX) NULL, Links NVARCHAR(MAX) NULL,
  Repositories NVARCHAR(MAX) NULL, ManagerAgentId NVARCHAR(64) NULL, ArchivedAt DATETIME2(3) NULL;
ALTER TABLE core.Agents ADD Title NVARCHAR(100) NULL, Specialty NVARCHAR(200) NULL, Skills NVARCHAR(MAX) NULL, Permissions NVARCHAR(MAX) NULL, Avatar NVARCHAR(16) NULL, ArchivedAt DATETIME2(3) NULL;
ALTER TABLE work.Tasks ADD Description NVARCHAR(MAX) NULL, Objective NVARCHAR(MAX) NULL, Priority TINYINT NULL, Deadline DATETIME2(3) NULL, NextAction NVARCHAR(MAX) NULL,
  StartedAt DATETIME2(3) NULL, CompletedAt DATETIME2(3) NULL, MilestoneId BIGINT NULL, Origin NVARCHAR(10) NOT NULL CONSTRAINT DF_Tasks_Origin DEFAULT N'orch';
GO
CREATE TABLE core.ProjectMilestones (
  MilestoneId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ProjectMilestones PRIMARY KEY,
  ProjectId   NVARCHAR(100) NOT NULL CONSTRAINT FK_Milestones_Project REFERENCES core.Projects (ProjectId),
  Title       NVARCHAR(300) NOT NULL,
  Description NVARCHAR(MAX) NULL,
  DueDate     DATETIME2(3) NULL,
  Status      NVARCHAR(20) NOT NULL CONSTRAINT DF_Milestones_Status DEFAULT N'open',
  SortOrder   INT NOT NULL CONSTRAINT DF_Milestones_Sort DEFAULT 0,
  CreatedAt   DATETIME2(3) NOT NULL CONSTRAINT DF_Milestones_At DEFAULT SYSUTCDATETIME()
);
CREATE TABLE work.TaskDependencies (
  TaskId          NVARCHAR(150) NOT NULL,
  DependsOnTaskId NVARCHAR(150) NOT NULL,
  CONSTRAINT PK_TaskDependencies PRIMARY KEY (TaskId, DependsOnTaskId)
);
CREATE TABLE work.AcceptanceCriteria (
  CriterionId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_AcceptanceCriteria PRIMARY KEY,
  TaskId      NVARCHAR(150) NOT NULL,
  Text        NVARCHAR(1000) NOT NULL,
  State       NVARCHAR(12) NOT NULL CONSTRAINT DF_Criteria_State DEFAULT N'open', -- open | verified
  Evidence    NVARCHAR(MAX) NULL,
  VerifiedBy  NVARCHAR(64) NULL,
  VerifiedAt  DATETIME2(3) NULL,
  CreatedAt   DATETIME2(3) NOT NULL CONSTRAINT DF_Criteria_At DEFAULT SYSUTCDATETIME()
);
CREATE INDEX IX_Criteria_Task ON work.AcceptanceCriteria (TaskId);
CREATE TABLE work.TaskEvents (
  EventId    BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_TaskEvents PRIMARY KEY,
  TaskId     NVARCHAR(150) NOT NULL,
  Kind       NVARCHAR(30) NOT NULL,
  FromStatus NVARCHAR(40) NULL,
  ToStatus   NVARCHAR(40) NULL,
  Message    NVARCHAR(1000) NULL,
  ActorId    NVARCHAR(64) NULL,
  CreatedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_TaskEvents_At DEFAULT SYSUTCDATETIME()
);
CREATE INDEX IX_TaskEvents_Task ON work.TaskEvents (TaskId, EventId);
CREATE TABLE work.TaskLinks (
  LinkId    BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_TaskLinks PRIMARY KEY,
  TaskId    NVARCHAR(150) NOT NULL,
  LinkType  NVARCHAR(20) NOT NULL, -- conversation | message | file | decision | github | test | evidence
  Ref       NVARCHAR(500) NOT NULL,
  Note      NVARCHAR(1000) NULL,
  Confirmed BIT NOT NULL CONSTRAINT DF_TaskLinks_Confirmed DEFAULT 0, -- 1 = verified evidence, 0 = reported only
  CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_TaskLinks_At DEFAULT SYSUTCDATETIME()
);
CREATE INDEX IX_TaskLinks_Task ON work.TaskLinks (TaskId);
CREATE TABLE work.TaskReviews (
  ReviewId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_TaskReviews PRIMARY KEY,
  TaskId     NVARCHAR(150) NOT NULL,
  ReviewerId NVARCHAR(64) NULL,
  Decision   NVARCHAR(20) NOT NULL, -- approved | changes-requested
  Notes      NVARCHAR(MAX) NULL,
  CreatedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_TaskReviews_At DEFAULT SYSUTCDATETIME()
);
CREATE TABLE work.ExecutionRequests (
  RequestId  BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ExecutionRequests PRIMARY KEY,
  TaskId     NVARCHAR(150) NOT NULL,
  AgentId    NVARCHAR(64) NOT NULL,
  Prompt     NVARCHAR(MAX) NOT NULL,
  Status     NVARCHAR(15) NOT NULL CONSTRAINT DF_ExecReq_Status DEFAULT N'prepared', -- prepared | sent | cancelled | failed
  CreatedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_ExecReq_At DEFAULT SYSUTCDATETIME(),
  SentAt     DATETIME2(3) NULL,
  MessageKey NVARCHAR(200) NULL
);
CREATE INDEX IX_ExecReq_Agent ON work.ExecutionRequests (AgentId, Status);
CREATE TABLE memory.Issues (
  IssueId     BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Issues PRIMARY KEY,
  ProjectId   NVARCHAR(100) NULL,
  AgentId     NVARCHAR(64) NULL,
  TaskId      NVARCHAR(150) NULL,
  Title       NVARCHAR(400) NOT NULL,
  Description NVARCHAR(MAX) NULL,
  Resolution  NVARCHAR(MAX) NULL,
  Status      NVARCHAR(15) NOT NULL CONSTRAINT DF_Issues_Status DEFAULT N'open',
  CreatedAt   DATETIME2(3) NOT NULL CONSTRAINT DF_Issues_At DEFAULT SYSUTCDATETIME(),
  ResolvedAt  DATETIME2(3) NULL
);
CREATE TABLE memory.KnowledgeRecords (
  KnowledgeId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_KnowledgeRecords PRIMARY KEY,
  ProjectId   NVARCHAR(100) NULL,
  AgentId     NVARCHAR(64) NULL,
  Kind        NVARCHAR(20) NOT NULL, -- rule | fact | solution | lesson
  Title       NVARCHAR(300) NOT NULL,
  Body        NVARCHAR(MAX) NOT NULL,
  Certainty   NVARCHAR(10) NOT NULL CONSTRAINT DF_Knowledge_Cert DEFAULT N'assumed', -- confirmed | assumed
  Source      NVARCHAR(300) NULL,
  CreatedAt   DATETIME2(3) NOT NULL CONSTRAINT DF_Knowledge_At DEFAULT SYSUTCDATETIME(),
  UpdatedAt   DATETIME2(3) NOT NULL CONSTRAINT DF_Knowledge_Up DEFAULT SYSUTCDATETIME()
);
CREATE INDEX IX_Knowledge_Project ON memory.KnowledgeRecords (ProjectId, Kind);
GO
-- Regroup the existing agents (data kept; old projects archived, not deleted).
INSERT core.Projects (ProjectId, Name, Description) SELECT v.id, v.name, v.d FROM (VALUES
  (N'cut-salon', N'Cut Salon', N'Cut Salon projects'), (N'opal-poolside', N'Opal Poolside', N'Opal Poolside'), (N'drvo-tech', N'DRVO Tech', N'DRVO Agent Control and other DRVO projects')) v(id, name, d)
  WHERE NOT EXISTS (SELECT 1 FROM core.Projects p WHERE p.ProjectId = v.id);
GO
UPDATE core.Agents SET ProjectId = N'cut-salon', UpdatedAt = SYSUTCDATETIME() WHERE Name IN (N'seo', N'referal code', N'Cut Club', N'ERP UI UX') AND IsDeleted = 0;
UPDATE core.Agents SET ProjectId = N'opal-poolside', UpdatedAt = SYSUTCDATETIME() WHERE Name = N'تطوير OPAL' AND IsDeleted = 0;
UPDATE core.Projects SET Status = N'archived', ArchivedAt = SYSUTCDATETIME() WHERE ProjectId LIKE N'name:%' AND NOT EXISTS (SELECT 1 FROM core.Agents a WHERE a.ProjectId = core.Projects.ProjectId) AND ProjectId NOT IN (SELECT ProjectId FROM work.Tasks WHERE ProjectId IS NOT NULL);
GO
