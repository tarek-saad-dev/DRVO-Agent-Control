-- ChatGPT Conversation Mode: prompts for the PM / Supervisor conversations are prepared here, sent through the
-- extension queue (human-approved), and the pasted replies are ingested, validated and only then proposed.
ALTER TABLE work.ExecutionRequests ALTER COLUMN TaskId NVARCHAR(150) NULL;
ALTER TABLE work.ExecutionRequests ADD Purpose NVARCHAR(20) NULL, RefId BIGINT NULL, Title NVARCHAR(300) NULL;
GO
ALTER TABLE ai.Plans ADD AgentId NVARCHAR(64) NULL, Prompt NVARCHAR(MAX) NULL;
ALTER TABLE ai.Analyses ADD AgentId NVARCHAR(64) NULL, Prompt NVARCHAR(MAX) NULL;
GO
